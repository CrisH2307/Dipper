# Design decisions

Each entry says what was chosen and why, in a few lines. Evidence lives in `docs/RESEARCH.md` and `docs/research/`.

## M1: core library

**IDs are (agent, seq), Lamport is a separate field.** `seq` counts one agent's ops from 0 with no gaps. Checking "is this the next op from this agent" is one comparison, which makes causal buffering cheap. Keeping the Lamport clock out of the ID means a change of ordering rule (M3) never changes IDs.

**One op per code point.** Every insert op has the same shape, so integration has one code path. Positions count code points, not UTF-16 units, so an emoji is one character. Grouping consecutive characters into runs is an M4 storage concern, not a wire concern.

**Deletes are ops with their own ID.** A relay and an op log (M5, M6) need every change to be addressable, ordered and deduplicated the same way. The deleted character stays as a tombstone, because a concurrent insert may still name it as an origin.

**Every op records `originLeft`, `originRight`, `parents` and `pos`.** RGA reads only `originLeft` and `lamport`. FugueMax (M3) needs `originRight`, and eg-walker (stretch) needs `parents` and `pos`. Adding them later would change the log format, so they are there from the first op.

**Causal buffering inside the library.** The convergence proofs for RGA and Fugue assume causal delivery with no duplicates. A real network reorders and resends. So `Doc.apply` ignores ops it has seen, buffers ops whose agent seq or parents are missing, and applies the buffer as soon as it can. The network layer can then be dumb.

**`parents` is the frontier, not a full version vector.** The frontier is the set of ops nothing else depends on, usually one ID. It grows with concurrency, not with the number of agents who ever edited.

**Equal Lamport: higher agent first.** Any fixed rule converges. This one matches the RGA specification paper and gives the `axb` result for the Fugue paper's Appendix A.1.8 case that M3 tests. Decided by Cris on 2026-12-11.

**Ordering is a function, storage is an interface.** `Integrate` returns where a new item goes. `ItemStore` answers index and ID lookups. M3 swaps the first, M4 the second, and the old versions stay as test oracles.

**RGA as a tree walk in a flat list.** Each item is a child of its `originLeft`. Siblings are ordered newest first. A subtree is contiguous in the list, so integration scans right from the parent and stops at the first item outside the parent's subtree or the first sibling that should come after the new one.

**Malformed ops are rejected at the door.** Ops will come from the network, so `apply` checks their shape and throws a `TypeError` instead of corrupting state.

## M2: convergence fuzzer

**A simulated network with no randomness inside.** `SimNetwork` holds the replicas, one queue per link, and a cut or healed flag per link. The caller picks every step. All randomness sits in the generator, which turns a seed into a list of steps. So a run is a plain array of steps that can be saved, replayed, shrunk, and later stepped through in the browser fault lab.

**Steps name concrete things.** A step says "deliver op `bob:3` from replica 1 to replica 0", not "deliver a random message". Replaying a step list gives the same run every time. A step that no longer makes sense (the message was never sent, the position is past the end) is skipped or clamped instead of throwing, which is what makes shrinking by deleting steps possible.

**What the network does to messages.** It reorders (any queued message can be delivered next), duplicates (deliver without removing), and loses (a message sent over a cut link is dropped). Healing a link runs the reconnect handshake: each side sends what the other lacks, by version vector. That is the same handshake the relay uses in M5, so the fuzzer tests the recovery path, not only the happy path.

**What a run checks.** After the steps, every link is healed and all queues are drained. Then every replica must have no buffered ops, the same text, and the same item IDs in the same order, tombstones included. Comparing IDs catches two replicas that show the same text for different reasons.

**Shrinking is delta debugging.** Remove chunks of steps, halving the chunk size, and keep a removal whenever the run still fails. The result is a run where no single step can be removed. Failing seeds from the planted bugs shrink from about 100 steps to 2 or 3.

**The fuzzer is tested against planted bugs.** A fuzzer that never fails proves nothing until it is shown to fail on a wrong ordering. `fuzz/broken.ts` holds four orderings, each with one realistic bug: ignore concurrent siblings, drop the tie-break, forget to skip a sibling's subtree, skip deleted siblings without comparing. A test requires the fuzzer to catch each within 50 seeds. All four fail on seed 0.

**2 to 5 replicas per seed.** The plan said a default of 3. Varying the count per seed covers two-replica and many-replica shapes in one 10,000 seed run. `--replicas N` fixes it.

**The shrinker lives in `src/sim`, not in `fuzz/`.** The browser fault lab (M5) needs to replay and shrink runs too, so the generator, checker and shrinker are part of the library. `fuzz/` holds only the command line runner.

**Measured cost.** 10,000 seeds take about 6.5 s on a 4 core Intel Xeon at 2.30 GHz with Node 22.23 (one core used). The 30 s budget in the plan was an estimate.

## M3: FugueMax ordering

