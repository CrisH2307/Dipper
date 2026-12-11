# R1 Algorithms: RGA vs YATA vs FugueMax vs eg-walker

## The interleaving problem

All four converge. They differ in where concurrent inserts at one position land. On an empty line, Ann types `abc` and Bob types `xyz` offline, then they merge.

- Typing forward (each letter after the previous one): RGA gives `xyzabc`, FugueMax gives `abcxyz`. Neither interleaves. For RGA this is proven: "RGA forward non-interleaving was proved by Kleppmann et al." [1, sec. 3.1, Table 1].
- Typing backward (each letter inserted at index 0, in front of the previous one): RGA gives `xaybzc`, FugueMax gives `abcxyz`. Table 1 of [1] marks RGA as backward interleaving, and Appendix A.1.8 gives the minimal case: one user inserts `b` then prepends `a`, the other inserts `x`, result `axb`.

Why RGA breaks: every backward insert has the same parent (start of line), so the six letters are siblings, and RGA visits siblings in decreasing (counter, replica) timestamp order [7, sec. 4.1, 4.2]. Both users count 1, 2, 3, so the order alternates. FugueMax also uses the right origin: `b` typed in front of `c` becomes a left child of `c`, each word is its own subtree, and a depth-first traversal does not mix subtrees [1, Algorithm 1, sec. 5]. These strings are hand-derived from the cited rules with `ann` < `bob`, not executed. Tie direction is an implementation choice: [7] puts the higher replica first, [6] the lower, which turns `xaybzc` into `axbycz`.

## Comparison

| | RGA | YATA (Yjs) | FugueMax | eg-walker |
|---|---|---|---|---|
| Strong list spec (implies convergence) | proven [7, Theorem 1] | abstract claims convergence [3]; spec not checked, full text not opened | proven [1, Theorem 1, sec. 5.3] | proven [2, Appendix C] |
| Forward interleaving | none, proven [1, sec. 3.1] | none; proof is in an unpublished paper [1, sec. 3.1] | none, proven [1, sec. 5.4] | none claimed [2, sec. 3.1], conjectured only [2, sec. 3.3] |
| Backward interleaving | yes [1, A.1.8] | no example found with one replica per user (unproven), yes across several replicas [1, Table 1, A.1.9] | none except where unavoidable, proven [1, sec. 5.4] | as above: conjectured [2, sec. 3.3] |
| Per-character state | element, timestamp (doubles as ID), parent, tombstone [7, sec. 4] | id, `origin`, `originRight`, deleted flag; `originRight` is a Yjs addition absent from the paper [8] | id, left and right origin, deleted flag [5] | none in steady state: plain text in memory, event graph on disk [2, sec. 3] |
| Tombstones | kept; any push-based list protocol needs metadata linear in deletions [7, Theorem 4] | item kept, content dropped when GC is on [8] | kept [1, sec. 4] | only inside a temporary merge structure [2, sec. 3.3, 3.5] |
| Local op | O(n) scan on an array [5]; O(log n) with an order statistic tree [2, sec. 3.4] | linked list plus a cache of 80 recent positions [8] | as RGA | edit the text and append an event; no CRDT state needed [2, sec. 3.1] |
| Remote op | find parent by ID, then scan concurrent siblings [6]. No bound quoted | same shape [5]. No bound quoted | same | sequential: applied as is [2, sec. 3.5]. Concurrent: replay since the last critical version, O((k+m) log(k+m)), worst case O(n^2 log n) [2, sec. 3.7] |
| Load | rebuild all items; for the three CRDTs measured, same CPU as a full merge [2, sec. 4.3] | same | same | read the cached text file [2, sec. 3.8, 4.3] |
| Size | integrate rule about 25 lines [6] | "a couple dozen lines" [8] | 306 lines for the whole array CRDT [5]; 435 in tree form against 298 for Fugue [1, sec. 6] | hardest: 648 plus 991 lines for the unoptimised reference [9], before B-trees [2, sec. 4] |

Numbers: eg-walker steady memory is 1 to 2 orders of magnitude below the best CRDT; its peak is about double the reference CRDT on concurrent traces [2, sec. 4.4]. One object per character costs 64.8 to 71.9 MB on a 260k-op trace against 2.4 MB when runs are condensed [1, Table 3, sec. 6], so M4 should store runs.

## Recommended path

Keep the fixed order.

1. **RGA first is fine.** It needs one parent and a timestamp [7, sec. 4.1], so M1 stays small.
2. **Risk: the M3 test as worded will fail.** Forward typing at one position does not interleave in RGA [1, sec. 3.1]. The test must type backward (inserts at index 0) from equal counters [1, A.1.8].
3. **Skip YATA.** [6] runs it on the same item type as the others with only the integrate rule changed, and it guarantees less [1, Table 1].
4. **FugueMax, with a caveat.** The paper prefers Fugue for simplicity [1, sec. 5.3]. The list form in [5] is the YjsMod scan loop, which [1, sec. 3.1] only conjectures equivalent to FugueMax ([6] reports matching results in testing). The proof covers the tree form, so keep a tree-form oracle in the fuzzer.
5. **Risk: ordering changes at M3.** RGA and FugueMax order the example above differently, so mixed replicas diverge. Persistence arrives at M6, so no saved data breaks, but tag the wire format.
6. **Risk: delivery order.** RGA and Fugue are specified over causal delivery [7, sec. 4.2; 1, sec. 2.1], and eg-walker waits for missing parents [2, sec. 2.2]. The M2 fuzzer should randomize among causally ready ops; the library buffers the rest.
7. **eg-walker reuses M3 and M4.** Its merge structure is a list CRDT plus an order statistic tree with two counts per node (prepare and effect) and a second B-tree from event ID to leaf [2, sec. 3.3, 3.4].

