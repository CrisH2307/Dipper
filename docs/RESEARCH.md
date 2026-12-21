# Dipper research summary

This file merges the research notes in `docs/research/`. Each note cites its sources and was checked claim by claim against them. Read this file for the conclusions and the notes for the evidence.

| Note | Question |
| --- | --- |
| [algorithms.md](research/algorithms.md) | Which ordering algorithm, and what data model |
| [system-design.md](research/system-design.md) | How real products sync, persist and show presence |
| [testing.md](research/testing.md) | How CRDTs are verified and benchmarked |
| [differentiation.md](research/differentiation.md) | What similar projects skip, and what would stand out |
| [bottlenecks.md](research/bottlenecks.md) | What CRDT libraries and OT still struggle with, from scratch against a library, a second language (added 2026-12-21) |

## 1. The interleaving problem

Every algorithm below converges. They differ in **where** concurrent inserts at the same position end up. Ann types `abc` and Bob types `xyz` at the same spot while offline. A good merge keeps each word together (`abcxyz` or `xyzabc`). A bad merge mixes them (`xaybzc`), which no user would accept.

Two ways of typing matter:

- **Forward** (each letter after the previous one). RGA is proven not to interleave here (Fugue paper, sec. 3.1, Table 1).
- **Backward** (each letter inserted in front of the previous one, for example prepending items to a list). RGA does interleave here. The Fugue paper gives the smallest case in Appendix A.1.8: one user inserts `b` then prepends `a`, the other inserts `x`, and RGA produces `axb`.

Why RGA breaks: all backward inserts share one parent, so they are siblings, and RGA orders siblings by (counter, replica). Both users count 1, 2, 3, so the order alternates between users. FugueMax also records the right neighbour at insert time, so each user's word becomes its own subtree, and a depth-first walk never mixes subtrees.

**Consequence for the plan:** the M3 test must type backward. A forward-typing test would pass for RGA too and prove nothing.

## 2. RGA vs FugueMax vs eg-walker

| | RGA | FugueMax | eg-walker |
| --- | --- | --- | --- |
| Convergence | proven (Attiya et al., Theorem 1) | proven (Fugue paper, Theorem 1) | proven (eg-walker paper, Appendix C) |
| Interleaving | none forward, yes backward | minimal, proven | none claimed, only conjectured |
| Per-character state | ID, timestamp, parent, tombstone | ID, left and right origin, tombstone | none in steady state, plain text plus an event graph |
| Code size | integrate rule about 25 lines | about 306 lines for a full array CRDT | hardest: about 1,600 lines for the unoptimised reference |
| Load time | rebuild all items | rebuild all items | read cached text |

YATA (the Yjs ordering) was compared but is not implemented: it runs on the same item type, guarantees less than FugueMax, and its interleaving proof is unpublished.

**Chosen path:** RGA in M1 (smallest correct start), FugueMax in M3 (the fix for interleaving), eg-walker as the stretch goal. eg-walker reuses the M3 ordering and the M4 tree, so nothing built earlier is thrown away.

Two cautions from the papers:

- The library form of FugueMax used in reference code is only conjectured equal to the proven tree form. The fuzzer will compare the two on every seed.
- All proofs assume causal delivery without duplicates. A real network gives neither, so the library must buffer early ops and drop duplicates.

## 3. Chosen data model

```ts
type Id = { agent: string; seq: number }    // seq contiguous per agent from 0
type Version = Record<string, number>       // version vector
type Item = { id: Id; content: string; originLeft: Id | null; originRight: Id | null;
              lamport: number; deleted: boolean }
type Op = { id: Id; parents: Id[]; lamport: number } & (
  | { kind: 'ins'; pos: number; content: string; originLeft: Id | null; originRight: Id | null }
  | { kind: 'del'; pos: number; target: Id })
```

Why each part:

- **(agent, seq) ID, Lamport stored separately.** "Is this the next op from this agent" is one comparison, and the ID never changes when ordering rules change.
- **`originRight` from M1.** RGA ignores it, but FugueMax needs it, so M3 changes one function and no types.
- **Deletes are ops with their own ID.** A relay and an op log need every change to be addressable.
- **`parents` and `pos` on every op.** eg-walker needs them, and adding them later would change the log format.
- **Ordering is an `Integrate` function, storage is an interface.** M3 swaps the first, M4 swaps the second, and the old versions stay as test oracles.
- **Store runs, not single characters, in M4.** One object per character cost 64.8 to 71.9 MB on a 260k-op trace, against 2.4 MB with runs (Fugue paper, Table 3).

## 4. System design