**Why change the ordering at all.** RGA orders concurrent inserts at one spot by timestamp. When two users each build a word right to left at the same spot, every letter is a sibling of every other and the timestamps alternate, so the words mix: `c`, `b`, `a` against `z`, `y`, `x` merges to `xaybzc`. The Fugue paper lists RGA as backward interleaving (Weidner and Kleppmann, arXiv 2305.00583, Table 1, Appendix A.1.8). The test for this lives in `test/interleaving.test.ts` and runs both orderings on the same scripted edits.

**Why FugueMax and not Fugue or YATA.** FugueMax is proven to satisfy the strong list specification (Theorem 1, which the paper states holds unchanged for FugueMax) and to be maximally non-interleaving (Theorem 9). Theorem 10 goes further: any maximally non-interleaving list orders elements exactly as FugueMax does, so there is nothing stricter to move to later. Fugue is the simpler variant and interleaves one more pair in a rare three-way case (sec. 5.3). In list form the two differ by one comparison, so the stronger guarantee is free here.

**How it avoids interleaving.** Each item keeps both neighbours it was inserted between: `originLeft` and `originRight`. Typing forward chains items by their left origins, typing backward by their right origins. Either way one user's word forms one subtree, and the document order is a walk that never mixes two subtrees.

**List form, not a real tree.** `integrate/fuguemax.ts` keeps the flat item list and scans right from the left origin, skipping concurrent items that belong before the new one. It is about 30 lines and reuses the same store as RGA. The scan is the YjsMod rule: `integrateYjsMod` in josephg/reference-crdts, which that repo also uses as its FugueMax, and the same loop as josephg/crdt-from-scratch, whose README is titled "FugueMax from scratch". A real tree would need its own storage and would not fit the `ItemStore` interface that M4 replaces with a B-tree.

**The list form is checked against the proven form.** The paper only conjectures that the YjsMod scan is equivalent to FugueMax (sec. 3.1). reference-crdts reports that its own validation found the two identical, which is testing, not proof. So `fuzz/oracle-tree.ts` implements the tree form straight from Algorithm 1 plus Definition 6, and the fuzzer requires the list form to produce the same item order as the tree on every replica of every seed. 10,000 seeds agree. That is evidence, not a proof, and it is the reason the oracle stays in the build.

**The oracle is tested too.** Two variants of the list form (tie-break reversed, right-origin rule reversed) both converge on every seed, so a convergence check alone would accept them. The oracle rejects each on seed 0. Without that test, an oracle that always agrees would look the same as one that works.

**Recovering parent and side from the origins.** The paper's insert message carries the tree parent and side. Dipper's ops carry the two origins, because the list form needs them. The oracle rebuilds parent and side: the new node is a left child of its right origin exactly when the right origin is a descendant of the left origin, else a right child of its left origin. One direction is in the proof of Theorem 1. The other holds because a node with no right children has only descendants that come before it.

**Tie-break for equal origins: lower agent first.** Two inserts with the same left and right origin are concurrent inserts at the same gap, and the paper orders them by ID (Definition 4, condition 3). RGA in this code base puts the higher agent first on equal timestamps, as its own paper does. The two rules are independent and each matches its source, so `ann` then `bob` under FugueMax and `bob` then `ann` under RGA is expected.

**FugueMax is now the default, RGA stays.** `new Doc(agent)` uses FugueMax. RGA remains selectable with `{ integrate: rgaIntegrate }` for the side by side demo and as a second ordering for the fuzzer. Replicas with different orderings would diverge, so every document carries `algorithm` and `mergeFrom` refuses a mismatch. The wire protocol in M5 carries the same tag.

**Shared tests run under both orderings.** The property tests, the regression runs and the fuzz tests loop over RGA and FugueMax. `npm run fuzz` runs all 10,000 seeds once per ordering. A change to shared code (the buffer, the store) is then checked against two independent orderings.

**Shared scenarios.** `src/scenarios.ts` holds the scripted cases (typing forward, typing backward, A.1.8) as data, with a function that plays one under a given ordering. The tests assert on them and the compare page in M5 will play the same data, so the demo cannot drift from what is tested.

**Measured cost.** 10,000 seeds take about 6.5 s for RGA and about 13 s for FugueMax on a 4 core Intel Xeon at 2.30 GHz with Node 22.23. About half of the FugueMax time is the oracle, which rebuilds a tree for every replica of every seed: the same run without it takes 7 s.

## Tooling

**Node 22.18 or newer runs TypeScript directly.** Type stripping is on by default there, so the fuzzer and benchmark scripts run with plain `node` and no extra runner. Source imports use `.ts` extensions and the build rewrites them to `.js`. The code avoids syntax that needs a compiler (enums, parameter properties), enforced by `erasableSyntaxOnly`.

**TypeScript 5.9, pinned.** TypeScript 7 is the newest major, but 5.9 is the stable line every tool supports. Moving up later is one version bump.

**fast-check for properties.** Approved by Cris on 2026-12-11. It shrinks failures and prints a replayable seed.