## Core data model

```ts
type Id = { agent: string; seq: number }       // seq is per agent, contiguous from 0
type Version = Record<string, number>          // version vector: highest seq seen per agent

type Item = {                                   // in-memory CRDT state, one per character
  id: Id; content: string
  originLeft: Id | null; originRight: Id | null // item to each side at insert time, tombstones included
  lamport: number                               // read by the RGA comparator only
  deleted: boolean                              // tombstone, never removed
}

type Op = { id: Id; parents: Id[]; lamport: number } & (
  | { kind: 'ins'; pos: number; content: string; originLeft: Id | null; originRight: Id | null }
  | { kind: 'del'; pos: number; target: Id })

type Integrate = (doc: Doc, item: Item) => void // rgaIntegrate, then fugueMaxIntegrate
```

Why each choice:

- **ID is (agent, seq), with Lamport kept outside the ID.** [5], [6] and eg-walker [2, sec. 3.8] use this pair, and [5] rejects an op whose seq is not the next one. [6] keeps the RGA counter as a separate field; the item in [5] has none.
- **`originRight` from M1.** RGA ignores it [6], but then M3 changes one function and no types.
- **Deletes get their own ID.** [5] merges deletes by comparing whole states and Yjs keeps no delete records [8]. eg-walker makes every delete an event with an ID [2, sec. 2.2], as a relay and op log need.
- **`parents` and `pos` on every op.** eg-walker events carry an index-based operation and the IDs of their parents [2, sec. 2.2], so log both from day one.
- **Integrate is a strategy [6], storage is an interface** (`findByIndex`, `findById`, `insertAt`). M3 swaps the first, M4 the second.

## Decisions this changes in the plan

- M3 test: use backward inserts (index 0, equal counters), not forward typing. Assert RGA interleaves (`xaybzc` or `axbycz` by tie rule) and FugueMax yields `abcxyz` or `xyzabc`.
- M1: fix the tie-break direction for equal timestamps explicitly and document it.
- M3 fuzzer: compare the list-form FugueMax against a tree-form oracle built from Algorithm 1 of [1].
- M1 types: record `originRight`, `parents` and the original `pos` on every op, though RGA uses none.
- M1 IDs: (agent, seq) with contiguous seq. Lamport is a separate field.
- M1 deletes: first-class ops with their own ID and a target ID.
- M1 structure: ordering behind an `Integrate` function, storage behind an interface.
- M2 fuzzer: random delivery among causally ready ops, plus a buffering test for out-of-order ops.
- M4 tree: order statistic tree with pluggable per-node counts and an ID to node map, storing runs rather than single characters.
- Wire format: include an algorithm tag so RGA and FugueMax replicas never sync with each other.
- YATA is not implemented, only compared.

## Sources

1. Weidner, Kleppmann. The Art of the Fugue: Minimizing Interleaving in Collaborative Text Editing. https://arxiv.org/abs/2305.00583 (v3 read: sec. 2 to 6, Tables 1 and 3, Appendix A.1)
2. Gentle, Kleppmann. Collaborative Text Editing with Eg-walker: Better, Faster, Smaller. https://arxiv.org/abs/2409.14252 (read: sec. 2 to 4, Appendix C)
3. Nicolaescu et al. Near Real-Time Peer-to-Peer Shared Editing on Extensible Data Types (YATA), GROUP 2016. https://doi.org/10.1145/2957276.2957310 (abstract only)
4. Roh et al. Replicated abstract data types: Building blocks for collaborative applications (RGA), JPDC 2011. https://doi.org/10.1016/j.jpdc.2010.12.006 (DOI resolves to the publisher, text not opened; RGA claims come from [7] and [1])
5. josephg/crdt-from-scratch, `crdt.ts`, 306 lines. https://github.com/josephg/crdt-from-scratch
6. josephg/reference-crdts, `crdts.ts` and README. https://github.com/josephg/reference-crdts
7. Attiya et al. Specification and Complexity of Collaborative Text Editing, PODC 2016. https://software.imdea.org/~gotsman/papers/editing-podc16.pdf (read: sec. 1 to 6)
8. Yjs INTERNALS.md. https://github.com/yjs/yjs/blob/main/INTERNALS.md
9. josephg/eg-walker-reference, `src/index.ts` and `src/causal-graph.ts`. https://github.com/josephg/eg-walker-reference

Unverified: the body of the YATA paper [3] (paywalled, and the open mirror refused automated access), so Yjs facts come from [1] and [8]; the Roh paper [4] likewise. No source gives an asymptotic bound for a remote insert in RGA, Yjs or FugueMax, so that row describes shape only. The six-letter strings are hand-derived, not executed.