- **Server role.** Figma and Google Docs resolve conflicts by server order. Yjs servers only distribute. Dipper's relay validates, appends to a log and fans out. It never reorders, so convergence stays a library property tested by the fuzzer.
- **Handshake.** Same shape as Yjs sync steps 1 and 2: exchange version vectors, each side sends what the other lacks. One code path for first load and reconnect.
- **Persistence.** Figma keeps a checkpoint plus a sequence-numbered journal. Dipper keeps an append-only op log with a per-document server sequence number (used for snapshots and tailing only) and periodic snapshots. Load is snapshot plus tail.
- **Offline.** Figma and Linear queue unsent changes in IndexedDB and clear them only after the ack. Dipper does the same.
- **Presence.** Yjs keeps awareness outside the document with a 15 s refresh and a 30 s timeout. Dipper uses the same values on a separate, never-logged channel, with cursors anchored to character IDs.
- **OT vs CRDT, for interviews.** Most deployed OT systems rely on one server to fix a total order. A CRDT merges without ordering guarantees from the network, at the cost of per-character IDs and tombstones. Use OT when a server is always in the path, a CRDT when replicas must merge without one.

Not verified from official sources: Figma and Google Docs presence internals, Google Docs sharding. Linear facts come from an unofficial reverse-engineering study.

## 5. Testing and benchmarks

- **Fuzzing is the main tool in production.** Yjs and diamond-types both run seeded multi-replica fuzzers that print the failing seed.
- **Dipper's fuzzer (M2).** mulberry32 seeds, 2 to 5 replicas, 40 to 80 ops per run, with reorder, duplicate, cut and heal steps. Each run is a replayable event log that can be shrunk. A throwaway prototype ran 10,000 seeds in about 0.8 s, so the 30 s CI budget is a safe estimate, to be measured in M2.
- **Property tests.** fast-check for "duplicate apply is a no-op", "concurrent ops commute" and "causal permutations converge".
- **Traces.** `automerge-paper` (259,778 transactions, CC BY 4.0 via automerge-perf) is the headline benchmark. `sveltecomponent` (1.2 MB raw) is the CI smoke trace. Concurrent traces are benchmarks only, because they never insert concurrently at one position.
- **Yardsticks on automerge-paper:** reference-crdts 31 s, Yjs 0.97 s, diamond-types native 0.056 s.

## 6. Differentiation

Offline merge, property tests and an internals view already appear in other student CRDT editors, so they are table stakes. Two features were not found in any surveyed project:

1. **RGA vs FugueMax side by side.** Run Appendix A.1.8 on both orderings and show `axb` next to the clean result. It turns the M3 test into a demo.
2. **Fault lab with seed replay.** A partition simulator alone exists elsewhere. Loading any fuzzer seed and stepping through it visually does not.

A time-travel slider is optional and the first thing to cut (Loro already ships one).

## 7. Decisions this changes in the plan

- M1: (agent, seq) IDs, separate Lamport, deletes as ops, `originRight`, `parents` and `pos` recorded, fixed tie-break, buffering and deduplication, `Integrate` and storage interfaces.
- M2: standalone seeded network simulator that also runs in the browser, with duplicates, partitions and shrinkable logs.
- M3: backward-insert interleaving test plus the A.1.8 case, and a tree-form FugueMax oracle in the fuzzer.
- M4: order statistic tree storing runs, M1 list kept as the oracle, `automerge-paper` headline and `sveltecomponent` in CI.
- M5: relay persists the op log with a server sequence number, two-way version-vector handshake, algorithm tag in every message, side-by-side demo and fault lab.
- M6: snapshot plus tail log, IndexedDB queue cleared on ack, presence with 15 s heartbeat and 30 s timeout.
- Out of scope: tombstone garbage collection, multi-server routing, YATA implementation.

## 8. Bottlenecks, libraries and languages (2026-12-21)

Added after M6, when Cris asked whether a CRDT written from scratch can beat the libraries. The evidence is in [bottlenecks.md](research/bottlenecks.md).

- **The merge rule is not where Dipper is behind.** FugueMax is proven to keep concurrent text from mixing. The rules inside Yjs (YATA) and Automerge (RGA) still mix text in some cases (Fugue paper, Table 1).
- **The format is.** One op costs about 205 bytes in Dipper's log and on the wire. Yjs sends 29 bytes per op and the Fugue authors' TypeScript version 46 (their numbers). Dipper's log for automerge-paper is 53.2 MB. Automerge stores the same document with its full history in 129 KB (their number).
- **Speed is not a reason to pick a library or a language.** Dipper applies an op in about 1.4 microseconds. Every serious library is far faster than typing needs.
- **Memory is where from scratch could beat most libraries,** with the eg-walker idea: keep the text and a compact log, and build the CRDT structure only while merging concurrent edits. Dipper's ops already record `pos` and `parents`, which is what that needs.
- **A second language would not pay off now.** Rust compiled to WebAssembly is often slower in a browser when every keystroke crosses the boundary (Y-Wasm is about 6 times slower than Yjs in two benchmarks). A Go relay would need a second copy of the merge code.

**Decisions this changes in the plan (Cris, 2026-12-21):** the core stays from scratch and in TypeScript. Compact ops (B8) move into phase 2. A yardstick benchmark (B28) measures Dipper next to Yjs and Loro on one machine. A load test (B27) measures 10, 50 and 100 people in one document. Details in `docs/SYSTEM-DESIGN.md`, sections 6.10 to 6.15.
