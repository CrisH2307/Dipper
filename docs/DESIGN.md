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

## Tooling

**Node 22.18 or newer runs TypeScript directly.** Type stripping is on by default there, so the fuzzer and benchmark scripts run with plain `node` and no extra runner. Source imports use `.ts` extensions and the build rewrites them to `.js`. The code avoids syntax that needs a compiler (enums, parameter properties), enforced by `erasableSyntaxOnly`.

**TypeScript 5.9, pinned.** TypeScript 7 is the newest major, but 5.9 is the stable line every tool supports. Moving up later is one version bump.

**fast-check for properties.** Approved by Cris on 2026-12-11. It shrinks failures and prints a replayable seed.
