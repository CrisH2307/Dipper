# Design decisions

Each entry says what was chosen and why, in a few lines. Evidence lives in `docs/RESEARCH.md` and `docs/research/`.

## M1: core library

**IDs are (agent, seq), Lamport is a separate field.** `seq` counts one agent's ops from 0 with no gaps. Checking "is this the next op from this agent" is one comparison, which makes causal buffering cheap. Keeping the Lamport clock out of the ID means a change of ordering rule (M3) never changes IDs.

**One op per code point.** Every insert op has the same shape, so integration has one code path. Positions count code points, not UTF-16 units, so an emoji is one character. Grouping consecutive characters into runs is an M4 storage concern, not a wire concern.

**Deletes are ops with their own ID.** A relay and an op log (M5, M6) need every change to be addressable, ordered and deduplicated the same way. The deleted character stays as a tombstone, because a concurrent insert may still name it as an origin.

**Every op records `originLeft`, `originRight`, `parents` and `pos`.** RGA reads only `originLeft` and `lamport`. FugueMax (M3) needs `originRight`, and eg-walker (stretch) needs `parents` and `pos`. Adding them later would change the log format, so they are there from the first op.

**Causal buffering inside the library.** The convergence proofs for RGA and Fugue assume causal delivery with no duplicates. A real network reorders and resends. So `Doc.apply` ignores ops it has seen, buffers ops whose agent seq or parents are missing, and applies the buffer as soon as it can. The network layer can then be dumb.

**The buffer is indexed by what each op waits for.** A buffered op is filed under one op it is still missing: the op before it from the same agent, or its first missing parent. When an op is applied, only the ops filed under it are looked at. Each is applied if it is now ready, or filed again under the next thing it misses. So a buffered op is visited once per dependency, and draining costs O(ops + parents) in total. The first version scanned the whole buffer after every applied op, which is O(n²) when n ops arrive early: 80,000 ops received backwards took 44 s, and take 0.2 s now (`docs/BENCHMARKS.md`). Trade-off: a second map next to the buffer, and a rule to keep true, that every buffered op is filed under exactly one missing op. The one place where the version moves without ops being applied one by one is a snapshot load, so that path files the whole buffer again. Ops in causal order never touch either map.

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

## M4: Tree store

**Why replace the linear store.** `LinearStore` keeps one object per character in an array. Inserting shifts the tail, and turning a cursor position into an array index walks the array past every tombstone. Both are O(n) per character typed. On the automerge-paper trace (259,778 single-character edits) that is about 78 s for one replay (median of 3 runs), and the time per edit keeps growing with the document. `TreeStore` does every one of these steps in O(log n) and replays the same trace in about 0.36 s. `docs/BENCHMARKS.md` has the tables.

**Why a B-tree.** The store needs three things from a tree: find the item at a position, find the position of an item, and insert in the middle, all with counts kept per subtree. Four shapes can do that:

- A binary order statistic tree (red-black or AVL) keeps one node per entry with two child pointers, so the tree for 13,684 runs is about 14 levels deep and every level is a pointer hop to another object. Every rotation has to repair the counts of the nodes it moves, and there are several rotation cases to get wrong.
- A treap is shorter to write, but its shape depends on random priorities. A failing fuzz seed must replay exactly, so the priorities would need their own seeded generator inside the store, and the height is only logarithmic on average.
- A splay tree moves nodes on every read. A lookup would then be a write, one single operation can cost O(n), and `get` could no longer be called freely while checking the tree against the oracle.
- A B-tree keeps up to 32 entries per node in arrays. The trace above ends at height 3. A node only ever changes in two ways, a leaf split and an inner split, and both are the same few lines: cut the arrays in half, sum the counts of the right half, link it after the left half. All leaves stay at the same depth without any rotation.

The B-tree was chosen because it has the fewest cases to prove and test, it is deterministic, and reads never change it. The cost is a linear scan inside each node (up to 32 counts), which is cheap because the counts sit next to each other in one array.

**Why runs in the leaves.** A person types in bursts, and a burst is regular: same agent, sequence numbers going up by one, each character inserted right after the one before. Keeping one object for the whole burst instead of one per character is where most of the saving comes from. The Fugue paper measured 64.8 to 71.9 MB with one object per character on a 260k-op trace against 2.4 MB with runs (docs/research/algorithms.md, citing Table 3 of arXiv 2305.00583). Measured here on automerge-paper: 182,315 items end up in 13,684 runs, and the store alone takes 5.6 MB of heap against 47.8 MB for the linear store.

**The run rule is exactly what can be rebuilt.** A run stores `agent`, the first `seq`, the first `lamport`, the first item's `originLeft`, one `originRight`, one `deleted` flag and the characters. Item k of a run is rebuilt as: ID `(agent, seq + k)`, Lamport `lamport + k`, left origin `(agent, seq + k - 1)`, the shared right origin, the shared flag, and the k-th code point. So item `b` may join the end of run `a` only when every one of those equations already holds for it (`canJoin` in `store/tree.ts`): same agent, next seq, next Lamport, left origin is the last item of `a`, same right origin, same deleted flag. That is what `Doc.insert` produces for typed text, because each typed character goes after the previous one and in front of the same next item. Anything else starts a new run. Nothing is approximated: `get`, `byId` and `items()` return the same fields as the linear store, and the checked store compares them field by field on every call.

**Why every condition of the rule is needed.** Typed characters normally have consecutive Lamport values, but a remote op applied between two keystrokes makes the next value jump. RGA orders by Lamport, so a run that assumed `lamport + k` would hand RGA a wrong value. The right origin can change between two keystrokes as well, when a remote insert lands just after the cursor. `broken-tree-join` in `fuzz/broken-store.ts` drops that one condition, and the fuzzer rejects it on seed 0 for RGA and seed 6 for FugueMax.

**Content is cut by code point.** `Doc` makes one item per code point, so a run's content holds one code point per item and an emoji takes two UTF-16 units. A run whose content length equals its item count has no pairs and is indexed directly. Otherwise the offset is found by walking the run. An item whose content is not exactly one code point (possible only for hand-made or malformed remote ops) could not be cut back out of a longer string, so it is flagged and stays a run of one.

**Runs are capped at 64 items.** Runs could be left to grow without limit. The cap is deliberate: it bounds the work of cutting a run or walking its code points, and it is what makes the ID lookup below a constant number of steps. The cost is a few more runs for long bursts: with a cap of 256 the same trace takes 12,569 runs instead of 13,684, and apply time does not change measurably. The cap is the constructor option `maxRunLength`.

**Runs split, and tombstones may join again.** Inserting into the middle of a run cuts it in two around the new item. Deleting one item cuts it out as a run of its own, because the deleted flag is per run. A cut is exact for the same reason a join is: the right part starts at item k and its fields are the equations above. After a delete, the new tombstone is joined with a neighbouring tombstone run in the same leaf if `canJoin` holds for the pair, which is the same rule and therefore rebuilds the same items. This matters for backspacing over a word, which would otherwise leave one run per character. Joins never cross a leaf boundary, so a leaf never becomes empty and no node ever has to be removed.

**Why split only.** Tombstones are never collected (see below), so the number of items never goes down and the number of runs goes down only through the join above, inside one leaf. No node can underflow in a way that would break the tree, so the usual B-tree delete path (borrow from a sibling, merge two nodes, shrink the root) is not needed and is not written. Code that does not exist cannot be wrong. The price is that nodes can be less than half full: the trace ends with 13,684 runs in 687 leaves, about 20 per leaf of 32. A second benefit is that the first leaf is never replaced, so `items()` walks the leaf chain from a fixed start.

**Why two counts per child.** The orderings work on raw positions, which include tombstones, because origins may point at deleted items. The user works on visible positions. Each inner node keeps both counts for every child, so one walk down converts either way: `rawIndexOfVisible` follows the visible counts while adding up the raw counts it skips, and `visibleIndexOfRaw` does the reverse. With one count, the other conversion would be a scan. The eg-walker design uses the same shape, an order statistic tree with two counts per node (docs/research/algorithms.md, recommended path, point 7), so this tree can be reused if that milestone is built.

**How an item is found by ID.** Three steps: ID to run, run to leaf, leaf to position.

- ID to run: per agent there is a table indexed by `floor(seq / 64)`. Each slot lists the runs whose first item falls in that block of 64 sequence numbers, sorted by seq. A run is at most 64 items long, so the run holding a given seq starts in that seq's block or the one before it. A lookup reads one short list with a binary search and at most the last entry of the previous list.
- Run to leaf: every run has a pointer to its leaf, updated when a leaf splits.
- Leaf to position: walk up through the parent pointers and add the raw counts of the children to the left of the path at each level.

Alternatives considered. A map with one entry per item ID is the simplest, but it costs one map entry and one key string per character, which gives back most of what runs save. A sorted array of runs per agent with binary search has cheap lookups, but a run split inserts into the middle of an array as long as the agent's history. A second B-tree keyed by ID, as eg-walker does (same research note), has the right complexity but is a second tree to write and test. The block table gives short lists of bounded length in about 40 lines of code.

**Complexity.** With R runs, node width W (32) and run cap L (64), the height is h = O(log R) with base about W/2.

| Operation | Cost | Why |
| --- | --- | --- |
| `get(raw)` | O(W h + L) | one walk down, a scan of one leaf, an offset inside one run |
| `byId(id)` | O(log L + L) | block table lookup, offset inside one run |
| `indexOfId(id)` | O(W h) | block table lookup, then one walk up |
| `rawIndexOfVisible`, `visibleIndexOfRaw` | O(W h) | one walk down |
| `insertAt` | O(W h + L) | one walk down, one array insert in a leaf, counts updated up the path. A split is O(W) and a node splits at most once per W/2 entries added to it |
| `markDeleted` | O(W h + L) | block table lookup, up to two cuts and two joins in one leaf, counts updated up the path |
| `items()` | O(n) | follows the leaf chain |
| `size`, `visibleLength` | O(1) | kept as totals |

W and L are constants, so every operation except `items()` is O(log R), and R is at most the number of items. The orderings are unchanged: FugueMax still scans the concurrent items at the insert gap, and now pays O(log R) for each one it looks at instead of O(1). Typing, where the gap holds no concurrent items, looks at none.

**Where an insert lands.** An insert at raw position p walks down to the leaf that holds item p - 1, not the leaf that holds item p. The two differ only at a leaf boundary, and there only the left one holds the run that typing would extend. A test pins this, because the other choice is still correct and only costs extra runs.

**Items are copies.** The linear store returns the object it stores. The tree has no such object, so it builds an item on request. `ItemStore` now says that returned items are for reading and that `markDeleted` is the only way to change one. Nothing in `Doc` or the orderings wrote to a returned item.

**The linear store stays, as the oracle.** It is about 60 lines and its correctness is visible by reading it. `CheckedStore` (`fuzz/checked-store.ts`) forwards every call to a tree and to a linear store and throws on the first call whose result or error differs. `items()` compares the two full sequences, and every fuzz run ends by reading the item IDs of every replica, so a passing seed means tree and linear store held equal items at the end of that run. The linear store got stricter for this: it now rejects a raw index out of range in `visibleIndexOfRaw` and a repeated ID in `insertAt`, where before it returned a wrong answer or silently broke its index. Both stores must agree on errors too.

**Why the fuzzer uses a tree of width 4 with runs of 4.** A fuzz run inserts 46 to 144 characters (seeds 0 to 299, median 86). With the default width of 32 that is a handful of leaves under one root, so an inner node never splits and no count sits more than one level above a leaf. A bug in those paths cannot be seen. Measured with two planted bugs (a delete that updates the visible count one level up only, and an inner split that enters a wrong visible count) over seeds 0 to 299, for RGA and FugueMax:

| Node width | Seeds that catch the planted bugs, of 300 |
| --- | --- |
| 4 | 258 to 298 |
| 8 | 14 to 31 |
| 16 | 0 |
| 32 (default) | 0 |

So the node width is a constructor option, and the fuzzer, the property tests and the regression tests use width 4 and run cap 4. The planted bugs live in `fuzz/broken-store.ts`, outside the library, as subclasses that override one step each. A test keeps them failing, and another test asserts that the default width misses two of them, so the reason for the small width stays executable.

**What checks the tree.** In order of strength: unit tests for each run and split case, a fast-check model test that drives sessions of up to 1,500 commands against the linear store on three tree shapes, `checkInvariants()` (counts, parent links, leaf chain, index) inside that test, the fuzzer with the checked store on 10,000 seeds per ordering, and the replay of a real trace on both stores. Mutating the tree by hand (15 single-line changes) was caught by the tests in 14 cases after one test was added. The 15th change made the tree loop forever, which a test run shows as a timeout.

**One fix outside the store.** With the tree in place a profile showed `Doc` building an ID string for every op to key its frontier map. An agent has at most one head, so the map is now keyed by agent, which cut remote apply time on automerge-paper by about a fifth. A property test compares `heads()` with the frontier computed from its definition. Measured effect in `docs/BENCHMARKS.md`.

**Not done.**

- No tombstone collection. Deleted items stay in the tree forever. Removing them safely needs to know that every replica has seen the delete, which is a protocol question for later, and it would bring back the B-tree delete path.
- The op log is still one object per character, and it dominates memory: a loaded automerge-paper document takes 79.3 MB of heap, of which the store is at most 5.6 MB. Storing the log as runs is the next memory win and is future work.
- Run contents are built with string appends and cuts. About 2.1 of the 5.6 MB of store heap on automerge-paper is the JavaScript engine's bookkeeping for such strings, not characters. Copying each content into a fresh string recovered it in a trial (3.5 MB) but made remote apply 10 to 25 percent slower, depending on where the copy was made. It was left out, because the op log is more than ten times the size of the store and comes first.
- No rebalancing. A document whose runs are split by many scattered deletes keeps its half-empty leaves.
- Ops on the wire are still one per character.

## M5: Relay and sync

The server lives in `packages/server`: `relay.ts` holds the rules and never sees a socket, `server.ts` binds it to WebSockets, `store/` holds the op log. The client side is `packages/client/src/sync.ts`. The message shapes are in `packages/core/src/protocol.ts`.

**Why a relay and not peer to peer.** A browser cannot accept connections, so peer to peer means WebRTC, which still needs a server to introduce the peers. It also leaves nobody holding the document when every tab is closed. A relay gives one address, one place to persist, and one hop between any two clients. The cost is a server in the path. The CRDT does not depend on it: two replicas still merge with `mergeFrom` and no server, so the choice can be revisited without touching the core.

**Why the relay keeps no CRDT state.** The relay never builds the document. It checks each op, appends it to the log and sends it on. Convergence stays a property of the core library, which the M2 fuzzer checks, and a relay bug cannot reorder text because the relay has no say in order. Memory per open document is one boolean per logged op plus the log entries. The alternative, a `Doc` on the server, would allow snapshots and stricter validation, at the price of doing every integration twice and of a second place where the ordering code must be right. Snapshots are M6 and can be built by a worker that reads the log.

**Why one handshake for first load and reconnect.** The client says `hello` with its version vector, the relay answers `welcome` with exactly the ops the client lacks, in log order, and with its own vector, and the client then sends what the relay lacks. A new client is the case where the vector is empty. A client that was offline for a week is the same case with a larger vector. One path means the reconnect code is exercised on every page load instead of only on bad days. The shape follows the Yjs sync steps as recorded in `docs/research/system-design.md` (source 9 there).

**Why version vectors.** Each agent numbers its own ops 0, 1, 2 and so on, so "everything I have from ann" is one number. A vector has one entry per agent that ever edited, which is small next to the document. The alternatives are worse here: sending the full set of op IDs grows with the document, and a single server position ("I have log entries below 120") cannot describe ops the client made offline, which the relay has never seen. The vector works in both directions.

**Why the algorithm tag.** RGA and FugueMax order the same ops differently, so two replicas on different orderings diverge silently. Every message carries `algorithm`, the log header stores it, and the relay refuses a `hello` or an `ops` message whose tag differs from the document's with `algorithm-mismatch`. The first batch logged for a document fixes its algorithm. An empty document pins nothing: its log file is only created with the first batch, so opening a document to look at it leaves no trace.

**Why the causal check on append.** An op is logged only if it is the next seq of its agent and every op it names (parents, origins, delete target) is already in the log. The log is therefore always in causal order, front to back. Any prefix of it is a valid history, a `welcome` can be applied in order with nothing buffered, and one client cannot plant an op that waits forever for a parent in every other client's buffer. The relay also requires origins and delete targets to name inserts. A replica throws on an op that anchors to a delete, so one such op in the log would break every client that loads the document. That check costs the boolean per op mentioned above and is answered with `bad-message`.

**What the relay does not check.** It cannot tell whether the origins of an insert are consistent with each other, because that needs the item order, which is CRDT state. It does not compare a duplicate against the logged op, so an agent that sends two different ops under one ID gets the first one kept and the second one acked. Both need a trusted client today. Both are listed under limits below.

**Why at-least-once delivery plus idempotent apply.** Exactly-once delivery needs the sender and the receiver to agree on what arrived, and a connection can drop between the write and the ack. So the client resends anything not acked, and both sides make a repeat harmless: the relay recognises a logged ID, ignores the op and still acks it, and `Doc.apply` ignores an op it already has. The ack is the relay's next seq for each agent in the batch, so a lost ack is repaired by the next ack or the next `welcome`. The pair gives exactly-once effect with no delivery bookkeeping beyond the vector.

**Gaps and errors.** If a batch skips ahead, the relay logs, acks and fans out the ops before the gap, drops the rest and answers `gap`. Every error is followed by a close, and the client reconnects and runs the handshake, which resends from the relay's vector. That gives one recovery path for every fault. The alternative, repairing in place with a resend request, is a second protocol that would run rarely and be tested less.

**Why JSON on the wire and JSON Lines on disk.** JSON is readable in the browser's network tab and in `cat`, needs no schema tooling, and the same `decode` validates both directions. One op is 171 to 270 bytes of JSON for agent names of 3 to 36 characters (measured with `JSON.stringify` on real ops). A binary format that packs a typed run into one record would be smaller and is the first thing to change at scale. How much smaller was not measured. JSON Lines makes an append one write, makes the log a file that standard tools can read, and makes a torn write detectable: it is the bytes after the last newline.

**The op log file.** One file per document, `<dataDir>/<doc>.jsonl`. The first line is a header with the format name, format version, document name and algorithm. Each further line holds one run, a stretch of ops written as one object: `{"seq":n,"run":{...}}`, where `n` is the sequence number of the run's first op (since B34, "Ops as runs"). A log from before runs has one op per line, `{"seq":n,"op":{...}}`, and such lines are read for good. On open, bytes after the last newline are cut off: that is a write that did not finish, and it was never acked. A complete line that does not parse, a seq out of step, or a header that does not match stops the open with an error and leaves the file as found, because that is damage, not a crash, and guessing would lose acked ops quietly. Document names are checked against the protocol's pattern again in the store, so no name can reach outside the data directory even if a caller forgets the check.

**Durability: fsync before the ack.** Each batch is one write and one `fsync`, and the ack is sent after both. An acked op survives a power cut, which is the promise the client relies on when it drops the op from its pending count. The alternative is to ack after the write and sync on a timer, the way Figma writes its journal asynchronously (research notes, source 2): cheaper per batch, at the risk of losing the last moments of acked ops. Clients keep their ops and resend whatever the relay's vector lacks, so that loss would heal as long as the client still has its state. The strict choice is kept because it keeps the meaning of an ack simple: acked means on disk. Honest limit: no test can cut the power, so the tests prove the torn tail recovery and nothing about `fsync` itself. Removing the `fsync` call does not fail any test. Its cost per batch was not measured.

**Why the store interface is synchronous.** `append` returns when the batch is durable, so the relay handles one message from start to finish with nothing interleaved: no queue per document, no ack that can overtake its write. The price is that a slow disk stalls every document on the process for the length of one `fsync`. With a real database the interface becomes async and the relay needs a queue per document. The interface (`append`, `readFrom`, `size`, `close`) is small so that the swap stays local, and the memory and file stores pass the same contract tests.

**The server sequence number, and what it is not used for.** Every logged op gets the next number in its document, starting at 0. It names a position in the log: M6 snapshots will say "covers entries below n" and a load will be snapshot plus tail, as in Figma's journal (research notes, source 2). It is never sent to clients and never used to order text. Merge order comes only from the op IDs and origins, so two relays that logged the same ops in different orders would still serve documents that converge.

**`agent-in-use`.** An agent name is a replica ID, and two live replicas with one ID would both issue seq 7 for different ops. That cannot be repaired afterwards, so the relay refuses a second connection for an agent that is connected to the same document. One nuance: if the first connection is already closing, the new one takes over. Without that, a client that went offline and online again was refused in 3 of 3 runs of a test, because its new `hello` arrived before the relay had processed the close of the old socket. The client treats `agent-in-use` as final and stops retrying, since retrying a real duplicate would never succeed.

**Frame size and batches.** The server sets `maxPayload` to 1 MiB. The default of the `ws` package is 100 MiB, and with no authentication a single frame should not be able to hold that much memory. The client sends at most 500 ops per message, which is 85 to 135 KB at the measured op sizes, so a long offline backlog cannot hit the limit. The `welcome` is still one frame of any size, which is a limit for large documents.

**Shutdown.** `close()` sends every client a close frame with code 1001, cuts off those that have not answered after one second, then closes the logs. A client treats 1001 like any drop and retries with backoff (250 ms doubling to 5 s). `main.ts` calls it on SIGINT and SIGTERM. Measured by hand: the process exited with code 0 in 6 to 10 ms after SIGTERM, with and without a connected client.

**How it is tested.** The relay rules run against a fake connection, including two property tests that send shuffled, repeated and damaged batches and then check that a handshake completes the log. The sync client runs against a fake socket and injected timers. The integration tests use real WebSockets on an OS-assigned port and wait on conditions, never on fixed sleeps. A simulated network (`sync-fuzz.test.ts`) wires three real sync clients to the real relay in memory and lets a seeded generator choose every delivery, drop, offline spell, relay restart and lost log over 300 seeds, then requires all replicas and a replay of the relay's log to match. It assumes the relay hears of a closed socket before that client's next `hello`.

**Out of scope, and what changes at scale.**

- Authentication and authorisation. Anyone who can reach the port can read and write any document under any agent name. The default bind is 127.0.0.1 for that reason. There is also no `Origin` check, so a web page open on the same machine can connect. A real deployment authenticates the WebSocket upgrade, ties the agent name to the session and checks an allowlist of origins.
- Dead connections. There is no heartbeat. A client that vanishes without a close frame keeps its agent name locked until TCP gives up, and that client is refused if it returns first. Ping and pong with a timeout fixes it, and M6 presence needs the same heartbeat.
- Back pressure. A slow client's frames queue in memory without bound. At scale: watch the buffered amount per socket and drop a client that falls too far behind, since the handshake brings it back.
- More than one server. A document must have one writer for its log. At scale: route by a hash of the document name so one process owns it, with a lease so two owners cannot both append (research notes, scaling row). Two processes on one data directory are not guarded against today.
- Log truncation. The log only grows, and a first load replays all of it. M6 adds snapshots stamped with the server sequence number so a load is snapshot plus tail.
- Protocol versions. A message with another `v` is refused. There is no negotiation.
- Retry backoff resets at every `welcome`, so a fault that repeats after each handshake retries at the base delay.

## M5: Editor and demo pages

The client lives in `packages/client`. `binding.ts` links a CodeMirror state to a `Doc`, `sync.ts` talks to the relay, and three plain HTML pages (`index.html`, `compare.html`, `lab.html`) are served by one Vite project.

**Why CodeMirror 6 with a textarea fallback.** CodeMirror gives exact change ranges for every local edit, so nothing has to be guessed. The textarea version (`?editor=textarea`) exists to show the CRDT does not depend on any editor library: it only sees the old text and the new text, and finds the edit by cutting the common prefix and suffix, using the caret position to pick between equal candidates.

**The textarea is written once per call on the `Doc`.** Setting the value of a textarea makes the browser lay the whole text out again, so a message of 500 ops must not set it 500 times. The textarea binding keeps the text and the selection in memory while the changes of one call arrive and writes them once when `Doc.onSettled` fires. This is the same rule as for CodeMirror below ("One transaction per call on the `Doc`, not per op") and the same reason.

**Why the binding is pure functions over `@codemirror/state`.** The binding never touches the DOM. It needs a host with two methods, `state()` and `dispatch()`, so it runs and is tested in Node. Only the thin `editor-cm.ts` needs a browser, and that is the part that is not covered by tests.

**Code points, not UTF-16 units.** The CRDT has one item per code point. JavaScript strings and CodeMirror offsets count UTF-16 units, where an emoji is two units. All conversion sits in `text/codepoints.ts`. An edit that would cut a surrogate pair in half is widened to cover the whole pair, and a lone surrogate is replaced with U+FFFD, as `String.prototype.toWellFormed` does. A lone surrogate must never become an item: two halves inserted by different replicas could end up side by side and read as one character, and then item counts and code point counts would disagree.

**Local changes are applied from the last range to the first.** A transaction can hold several ranges. Applying them back to front means an earlier range's positions are still valid when its turn comes.

**Echo suppression.** Remote ops become a CodeMirror transaction tagged with the `fromDoc` annotation, and a local edit sets a `writing` flag while it calls into the `Doc`. Either mark stops the change from being sent back where it came from. Without this every edit would loop.

**One transaction per call on the `Doc`, not per op.** At first every remote op was a transaction of its own. In a browser each transaction is also a redraw, so a paste of 130,000 characters made the other tab redraw 130,000 times: it showed the end of the text 3.7 to 6.9 s after the relay had passed all of it on (three CI runs). The sync client already receives ops in messages of up to 500 and hands each message to `applyAll`. Options:

| Option | For | Against |
| --- | --- | --- |
| A. One transaction per op | Least code. Editor and document are equal after every op | One redraw per op. The cost of a large paste or a reconnect is set by the browser, not by the CRDT |
| B. One transaction per call on the `Doc` | 500 ops in a message are one redraw. Editor and document are equal whenever a call on the `Doc` has returned, so no other code can see them differ | The `Doc` must say when a call ends. The binding carries text and selection along inside a call |
| C. Collect and hand over in a microtask or an animation frame | Joins several messages into one redraw. Needs nothing from the `Doc` | Until the hand over runs, the editor shows less than the `Doc` holds. The caret drawing and the selection report read both and would have to know about it |

Choice: B. It removes the redraws that scale with the size of a paste and keeps the invariant simple: the editor text equals `doc.text()` after every transaction and after every call on the `Doc`. C saves a little more and puts a window in which the two differ into every piece of code that reads both. Easy to reverse: the binding is the only user of the new signal.

How it works. `Doc.onSettled` calls its listeners once at the end of `insert`, `delete`, `apply`, `applyAll`, `mergeFrom` and `loadSnapshot`, when the call changed the visible text. A counter of running calls makes only the outermost one tell. The binding turns each reported change into a CodeMirror change set against the text as it is after the changes before it, and joins the sets when the call ends. They are joined in pairs, then pairs of pairs: joining two sets costs their sizes, so adding each one to a growing set would cost the square of their number when every op touches a different place. A call with one change, which is what live typing from another person is, makes exactly the transaction it made before.

What it costs without a browser: nothing either way. In Node, with no view, the paste takes the same time as 130,000 or as 260 transactions (`docs/BENCHMARKS.md`). The gain is the redraws, and only a browser shows those.

**Positions come from a sorted list of the pair positions, not from reading the text.** A pair is two UTF-16 units and one code point, so the offset of a code point is its index plus the number of pairs before it. `text/pairs.ts` keeps the code point index of every pair in a sorted array. "How many pairs before this index" is then a binary search, and with no pair in the text it is zero with no search at all. The binding holds one such list for the editor text and passes every local and remote change through it.

| Option | Cost per op | Why not |
| --- | --- | --- |
| A. Read the text from its start | O(document) | The first version. 2,000 remote inserts into 400,000 characters took 3.0 s. |
| B. Skip the read when the two lengths are equal, so the text has no pair | O(1) with no pair, O(document) with one | Needs no state, but one emoji anywhere brings the scan back for the whole text. This was in use until the list was built. |
| C. Sorted array of pair positions (chosen) | O(log pairs) to look up, O(pairs after the edit) to shift | |
| D. A balanced tree of pair counts, or units counted inside the CRDT store | O(log pairs) for both | More code than the problem needs today, and the core would have to know about UTF-16, which is a matter of the editor only. |

Why C and not B any more: a text with one emoji is a normal text, and it was about 20 times slower per op than the same text without it at 20,000 characters and about 280 times slower at 400,000 (`docs/BENCHMARKS.md`). Why C and not D: the shift is a loop of additions over an array of numbers. With 1,250 emoji and edits in the middle of the text it is too small to see next to the rest of the work per op. D is the next step if a text with hundreds of thousands of emoji ever matters.

The risk of C is that it is state beside the text. If one change misses the list, every later position is wrong and editor and document differ. Two things guard it. All changes reach the editor text through two places in `bindDoc`, and both update the list. And after every change the binding checks that the editor length in units equals the document length in code points plus the number of pairs. Both lengths are O(1) to read, so the check runs always, not only in tests, and a list out of step stops the binding at once instead of corrupting the text.

**Where the caret goes.** The selection is mapped through each change, one after the other. A caret keeps the character on its left, so a remote insert exactly at the caret lands after it. For a transaction that joins several changes, CodeMirror would map the selection through the joined change, and that can give another place: text inserted at the caret and a delete next to it become one replaced range, and the caret jumps to its far side. So the binding maps the selection itself, change by change, and names the result in the transaction when it differs. A test compares the selection after one call with the selection after the same ops given one by one, on random edits.

**A fresh replica ID on every page load.** 48 random bits. Two tabs sharing one ID would both number their ops from 0, and one ID would then name two different ops, which breaks every guarantee the CRDT gives. A stored ID cannot be trusted to be unique per tab, so none is stored. The cost: the version vector gains one entry per page load.

**Bad URL parameters are reported, not defaulted.** `?doc=`, `?algorithm=`, `?relay=` and `?editor=` are validated. Opening the wrong document or the wrong ordering silently is worse than an error message.

**The pending count comes from two version vectors.** The page shows how many local ops the relay has not acked. The sync client computes it as what the document holds minus what the relay is known to hold, per agent, instead of counting events, so the number cannot drift. The page shows what the client reports. An earlier helper read the count a second time after every edit, because `Doc` once called its listeners before it had counted the op. `Doc` now calls them last, so the helper did the same work twice and was removed.

**The compare and lab pages need no relay.** `compare.html` replays the scripted interleaving cases under RGA and FugueMax side by side. `lab.html` runs a fuzz seed in the browser and steps through it. Both use `replay` from core, which lives next to `check` so the browser and the fuzzer run the same code. Frames are computed up front, so stepping back is an array lookup. The lab does not run the FugueMax tree oracle: that stays in `npm run fuzz`.

**What ships is the editor alone (2026-12-22).** Cris's rule: users see the text editor, not the pages that simulate or explain Dipper. So `npm run build:client` builds `index.html` only. The links to `compare.html` and `lab.html` sit between two comment markers in `index.html`, and a build step of a few lines (`src/product.ts`, tested on the real page) cuts the marked lines, so the built page has no link to a page that is not there. The built editor also runs one ordering: `main.ts` passes the default alone when Vite says this is not the dev server, and `?algorithm=rga` is then answered with the usual error box. Under `npm run dev` nothing changed: all three pages, the menu and both orderings are there, and the browser tests run against that. Why markers and not a second HTML file: one editor page stays the single source, and the test fails if a marker loses its partner. Not changed: the relay still accepts either ordering from a client.

**The editor page ships without its developer tools (2026-12-22).** The same markers now also wrap four parts of `index.html`: the line under the heading that explains the CRDT, the "Go offline" switch, the box of facts (document, ordering, replica ID, relay, editor) and the hints under the editor with the links to a second tab and to the other editor. The page script looks these up with `findId`, which returns null, and skips what is missing. Everything else it looks up with `byId`, which throws. A test holds the two in step on the real files: every `byId` element must survive the cut, and what the cut removes must be exactly what the script looks up with `findId`. Offline editing itself is not a developer tool and stays: the queue in the browser and the reconnect are untouched, and only the switch that plays a lost connection is gone. The browser tests use that switch and the replica ID, and they run against `npm run dev`, where both remain.

**Why plain HTML pages and no framework.** Three small pages with a few buttons. A framework would add a dependency to defend and nothing to show. A test checks that every element ID a page script asks for exists in its HTML file.

**`npm run dev`.** `scripts/dev.mjs` starts the relay and Vite as plain node child processes, prefixes their output, and stops both when either exits (SIGTERM, then SIGKILL after 3 s). No extra dependency for process management.

**A taken port does not stop `npm run dev`.** Port 5173 is the default of every Vite project and 8787 that of other tools, so another program often has one. The script first asks whether anything accepts a connection on each port (`packages/server/src/free-port.ts`), takes the next free one if so, and prints the address to open. It asks by connecting, not by listening: whether a second listener is refused depends on the system, a connection that is accepted does not. A moved relay port reaches the pages as `VITE_RELAY_PORT`, so the bare address still finds the relay. A port named in `PORT` (the relay) or `PAGES_PORT` (the pages) is used as given. `npm run dev:client` alone still fails on a taken port, as before.

**The browser tests pick their own ports, and never use a server that is already there.** They used to expect the pages on port 5173 and to reuse whatever answered there. On Cris's Mac another program has that port, so `npm run e2e:latency` opened that program's page and failed with "element not found" (2026-12-22). Now `playwright.config.ts` asks for a free port for the pages and one for the relay with the same `free-port.ts`, starts `npm run dev` on exactly those two, and the tests read the relay's port from `e2e/ports.ts`. The ports are kept in two environment variables, because Playwright reads its config again in every test process and those must get the same answer. Turned down: keep reusing a running server and check that it is Dipper. No check tells one dev server from another for certain, and a test should not depend on what else runs on the machine. The cost: with `npm run dev` already running, the tests start a second relay and second pages.

**The undo keys did nothing until brief B12.** They now undo by ID, see "Undo keys in the editors" below. The first choice is kept here as it was made. A browser test showed that "no undo" was not true: with no history extension, Chromium ran its own undo on the page. Ctrl+Z took back the last character typed in that tab, and CodeMirror turned that into a delete op. The browser's undo list knows nothing about edits from other tabs and differs between browsers, so what a second Ctrl+Z does after remote text arrived is not something this code controls. Options:

| Option | For | Against |
| --- | --- | --- |
| A. Leave the browser's undo on | No code. Takes back simple typing in a tab that works alone | Works by accident. Differs per browser. Not safe to reason about once others edit |
| B. Cancel it in both editors | The limit in the README is true in every browser, and a test holds it | Ctrl+Z does nothing, which a user will notice |
| C. Build undo in the CRDT | The right answer for a real editor: undo only your own ops, as new ops | A feature with its own design (what undoing a delete means, redo, grouping). Not started |

Choice: B, because A cannot be defended and C is a feature that has to be asked for. Both editors cancel the `beforeinput` event that announces `historyUndo` or `historyRedo`, which covers the keys, the Edit menu and gestures. Easy to reverse: remove the handler.

Known limits:

- The DOM glue and the CSS are not covered by tests. Everything below them is.
- Undo is the project's own, by ID ("Undo" and "Undo keys in the editors" below). CodeMirror's history extension is not loaded, and the browser's own undo and redo stay cancelled in both editors.
- Remote cursors are described in the M6 section.

## M6: Offline edits, snapshots and presence

Three additions on top of M5. None of them changes how text is ordered: the core ordering code and the relay's append rules are the same as before. The pieces are `packages/core/src/snapshot.ts` and `presence.ts`, `packages/server/src/snapshot.ts`, and in the client `offline-queue.ts`, `indexeddb-storage.ts`, `cursors.ts` and `carets-cm.ts`. The protocol version went from 1 to 2 because `welcome` may now carry a snapshot and there is a new `presence` message. A version 1 client is refused with `unsupported-version`, not half understood.

### Offline edits

**What was already there.** M5 kept local edits in the `Doc` while the socket was down and the handshake sent them on reconnect. That covers a network drop. It does not cover a reload or a closed tab, because the `Doc` lives in memory.

**Why store ops, and only the unconfirmed ones.** The queue (`offline-queue.ts`) writes every local op to IndexedDB and removes it when the relay says it holds it. An op is the unit the rest of the system already speaks, so nothing new has to be merged: on the next load the stored ops go into the new `Doc` with `applyAll`, exactly as if another replica had sent them, and the normal handshake sends the relay what it lacks. The alternative, saving the whole document in the browser, also survives a reload and lets the page show text with no relay at all, but it stores the document twice (relay and browser), needs its own rule for when the saved copy is stale, and is not needed for the requirement, which is that an offline edit is never lost. Brief B20 built it later, next to the queue and not in its place: see "The copy in the browser".

**Why a new replica ID on every load still works.** A page load always edits under a fresh ID (see `newReplicaId`), so two tabs can never issue the same op ID. Stored ops keep the ID of the page that made them. The new page never makes ops under that old ID, it only passes them on, so there is no risk of numbering clash and no ID to save and reuse. The sync client counts and resends ops of any agent that the relay lacks, not only its own.

**Why nothing is applied twice.** Delivery is at least once on purpose. A page can die after sending an op and before the ack, and then the next load sends it again. The relay recognises a logged ID, ignores the op and still acks it, and `Doc.apply` ignores an op it already has. The acceptance tests in `packages/server/test/offline.test.ts` run the real relay, sync client and queue together and cover: two clients editing while disconnected, a page that died before the ack, a page that died before anything was sent, and offline edits across a reload on top of a snapshot.

**Ops that depend on text the page does not have yet.** A restored op can name characters that only the relay holds. `Doc.apply` keeps such an op in its causal buffer until its dependencies arrive, which is the same mechanism that handles out of order delivery, so the queue needs no ordering logic of its own.

**Limits.**

- Writes are batched per microtask and IndexedDB is asynchronous, so a tab killed within milliseconds of a keystroke can lose that keystroke.
- After a reload with no relay, restored edits that depend on text this browser has no copy of are kept but not shown until the relay answers. Since B20 the browser has a copy of most of that text ("The copy in the browser").
- The IndexedDB adapter (`indexeddb-storage.ts`, about 60 lines) is not covered by tests: Node has no IndexedDB and adding a fake one is a new dependency. The queue logic above it is tested against an in memory storage with the same interface.
- Two tabs on one document share one range of keys. That is harmless (ops are idempotent and each tab removes only what the relay confirmed) but means a second tab may resend what the first already sent.
- The page waits for the stored ops before it says hello. If the browser never answers the IndexedDB open, the page does not sync. A failed open is handled: the page carries on without storage.

### Snapshots

**The problem.** The op log only grows, and a new client had to download and apply all of it. On the automerge-paper trace (259,778 ops for a 104,852 character document) the log is 53.2 MB of JSON.

**Options.**

- A. Relay checkpoint: save the relay's own state (version vector and logged flags) so a restart does not reread the log. Cheap, but it does nothing for a joining client, and the file store already keeps the entries in memory.
- B. Document snapshot built by the relay: the relay builds a `Doc` from the log with the same core code the clients run, packs the items into runs, saves that next to the log, and sends it in the `welcome` together with only the ops logged after it.
- C. Snapshot uploaded by a client: no CRDT code on the server, but the relay would have to trust one client's view of the document, or verify it, which needs the CRDT code anyway.

**Choice: B.** It is the only option that shortens a join, and the server already depends on the core package for the protocol types. The log stays the truth. A snapshot is a cache: the file can be deleted and is rebuilt from the log, and on load the relay drops a snapshot whose version does not match the log prefix it claims to cover. This is easy to reverse, since removing it only costs join time.

**What it costs, measured.** One run on the automerge-paper trace with FugueMax (4 core Intel Xeon at 2.30 GHz, Node 22):

| | Op log | Snapshot |
| --- | --- | --- |
| JSON size | 53.2 MB | 1.92 MB (27.7x smaller) |
| gzip size | 4.27 MB | 0.25 MB |
| Parse and load into an empty `Doc` | 545 ms | 255 ms |

Building the snapshot from a loaded `Doc` took 33 ms. The snapshot has 10,824 runs for 182,315 items.

**Why runs.** Typing produces items that sit side by side, come from one agent with consecutive seq and lamport, each with the previous one as its left origin and all with one right origin. A run stores that stretch as one object with its text. Deleted items stay in the run (they are still origins of later ops) and are marked by a list of lengths, visible first.

**Why this weakens "the relay keeps no CRDT state", and why that is acceptable.** M5 argued that a relay bug cannot reorder text because the relay has no say in order. That is still true for the log and for every client that joins with a non-empty version. A client that joins empty now trusts the order inside the snapshot. The mitigations: the snapshot is built by the same integrate functions the clients run, the tests compare a snapshot-loaded document with a full replay item by item (40 seeds for the builder, 20 for the relay across a restart), and the full log is kept, so a bad snapshot can be deleted and nothing is lost.

**Who gets a snapshot.** Only a `hello` with an empty version. A client that already holds ops gets the ops it lacks, as in M5, because a snapshot can only be loaded into an empty `Doc`. If a client that is not empty is sent one anyway, it closes and says hello again.

**When one is taken.** At three moments:

1. While ops arrive: when the ops logged since the last snapshot number at least 1,000 (`SNAPSHOT_EVERY`) and at least half of what that snapshot covers (`SNAPSHOT_GROWTH`).
2. When a client joins with nothing and 1,000 or more ops were logged since the last snapshot.
3. When the last client leaves a document.

**When one fails (brief B1).** A snapshot that cannot be built or saved (a full disk, say) used to be tried again at each of those three moments. With every batch of ops the relay then built the whole document again, only to fail the same way: a full disk made the relay slow in proportion to the document. Now a failure starts a wait. Nothing is tried until 1,000 more ops are logged (`SNAPSHOT_EVERY`), then 2,000 after the next failure in a row, then 4,000, doubling up to 64,000 (`SNAPSHOT_RETRY_CAP`). A snapshot that works resets the wait.

- **Counted in ops, not seconds.** The relay has no clock and its tests feed it frames. A document nobody types in costs nothing to leave without a snapshot. One that many type in reaches the next try soon.
- **One rule for all three moments.** The wait sits at the top of `takeSnapshot`, which every caller goes through. So during a wait a client that joins with nothing gets the ops as a plain list, as it would with no snapshot at all, and the last leave tries nothing either.
- **Kept in memory, per open document.** A document that is unloaded, or a relay that restarts, forgets the wait and tries once at the next chance. That is one extra try, and it lets a disk that was freed in the meantime be used at once.
- **Cost of waiting.** A welcome carries more loose ops, which makes a join slower. It is still correct: a snapshot is a cache of the log.
- **Tests.** `packages/server/test/snapshot.test.ts`, "after a snapshot failed to save" (4 tests): 20 batches that each make a snapshot due give 5 tries (after batch 1, 2, 4, 8 and 16) where they gave 20, the room keeps taking ops through every failure, a success resets the wait, and a join with nothing or the last leave during a wait tries nothing.

The first version took one every 1,000 logged ops. A snapshot costs time in proportion to the document, so a run of n ops cost n / 1,000 builds of a growing document: O(n²). One paste of 320,000 characters kept the relay busy for 28 s, against 1.2 s with snapshots switched off (`npm run bench:relay`, `docs/BENCHMARKS.md`). Options:

| Option | For | Against |
| --- | --- | --- |
| A. Every 1,000 ops | Simple. A join never waits for a build | O(n²) for a long run, as measured |
| B. The interval grows with the document | Total build work stays in proportion to the log, the way a growing array doubles. With a growth of 0.5, all builds of a run together cost at most about three times the last one | Between two snapshots the loose ops can be half the document, too many to send in a welcome |
| C. Only when somebody joins, and on last leave | No cost while ops arrive | The first join after a long run replays all of it before its welcome |
| D. On a timer, or when the document goes quiet | Never in the way of a burst | The relay has no clock today. Its tests feed frames and read frames. A timer makes it harder to test and its behaviour depends on timing |
| E. Keep a `Doc` in memory per document | No replay for a snapshot | Writing the snapshot is still proportional to the document, so still O(n²), and the relay would hold CRDT state all the time |

Choice: B, with moment 2 to cover its weak side. A welcome still never carries 1,000 loose ops or more, as before. A long run costs time in proportion to its length. A join pays for at most one build, and joins cause at most one build per 1,000 logged ops, which is the bound the fixed interval had. Growth 0.5 was picked by measuring 0.1, 0.25, 0.5 and 1 at 320,000 ops: 3.1, 2.3, 1.8 and 1.7 s. Above 0.5 there is little left to win, and a larger growth makes the builds at a join and at last leave replay more. Easy to reverse: a growth of 0 is the old rule.

Building is synchronous, so it blocks the relay's event loop for that long: 33 ms for the trace above plus the replay of the ops since the previous snapshot. The build at a join after 320,000 pasted ops took about 0.3 s. A snapshot is not taken on shutdown, so a stop loses no data (the log has it), but after a restart the newest snapshot can be up to a third of the log behind, and the first client that joins with nothing waits for one build. A snapshot that fails to save is reported through `onSnapshotError` and never stops the relay. It is then tried again with every batch of ops for as long as the disk refuses, which is slow for a large document. That was so before this change too.

**File format.** `<data>/<doc>.snapshot.json` holds `{format, version, doc, seq, snapshot}` where `seq` is the number of log entries the snapshot covers. It is written to a temporary file, synced and renamed, so a crash leaves the old snapshot or the new one, never half of one. A missing, unreadable or mismatched file is treated as no snapshot.

**Limits.**

- A replica loaded from a snapshot does not hold the ops before it. `opsSince` throws below that base, so such a client cannot serve the full history to someone else. With a healthy relay it never has to.
- If the relay loses its log, a client that holds the whole history fills it in again on its next handshake, as in M5. A client that began as a snapshot cannot. It keeps retrying and says why, and goes live once another client has restored the log. If no client with the whole history comes back, the history before the snapshot is gone and that client never syncs again. The sync fuzz test loses the log on purpose and found this case: the first version refused such a client for good.
- Until brief B5, opening a document read the whole log, and the log only grew. Now the relay cuts the log at a snapshot and reads only what is left (section "The cut"). Nothing is deleted: the old ops move to an archive file. Two more files per document must be backed up with the log from then on, the base (`<doc>.base.json`) and the archive (`<doc>.archive.jsonl`). The base is not a cache: without it a cut log cannot be opened.
- A document with an ordering the server does not know gets no snapshot.
- The `welcome` is still one frame.

### Presence

**Why carets are character IDs and not indexes.** An index goes stale with the next remote edit and would have to be transformed against every op, which is the problem a CRDT exists to avoid. A caret is sent as the ID of the character on its left (`Doc.anchorAt`), or null at the start of the document. Each receiver looks that ID up in its own document (`Doc.posOfAnchor`), so the caret stays on its character whatever arrives around it. If the character is deleted the caret stays where it was, because tombstones keep their place. A selection is two such anchors.

**Why presence is not in the op log.** It is state that only matters now. Logging it would grow the log with every arrow key, and a client that joins tomorrow has no use for yesterday's carets. The relay passes a `presence` message on to the other clients of the document, remembers the last one per connection so that a late joiner sees who is already there, and sends `state: null` when a client that showed a caret leaves. It refuses a `presence` message that names another agent.

**Why last write wins is enough.** One agent owns its own caret and its messages arrive in order on one connection. There is nothing to merge.

**Why a heartbeat and a timeout.** A crashed tab or a dead network sends no leave message. Each client repeats its presence every 15 s (`PRESENCE_HEARTBEAT_MS`) and a receiver drops an agent it has not heard from for 30 s (`PRESENCE_TIMEOUT_MS`), two heartbeats, so one lost message does not drop a caret. A client also clears every caret the moment its own connection is not live.

**How the page draws them.** `cursors.ts` holds who is here and returns positions on request. The page asks once per tick after any document or presence change. In CodeMirror a state field (`carets-cm.ts`) holds one widget per client and a mark for a selection, and maps them through changes in between. The color comes from a hash of the replica ID, so every client shows the same color for the same tab with nothing agreed or sent. The textarea editor sends its caret but cannot draw the others inside its text, so the list above the editor is the only sign there.

**Limits.**

- The relay does not check that an anchor exists. A client skips a caret it cannot place and shows it when the character arrives.
- No rate limit: a client sends at most one presence message per tick, which is still one per caret move.
- In the CodeMirror editor a caret position costs a binary search in the pair list for each move of the local caret. The textarea editor still reads its text from the start for that. Each drawn caret costs a lookup by ID.
- Caret drawing is tested at the state level in Node. How it looks in a browser has not been checked.
- Presence has no names, only the first six characters of the replica ID.

## Undo

Why undo works by ID, and the options turned down, are in `docs/SYSTEM-DESIGN.md`, section 6.8. This section says how `packages/core/src/undo.ts` does it. The editors use it since brief B12, see "Undo keys in the editors".

**The interface.** `UndoManager` wraps one `Doc`. The caller gives it each local action with `record(ops, removed)`: the ops that `Doc.insert` and `Doc.delete` returned, and for deleted text one `{ anchor, text }` per run, read before the delete (`Doc.anchorAt(pos)` and the text itself). `undo()` and `redo()` change the `Doc` and return the new ops, which the caller sends like any local edit. One `record` call is one step, so a replace (a delete and an insert) is undone by one key press.

**Why the caller passes the deleted text.** A delete op names an ID, not a character. The manager could read the character from the tombstone, but then undo would break on the day tombstones stop keeping their text (`docs/SYSTEM-DESIGN.md`, section 6.4, option B). The editor has the text at hand when it deletes.

**The two rules.** Undo of an insert deletes each of its characters that is still visible, found by ID. Characters that sit next to each other go in one `Doc.delete` call. Undo of a delete inserts the same text again at `Doc.posOfAnchor(anchor)`: right after the anchor character, or where the anchor was if it is deleted now. What an undo did is filed in the redo list in the same form, so redo is the same two rules run on that entry.

**A character that comes back is a new character.** Undo of a delete cannot make the old item visible again, since a delete is final in this CRDT. It inserts a new item with a new ID. Two things in the lists can still name the old ID, and both were found by the property test on one replica:

- An older insert step lists it. Type "abc", delete "b", undo the delete, undo the typing. The second undo must also remove the new "b".
- A deleted run is anchored on it. From "apqs" delete "q", then delete "ps", then undo both. The "q" must come back behind the new "p", not behind the new "s".

| Option | For | Against |
| --- | --- | --- |
| Leave the old IDs | Nothing to build | Both cases above end with the wrong text |
| Keep a table from old ID to new ID and look every ID up | No pass over the lists | The table grows for the whole session and is never emptied |
| Replace the old ID in the lists when the character comes back (chosen) | The lists always hold live IDs. No extra state | One pass over every ID in both lists for each undo of a delete |

**What it guarantees.**

- Every op from `undo()` and `redo()` is made by `Doc.insert` or `Doc.delete`, so it carries this replica's next seq and the relay takes it as an ordinary op.
- A delete made by undo or redo targets a character of this replica that is visible. It never removes what another agent inserted.
- `record` refuses the ops of another agent, so a remote edit can never be in the list.
- On one replica with no remote edits, n undos walk back through the exact n earlier texts and n redos walk forward again.
- With remote edits there is no earlier text to return to. Text comes back after the nearest visible character to the left of where it was.
- A new `record` clears the redo list. Undo and redo do not.
- An action whose text is already gone still counts as one step and returns no ops.

**Cost.** Undo makes one op per character, so it takes about as long as the edit it takes back (`docs/BENCHMARKS.md`, "Undo and redo"). An entry holds one ID and one character per inserted character, and for a delete its text, its IDs and one anchor per run. Each list keeps at most 500 entries (`UNDO_LIMIT`) and drops the oldest. The cap counts actions, not characters: one very large paste is still one entry.

**Tests.** `packages/core/test/undo.test.ts`, 24 tests. The eight cases of brief B11, the two cases above, a walk back and forward through every state on 200 seeds on one replica, and 300 seeds of a random network with two to four replicas where undo and redo are steps like any edit. That last test checks that all replicas converge, that each undo op has the next seq of its agent, and that each delete made by undo targets a visible character of its own agent.

**Limits.**

- No grouping. Each `record` is one step, so typing "hello" key by key is five steps until B12 groups typed runs.
- The lists live in memory. A reload clears them.
- The manager is tied to one `Doc`. A client that starts over (B4) keeps its `Doc` and so keeps its list: see "Start over".
- Undo of a very large action is slow in step with its size: about 60 ms for 50,000 characters on the test machine. Compact ops (B8) are the fix, not anything in undo.

## Undo keys in the editors

Brief B12. `packages/client/src/history.ts` holds everything the two editors share. The editors only connect events to it.

**What is one step.** The core's `UndoManager` makes one step per `record` call. `History` decides when to call it:

- One local action is one step: one CodeMirror transaction, however many places it changes, or one input of the textarea. A replace is a delete and an insert in one step.
- Single characters typed one behind the other, less than 500 ms apart, are one step. The pause counts from the last key. A paste, a delete, a caret move or a pause ends the step. 500 ms is the default of Yjs (`docs/SYSTEM-DESIGN.md`, section 6.9).
- Everything typed while an input method composes is one step, and only what is left at the end counts.

**The open step is held back.** `History` keeps the step that still takes actions and hands it to the `UndoManager` as one `record` when it closes. Undo, redo and every other look at the list close it first. The other choice was to let the core merge a new action into its newest entry. That would put a rule about typing into the core, which should know nothing about keys or time.

**Input methods need the net change.** Composing rewrites its own text: "n" becomes "に", "tie" becomes "tiế". Each rewrite is a delete and an insert. Recorded as they come, an undo would take out the final text and bring the half typed one back, because undo of a delete puts its text back. So inside a composing step, a delete of a character that the same step put in removes both from the step. What remains is the final text, plus any text from before that the composition replaced.

**Who is "at adjacent positions".** The next character continues the step when it sits where a caret behind the last typed character would be (`Doc.posOfAnchor` of that character's ID). So text from someone else that lands elsewhere does not break the step, and the check needs no position bookkeeping.

**One key press, one step.** A key can reach an editor twice: as `keydown` and as the `beforeinput` that announces the browser's own undo. Both editors take the keys on `keydown` and cancel the event, so the browser sends no `beforeinput` for it. `beforeinput` with `historyUndo` or `historyRedo` still arrives for the Edit menu, the right click menu and gestures. It runs the same undo and is cancelled too, so the browser's own undo never runs. The keys are not put in CodeMirror's keymap: one function, `historyKey`, reads them for both editors, and it has its own tests.

**Which keys.** Exactly one of Ctrl and Cmd, with Z for undo, and Shift+Z or Y for redo. Never with Alt, because AltGr arrives as Ctrl+Alt and types a character. On a layout without Latin letters the physical key decides.

**How the editor learns what undo did.** Undo changes the `Doc`, and the binding shows that change as it shows any change of the document. Nothing new was needed there. The bindings gained one thing: they report each local action with its ops and the text it deleted. That text is read from the editor, which still shows it at that moment, and its anchor from the `Doc` before the delete.

**The caret after undo.** `undo()` and `redo()` return a position: behind the rightmost character that came back, or where the last removed character was. The editor puts the caret there and scrolls to it.

**Tests.** `packages/client/test/history.test.ts` (19 tests, with a clock the test moves by hand) and `packages/client/test/history-editors.test.ts` (7 tests through both bindings, including 40 seeds of random edits, undos and redos on two replicas). Three browser tests in `e2e/input.e2e.ts`.

**Limits.**

- The browser tests run in Chromium only, and only in CI.
- Composing is tested without a browser, by feeding the steps a composition makes. No test drives a real input method.
- The textarea tells a moved caret from a typed one by comparing it with where the last input left it. A browser that reports the selection before the input would end the step after every key. Chromium does not, and the browser test would fail if it did.
- The list is lost on reload, and there is no undo button.

## Load test

`packages/server/bench/load.ts` (brief B27) answers one question: how long does an edit take to reach the others with 10, 50 and 100 people in one document, and what does the relay spend. The numbers are in `docs/BENCHMARKS.md`, "Load".

**Two processes.** The relay runs in its own process, so its CPU time and its event loop delay are its own and not mixed with the clients'. Those two numbers can only be read from inside a process, so the script starts the relay through a small wrapper in the same file that calls the unchanged `startServer` and answers "start" and "stop" over Node's process channel. All clients share the second process. That gives one clock for the send time and the apply time, with nothing to sync.

**Real clients, not raw sockets.** Each client is a `Doc`, a `SyncClient` and an offline queue, as in the page. A raw socket that only counts frames would be cheaper to run, but it would not check that the text converges, and the script is also a convergence test: it exits 0 only if every client ends with the same text and every op was timed at every other client.

**The script reports how late its own event loop ran.** With 100 clients in one process, that process can be the slow part. Without this number a slow row would be blamed on the relay. In the worst case it was the client process that fell behind, and the script prints a note under the table when that happens.

**It waits for the backlog before it compares.** After the measured time the typing stops, and the script waits until every client holds every op, up to `--settle` seconds. A client that is behind is not a client that lost edits, and only the wait can tell the two apart. The first version waited 60 s at most and then failed, which is what happened on a faster machine (`docs/BENCHMARKS.md`, "Load"). A failure now names its check: not caught up in time, texts differ, deliveries missing, or relay errors.

**Typing keeps its rate.** A timer that fires late types the characters it missed. Otherwise a busy machine would quietly test a lighter load than a fast one, and the numbers of two machines could not be compared.

**Memory sets how long a case types.** All copies of the document are in the one test program, every copy keeps every op, and an op lists one parent for each person who typed at the same moment. With 100 typing that is about 5 KB per op in each of 100 copies, which fills Node's heap limit in well under a minute. The second run on a faster machine ended that way, with Node's out of memory abort and no report. So the script works out, from the measured cost per op and the heap limit, how long a case can type and stay within half of the limit. That shortens only the worst case, to a few seconds at a 4 GB limit. Spreading the clients over several processes was the other choice. It was not taken: the total memory would be the same, and the processes would have to pass each other the send time of every op.

**It stops before Node would abort.** While a case waits, the script checks its own heap and whether the relay process is still there. Past 85% of the heap limit, or when the relay has ended, the case ends with one line that says why, the cases that ran keep their rows, and the script exits 1. An abort prints a stack trace of the engine and loses every number.

**The typing stops before the script asks the relay for its numbers.** The relay answers over the process channel, and a relay that is behind reads its requests late. A script that types on while it waits puts the relay further behind and may never get the answer. This happened on a machine whose disk sync is slow. The relay also reports how far apart it saw the two requests. If that is not the measured time, its numbers are thrown away and the row says "not measured".

**The note under the table says which side fell behind.** The test program, when its own event loop ran late. Otherwise the relay, when it answered late or the clients had to wait for ops after the typing. The first wording always blamed the test program, and that was wrong on the first machine where the relay was the slow part.

**A typing client sends its caret with every character.** The page does, since the caret moves when a character is typed. The other clients move their caret once a second.

**The worst case is 100 people who put the caret at one place and type.** Each then types on at its own caret, so the first characters collide and the runs sit next to each other. That is what people can do. Always inserting at the very same position, so that every character collides, is not something a person does.

**Limits.** One machine and the loopback address, no browser, inserts only, one document. The clients' process is the limit before the relay is, in time and in memory, so this script cannot find the relay's ceiling, and its worst case is short.

## Document titles

Brief B24, design in `docs/SYSTEM-DESIGN.md` section 6.11. A document has a title apart from its ID. The ID is what `?doc=` carries and never changes, so a rename changes no link and moves no file.

**The relay decides, there is no merge rule.** A title changes rarely and needs one answer. So it is not in the CRDT: the relay keeps one record per document and the last rename to reach it wins. The price is that a rename needs a connection. The title field is closed while the page is not live, and a rename is never queued for later.

**One rule for what a title is, in the core.** `cleanTitle` in `protocol.ts`: trimmed, 1 to 200 characters, one line, any language. Characters are counted as code points, so 200 emoji are as long as 200 letters. The same function is used by `decode` (a bad title is `bad-message` before the relay sees it), by the relay before it saves, by the stores when they read or write a record, and by the page before it sends. The relay trims, so every tab shows the title exactly as it is stored. No new error code.

**Everyone is told, the sender too.** A client sends `{t: 'meta', title}`. The relay saves the record first, then sends `meta` to every session in the room, the sender included. The page shows what the relay said, not what was typed, so two tabs cannot disagree for long. `welcome` carries `meta: {title}` (null when the document has none), so a tab that joins or reconnects starts from the stored title. Protocol version 3: an older page cannot read a welcome with `meta` and is refused as with any version change.

**The record is its own file.** `<data>/<doc>.meta.json`: `{format: "dipper-meta", version: 1, id, title, createdAt, updatedAt, deletedAt}`. Written like a snapshot (temp file, sync, rename, then sync the folder), now through one shared helper `replaceFile`. A crash leaves the old record or the new one. `deletedAt` is always null for now. B26 sets it.

- *Why a corrupt record is an error and a corrupt snapshot is not.* A snapshot can be rebuilt from the log. A record cannot. If an unreadable record counted as "no record", a title would silently turn into "Untitled", and after B26 a deleted document would silently come back. So the relay refuses to open that document and names the file. A document that never had a record has no file, which is how every document from before this change opens as "Untitled" with no error.
- *Why times are numbers.* Milliseconds since 1970 need no parsing and no format rule. `version` is in the file, as in the log and the snapshot, though the brief lists only `format`.
- *A title starts no log.* The record is apart from the op log, so naming an empty document does not pin its ordering. The store tests cover this for both stores.
- *If the save fails,* the relay keeps the old title in memory and on disk, tells nobody, and the error goes to the socket layer like any store failure. The store stays usable, because a failed temp file write never touched the record.

**No clock in the relay.** `Relay` takes `now` as an option and `main.ts` hands in `Date.now`. Tests hand in a fixed number. `createdAt` is set once, at the first save. A rename to the title the document already has writes nothing.

**The page.** A text field above the editor (`#title`), set through `value` and `document.title`, never as HTML. The browser test sends markup as a title and checks that it shows as text and runs nothing. Enter sends and moves to the editor, leaving the field sends, Escape puts the stored title back. Enter while an input method is composing is left to the input method. `TitleBox` (`title.ts`) holds these rules with no DOM, so they are tested without a browser. When another tab renames while this person is typing in the field, their text is left alone, and it wins if they send it. The field takes at most 200 UTF-16 units, which is never more than 200 characters, so a title of only emoji stops at 100 in the field. The relay itself takes 200.

**Not built:** renaming while offline, a way to remove a title once set, a title in the link, and the list of documents (B25).

## Start page and the list of documents

Brief B25, design in `docs/SYSTEM-DESIGN.md` section 6.11. An address with no `?doc=` shows the documents opened on this device, newest first, and a New document button.

**The list is local, on purpose.** The relay cannot answer "which documents exist": a link is the only proof of access, and a list from the relay would give IDs away. So the list is "documents opened in this browser", kept in IndexedDB, one row per document ID: `{id, title, lastOpened, link}`. The start page needs no relay and starts no connection.

**When a row is written.** When a document goes live (`DocList.opened`, which also moves it to the top), and on every title the relay sends (`DocList.titled`, which changes a listed row and never makes one). Changes are chained, so an open followed at once by a rename ends with the new title whatever the storage does in between, and a failed write does not stop the next one.

**No default document any more.** A missing `?doc=` used to open `demo`. Now it opens the start page (`isStartPage`), and `readConfig` reports a missing name like any wrong one. `npm run dev` and the README name `?doc=demo` in full. `?doc=` with an empty value is still a wrong name with an error box, not the start page.

**New document** makes a random ID in the page: 16 characters from `a` to `z` and `2` to `7` (80 random bits) with `crypto.getRandomValues`. The core is not involved and stays free of randomness. 32 letters divide 256 evenly, so no letter is more likely than another.

**A row is data, not a trusted link.** Title and ID go into the page as text. The row's link is used only if it is an address of this site that names this document (`rowAddress`). Anything else, such as a row another script wrote, becomes a plain `?doc=<id>` address. A stored record that is not a row is skipped.

**The stored link is a secret at rest once links are signed (B6).** The row keeps the address a document was opened with, so that a signed link still opens it later. That address is already in the browser history. Removing a row removes the stored link with it. Removing a row deletes nothing on the relay.

**One database, version 2.** The list is a second object store, `docs`, in the database the offline queue already uses, so both now open it through one function that makes whichever store is missing. A connection closes itself when a newer page wants to upgrade. A tab left open from before this change has no such rule: while it stays open, a new page gets "blocked", works without stored edits and without the list for that load, and says so in the console. Closing the old tab and reloading puts it right.

**Not checked without a browser.** The IndexedDB code has no unit test, because Node has no IndexedDB and a fake one would be a new dependency. The list logic is tested against a store in memory, and the browser test covers the real one.

**Not built:** a list from the relay, search, folders, a list per person (needs accounts).

## Deleting a document

Brief B26, design in `docs/SYSTEM-DESIGN.md` section 6.11. A delete takes a document away from everyone, and removes nothing from disk.

**A delete is a mark, not a removal.** The relay writes the time into `deletedAt` of the document's record (the file from B24). The log, the snapshot and the record stay where they are. Why: a delete is the one message that takes a document from everyone at once, and a wrong click must be something Cris can undo. Clearing `deletedAt` is the whole of a restore.

**Saved first, told second.** `Relay.onDelete` saves the record, and only then sends the error `gone` to every session in the document, the sender included, closes them, and unloads the document. If the save fails it throws: nobody was told, and the document is still open, here and on disk. Each session gets exactly one frame. They are detached before they are closed, so the relay does not also tell 100 people that 99 others left.

**`gone` is an error code, not a new message.** After any error the relay closes the connection, which is what a delete needs. A client already reads errors whatever their algorithm tag. Frames that still arrive from a closed session are dropped, as before, so ops sent after the delete are not logged.

**A later hello is turned away at the door.** `onHello` checks `deletedAt` before anything else, also before the ordering check, and answers `gone`. The room is loaded for that one hello and closed again without a snapshot: turning someone away writes nothing. A deleted document is never kept loaded, so the relay reads its record again at the next hello. That is why a restore works while the relay runs.

**Protocol version 4.** `{t: 'delete'}` carries no field: the handshake already said which document. It is taken only after the handshake, like `meta`. One way in means one place to check who may delete, once links are signed (B6).

**Restore.** `restoreDoc(dataDir, id, now)` in `packages/server/src/store/file.ts` reads the record, clears `deletedAt`, sets `updatedAt`, and writes it like any record (temp file, sync, rename). `scripts/restore-doc.mjs <id>` is a thin command around it, with `DATA_DIR` as for the relay. An ID with no record is an error, so a mistyped ID cannot pass for a restore. A document that is not deleted is left as found. A record that cannot be read is an error, and the file is left as found. Nothing is created.

**The client stops, and keeps what it has.** On `gone` the sync client goes to a new status, `gone`, and schedules no retry: asking again gets the same answer. Nothing was acknowledged, so the ops the relay never got stay pending and stay in the offline queue. After a restore the next page load sends them. A delete, like a rename, is not queued: `deleteDocument()` sends only while live, and the document counts as deleted only when the relay says `gone`.

**The page.** "Delete document" stands above the editor and works only while live. The question before it (`confirm`) names the title and the ID, because many documents can be called "Untitled". The tab that deleted takes the document off this device's list and goes back to the start page. Every other tab shows "Deleted", a notice, and how many of its edits never reached the relay. That count follows edits typed after the notice, because the editor is not locked. A deleted document is also taken off the list of any browser that hears `gone` for it.

**Delete from the start page.** The start page has no connection. "Delete for everyone" on a row opens one (`deleteOnRelay`): hello with nothing, `delete` after the welcome, wait for `gone`. The relay and the ordering come from the row's own address. The row leaves the list only once the relay said `gone`. If the relay does not answer within 8 seconds, or refuses, the page says that nothing was deleted. Cost: the hello says "I have nothing", so the relay sends the document (a snapshot and the ops after it) before the delete can be sent, and the page drops it. For a document of 1,000,000 characters that is megabytes read for nothing. Accepted for now: deleting from the list is rare, and a second way in without a handshake would be a second place to check who may delete.

**Who may delete.** Anyone who can reach the relay. With no key set the relay listens on `127.0.0.1` only, so that is Cris. B6 limits `delete` to a link with the role `owner`.

**Tests.** Relay: `packages/server/test/relay.test.ts`, "deleting a document" (8 tests, written before the code): both sessions get `gone` and are closed, a later hello gets `gone` also from a new relay, ops after the delete are not logged, the same text and title come back after a restore, a failed save tells nobody. Over real sockets with the files checked on disk: `integration.test.ts` (2 tests). Restore: `file-store.test.ts` (4 tests). Client: `sync.test.ts` "a deleted document" (5 tests), `offline.test.ts` (the queue keeps the unsent edits and sends them after a restore), `delete-doc.test.ts` (7 tests). Browser: `e2e/pages.e2e.ts`, one test, runs on GitHub only.

**Not built:** removing files, a trash view, restore from the page, locking the editor of a deleted document, delete on the Cloudflare relay (B22).

## A link that goes silent

Brief B2. A link can stop carrying data without closing: a laptop that sleeps, Wi-Fi that drops with no reset. The socket then still looks open, the page still says Live, and edits pile up unsent.

**Ping and pong, and the client decides.** While its socket is open the client sends `{t: 'ping'}` every 15 s (`PING_MS`). The relay answers `{t: 'pong'}` to that client only. If nothing at all arrived for 30 s (`SILENCE_MS`), the client closes the socket and the retry that already exists connects again. The relay only answers. It keeps no time, so it stays without a clock, and the fuzzer and the relay tests need no time either.

**Any message is a sign of life.** Not only a pong: a long welcome or a relay busy with other people's edits must not look like a dead link. `onMessage` notes the time of every frame before it reads it.

**From the open, not from the welcome.** The watch starts when the socket opens, and the relay answers a ping before `hello` too. So a link that dies during the handshake is also noticed, and a handshake that is only slow is not cut off, as long as the relay gets to answer.

**One timer, moved by the clock and not by messages.** A message does not reset the silence timer. It only writes `lastHeard`. When the timer runs and something was heard since it was set, it sets itself for the rest of the 30 s. Cost on a busy link: one clock read per message, no timer churn. A dead link is still given up exactly 30 s after the last thing heard. This is why the sync client takes a `now` option. The core still has no clock.

**When the silence is not the link's fault.** Two cases, both handled by not judging: the client pings and counts a full 30 s from that moment.
- The page is hidden. Chrome slows the timers of a hidden tab, down to about one run a minute, so pings go out late and silence there proves nothing (`isVisible`). When the page is shown again, `main.ts` calls `pingNow()`: a ping at once, and 30 s to answer it.
- The timer ran more than 1 s late (`LATE_MS`). That means the page was not running: the laptop slept, or a huge paste held the main thread. This check does not depend on the order in which a browser delivers the "shown again" event and the overdue timers.

**What the person sees.** Status goes from Live to Connecting, with the line "nothing arrived from the relay for 30 seconds: connecting again". Unsent edits stay pending and in the offline queue, as for any dropped connection.

**A page from another version of Dipper stops and says to reload.** Every protocol change so far left tabs of the old page behind. The relay answers such a tab with an error in its own version, which the old page cannot read at all. Until now the page treated that as a broken frame and retried for ever. Now a frame that fails only on the version number ends in the status Refused, with "Reload the page to get the current one." Any other unreadable frame still starts a new handshake.

**Switching the watch off.** `watchLink: false` sends no ping and never gives up a quiet link. It exists for the sync fuzz test, which runs every timer it is handed until none is left: a ping timer sets itself again for ever. Nothing in the product sets it.

**Cost.** One small frame each way per client every 15 s. With 100 clients that is under 7 frames a second in each direction, next to the hundreds of edit frames the load test sends. Not measured apart.

**Tests.** `packages/client/test/sync.test.ts`, "a link that goes silent" (9 tests with a clock the test moves): closed 30 s after the last thing heard, live for 10 minutes with pongs, any message counts, the handshake is watched too, hidden page, late timer, no timer left after stop, offline, refusal and gone. "another protocol version" (2 tests). Relay: `relay.test.ts`, "ping" (5 tests): pong to the sender only, before the handshake too. Real sockets and real time with short limits: `integration.test.ts` (2 tests). Written before the code, except the two over real sockets.

**Not built:** the relay dropping sockets that went silent (B15), a ping from the relay to the client, any change to how long a retry waits.

## The relay's flags from a snapshot

Brief B3. Nothing changes for a person using Dipper: the new way to open a document is off by default.

**The problem.** The relay keeps one flag per logged op: is it an insert or not. The check of every new op needs them (section M5, "Why the causal check on append"). To rebuild the flags, the relay reads the whole log each time it opens a document. Brief B5 will cut old ops out of the log, and then they are not there to read.

**The choice: build the flags from the snapshot.** A snapshot holds two things that are enough. Its version says how many ops each agent has logged. Its runs hold every item of the document, and an insert leaves its item behind for good: a delete only marks the item, it never removes it. So for each agent, every seq below the version is a logged op, and it is an insert if an item has that ID and a delete if none has. The ops logged after the snapshot are then read and checked one by one, as before. The code is `loggedFromSnapshot` in `packages/server/src/logged.ts` and `fromSnapshot` in `packages/server/src/relay.ts`.

Why this and not a saved copy of the flags (option A under "Snapshots" above): the snapshot is already saved, already sent to clients and already checked against the log, so there is no second file that can disagree with it.

**What it guarantees.** For a snapshot that the relay took of the first n ops of a log, the flags from the snapshot plus the ops after it are equal to the flags from reading the whole log, for every agent and every seq. So the relay gives the same answer to every op a client sends after that.

**What it does not guarantee.** It trusts the snapshot for the ops the snapshot covers. Reading the whole log checks each of those ops again, and this way cannot. It refuses a snapshot only for what can be seen without those ops: an item its version does not cover, the same item twice, a count of ops that differs from the number the snapshot says it covers, or a logged op after it that does not follow from it. In each of these cases the relay reads the whole log, as it does when there is no snapshot. A snapshot that passes all four and is still not of this log would give wrong flags. Today the snapshot file is written only by the relay, from the log, so this needs a damaged or swapped file.

**Why it is off by default.** On a log that was never cut the whole log is there, and reading it is the stronger check. The option `flagsFromSnapshot` of the relay exists for the tests. The plan was that B5 turns it on together with the cut. B5 did something stronger instead: a relay opens a cut log from its base with the same `loggedFromSnapshot`, and then checks every op that is still in the log, not only those after the newest snapshot (section "The cut", "Opening a cut log"). So the option stays off, and stays an option.

**Cost.** One pass over the items of the snapshot, plus one check per op logged after it, in place of one check per op of the whole log. One flag per op is kept in memory either way. No time was measured: on a log that is still whole this saves reading ops that are already in memory, and the real saving comes with B5.

**The check moved to its own file.** `judge`, `record` and the two version helpers moved from `relay.ts` to `logged.ts` unchanged, so the tests can compare flags directly.

**Tests.** `packages/server/test/flags-from-snapshot.test.ts`, written before the code. On 40 seeds, with a snapshot taken at 4 points of each log, the flags from the snapshot equal the flags from a full replay, before and after the rest of the log is added. On the same 40 seeds two relays open the same log, one from the whole log and one from the snapshot, and get the same batches: good ops, repeated ops, ops that skip ahead, and ops that name a delete where an insert is needed. Every answer and every forwarded message must be equal. Single cases: a character outside the basic plane, an empty document, each of the four refusals above, and that the whole log is read when there is no snapshot or the option is off. `packages/server/test/sync-fuzz.test.ts` now runs its 300 seeds a second time with the option on. In that run a restarted relay opened a document from its snapshot 1,598 times.

## The yardstick: measuring next to Yjs and Loro

Brief B28. Nothing changes for a person using Dipper. The numbers and what they mean are in `docs/BENCHMARKS.md`, "Yardsticks: Dipper next to Yjs and Loro". This note records the choices behind them.

**Two libraries are installed, and only one package may use them.** Dipper's CRDT stays written from scratch. Cris said yes on 2026-12-22 to `yjs` and `loro-crdt` as development dependencies of `packages/yardstick`, for the comparison. `AGENTS.md` now says: no CRDT, OT or sync library in shipped code, and `packages/yardstick` may use them to compare. `packages/client/test/no-libraries.test.ts` holds the line in three ways: no file of the core, the pages or the relay imports either library or the yardstick package, none of the three lists them as a dependency, and a product build made inside the test holds neither name in any file. The third check builds for real because a dependency can reach a bundle without an import in our own files. It was tried: with one import of Yjs added to the editor page, the first and the third test fail.

**Why Yjs and Loro.** The brief names them (`docs/BRIEFS.md`, B28). Yjs is the library the older docs compared with. Loro is written in Rust and runs here as WebAssembly, so it shows what a compiled core gives. Automerge and Diamond Types are out of scope of the brief.

**Every measurement runs in a fresh process.** The script starts itself again for each library, trace and kind of number. Otherwise a library would run in a process that another one had already filled, and resident memory, which Loro needs because its data is outside the JavaScript heap, could not be told apart.

**One edit at a time for all three.** One transaction per edit of the trace. Grouping edits could change the times of all three, and that was not measured. A person types one character at a time, and the comparison must use the same grouping for all, so none is grouped.

**Default settings, except the replica ID.** Each library is used as its own documentation shows. The one setting changed is the replica ID, which is fixed and as long as a random one. The reason is in `packages/yardstick/libraries.ts`: with the IDs the other way round, Yjs ends the two writer trace with a text other than the recorded one.

**"Sent to a peer" is what really goes over the wire.** For Dipper that is the `ops` frame the sync client sends, envelope included, as JSON text. For Yjs it is the `update` event and for Loro `subscribeLocalUpdates`. In the two writer trace the documents talk only through these bytes, so the time there includes building and reading them.

**Two saved forms for Dipper.** The snapshot is what a new tab loads, and the op log is what holds the history. Yjs and Loro have one form each. Both Dipper forms are in the table so that nobody compares Loro's snapshot, which holds the whole history, with Dipper's snapshot, which holds none.

**Cost.** One run takes about 2 minutes. The package adds 4 packages to `node_modules`: yjs, loro-crdt, and lib0 and isomorphic.js, which come with Yjs. Nothing is added to the product.

**Check.** The script exits with 0 only when all three libraries end each trace with the text the trace records, after the edits and again after loading the saved form. It ran four times in full here.

## Snapshot by bytes, measured and left off

Brief B9. Nothing changes for a person using Dipper: the relay takes its snapshots by the same rule as before.

**The problem.** Brief B5 will cut the log at a snapshot. With today's rule the log that is kept would still be many times the snapshot, because the rule counts ops and an op in the log takes far more bytes than it adds to a snapshot (`docs/SYSTEM-DESIGN.md`, section 6.2).

**What the brief asked for.** A rule by bytes: a snapshot is due when the log after the last one takes `k` times the bytes of that snapshot, and never before `snapshotEvery` ops. `k` picked from 2, 4 and 8 with the relay benchmark, with a check that the relay does not get more than about 10 percent slower.

**What was built.** The rule is `snapshotDueByBytes` in `packages/server/src/snapshot.ts`. The relay uses it only when it is started with `snapshotTailFactor`. Without that option it uses today's rule, `snapshotDue`, unchanged.

**What was measured, and the choice.** `docs/BENCHMARKS.md`, "Snapshot by bytes (B9)". The rule keeps the log after the last snapshot at 0.5 to 2.1 times the snapshot, where today's rule leaves 13 to 36 times. But it makes a long run 1.4 to 10 times slower, for every `k` on the list. The brief allows about 10 percent. So no `k` is picked and the rule stays off. Turning it on is one option at the place where the relay is started (`packages/server/src/server.ts`), once it is affordable. Whether to wait for that, to accept the cost, or to change the plan is Cris's decision.

**Why it costs so much.** The relay holds no document between snapshots (section M6, "Snapshots"), so every build makes the whole document again from the last snapshot. Under the rule by bytes there are 19 to 207 builds in a run where today's rule has 13 or 14, because a few snapshots' worth of bytes is only a few thousand ops.

**What would make it affordable.** Smaller ops, which is brief B8: the same `k` then waits for more ops between builds. Not measured, because B8 is not built. Keeping the document in memory between builds would save about 60 percent of a build, measured on one document, and would cost memory for every open document.

**The store counts the bytes, not the relay.** New call on a store: `bytesFrom(seq)`, the bytes of the log lines from entry `seq` on. Both stores keep one running total per entry, so the answer takes no pass over the log. The brief had the relay keep its own count and rebuild it when a document is opened. The store already makes each line, so it knows the length for free, and a number that is worked out from the log when asked cannot drift from the log or be rebuilt wrongly. The file store counts each line once, when it writes it or reads it.

**The size of a snapshot is its JSON as UTF-8** (`snapshotBytes`). It is worked out only when the rule by bytes is on, because it costs one pass over the snapshot.

**Guarantee, when the rule is on.** After every batch, either fewer than `snapshotEvery` ops were logged since the last snapshot, or the log after it takes less than `k` times its bytes. A batch that crosses the line causes a snapshot at once, so the log is never more than one batch over. The guarantee does not hold while snapshots fail to save: then the wait of brief B1 applies.

**Cost, when the rule is on.** The time per logged byte spent on snapshots stays the same as the document grows, since both the cost of a build and the wait for the next one grow with the document. The constant is what the benchmark shows: 1.4 to 10 times the whole run.

**Tests.** `packages/server/test/snapshot.test.ts`, "by the bytes of the log, when the relay is told a factor", written before the code: a table for the rule (never before the fewest ops, due at `k` times the bytes, not due one byte under). One writer types 50,000 characters in 2,500 batches and the guarantee above is checked after each batch. A relay that is stopped partway and started again takes every later snapshot at the same point as one that never stopped. The store call is in the shared store tests (`packages/server/test/store-contract.ts`), which both stores pass: the count is the same after close and open, and a character of 2 bytes counts as 2. Four planted faults in the relay were each caught by these tests.

**Measured again after B34 (2026-12-23).** With smaller ops the rule is no longer slower, and today's rule keeps the log after the last snapshot under half of that snapshot in the same benchmark. So the rule is not needed for what it was built for. It stays off. Numbers and the recommendation: `docs/BENCHMARKS.md`, "Snapshot by bytes, measured again".

## Start over

Brief B4. When this was written no log was cut, so no document had a base and no client was told to start over. Brief B5 turned it on: the relay now cuts logs (section "The cut"), and the base is where the store says the log begins.

**The problem.** B5 will cut old ops out of the relay's log. The log then begins at a base: a version below which the ops exist only inside a snapshot. A client that comes back with a version below the base, for any agent, lacks ops that the relay can no longer send one by one. And a snapshot cannot simply be merged into a document that already holds something. A snapshot has no delete ops, only the marks they left, so a document cannot count them into its version.

**What was built: `Doc.startOver(snapshot, ops)`.** The document builds a new state from the relay's snapshot and the ops after it, applies on top every op it held that the relay lacks, and then takes that state as its own. In order:

1. A new empty state loads the snapshot and applies the ops after it. It now equals the relay.
2. Every op the old state applied beyond the relay's version is applied on top (`opsSince`). These are the edits made here that the relay has not logged. Their causes are in the relay's ops or in the same list, so each of them applies.
3. Ops that were waiting in the old state for an op that never arrived are handed over too. They wait on, or apply if the relay brought what they need.
4. The document swaps its state for the new one and tells its listeners once: one `load` change with the whole new text, and only if the visible text changed.

**This is not what the brief sketched, on purpose.** The brief said: make a new `Doc` from the snapshot, apply the client's own unacked ops from the offline queue, and rebind the editor to the new `Doc`. Three reasons for doing it inside the document.

1. Nothing is lost. The brief's way keeps only what the queue holds, and drops every other op that the client has and the relay lacks, with any own edit that builds on one of them. `startOver` keeps all of them.
2. No ID is ever used twice. The document goes on under the same agent, so its next op must get the next seq. That holds because the new state contains every op this agent ever made here. With only the queue, an own op that the relay had acked and later lost would be gone, the count would go back, and the next edit would get an ID that other replicas still hold for another character. Those documents would then differ for good with no error.
3. Nothing has to be rebound, and nothing is read from disk. The `Doc` object stays the same. The editor binding, the carets, the undo list and the offline queue all name characters by ID, and every ID is still there, so they keep working. Both editor bindings already replace their whole text on a `load` change. Reading the queue from IndexedDB takes time during which the person can type, and those keys would have to be caught. `startOver` is one call with no wait in it.

**What it guarantees.** After `startOver` the document is what a replica is that applied the relay's ops and this document's ops: the same items in the same order, the same visible text, and for each agent the higher of the two versions. The clock (`maxLamport`) is past every op it holds. `opsSince` of the relay's version gives exactly the kept ops, in causal order, ready to send. The call changes everything or nothing: if it answers false or throws, the document is as it was.

**When it refuses.** A document that was itself loaded from a snapshot holds the ops below that snapshot only as a snapshot. If the relay now lacks one of those, the document cannot take it out to carry it over, and starting over without it would lose text. `startOver` then changes nothing and answers false, and the sync client waits and tries again later with the notice "the relay lacks ops that this document was loaded without", exactly as it already does for a plain handshake in that state. This needs a relay that lost part of its log.

**The edge case of ops of other agents.** The brief asked for a note on the ops of other agents that a client holds and the relay lacks, which its own design drops. Here they are not dropped. They are in the list of step 2 like the client's own ops, they are applied on top, and the handshake sends them to the relay, which checks each one as it checks any op. Where they cannot be carried over, the client does not start over at all (see above), so they are not dropped then either.

**Known limit: after a start over, a client cannot fill a lost log in again.** A document that started over holds every op below the snapshot only as a snapshot, its own ops too. Before, a client that never loaded a snapshot held every op one by one and could give them all back to a relay that had lost its whole log. If a relay loses its whole log after its clients have started over, there may be no client left that can, and they wait: each keeps its text and its unsent edits, but the document does not come back together through the relay. The same was already true for every tab that opened a document from a snapshot, which is every tab that opened a document someone else had written in. What protects a document is the relay's disk and its backup, not the clients. The random test below therefore restarts the relay with a moving base, but does not lose its log in those runs.

**The relay's side.** The relay knows where the log of a document begins: the version of its base, which it reads from the store when it opens the document and moves at each cut. (B4 had a test hook for this, `baseOf`. B5 took it out again.) A `hello` that is not empty and is below the base for any agent gets a `welcome` with `startOver: true`, the newest snapshot, and every op after it. Not only the ops the client lacks: the client builds on the snapshot, so it needs all of them, also those it said it holds. The newest snapshot of a cut log always holds everything below the base, because the base is an older snapshot of the same log. When the snapshot file is lost, the base itself is the snapshot. A client that says it has nothing still gets a plain snapshot, as before.

**Protocol.** Version 6. A `welcome` may carry `startOver: true`, and only together with a snapshot.

**The page.** The page remembers its own selection by the IDs of the characters it sits after, which it already works out for the other tabs. After a start over it puts the selection back on those characters with a new editor method, `select`. Every character is still in the document, so the brief's fallback "else at the start" is kept in the code but is not expected to run.

**Cost.** In time: one snapshot load, one pass over the old list of ops, the kept ops applied again, and the whole text read twice. Measured in `docs/BENCHMARKS.md`, "Start over": 135 to 214 ms for automerge-paper, against 102 to 123 ms for loading the same snapshot into an empty document. In memory: the new state is built next to the old one, so for the length of the call the document is held twice. After the call the old state is free to be collected, and the document keeps fewer single ops than before, because those below the snapshot are gone from its list.

**Tests.**

- `packages/core/test/start-over.test.ts`, 14 tests, most of them written before the code. The document ends equal to a replica that applied the ops of both sides, on 300 random histories under each ordering. The agent goes on with its next seq and a clock past every op. Listeners hear one `load` change, or nothing when the text stays the same. Waiting ops are kept. A caret kept by ID is on the same character afterwards. The undo list still works. A refusal, and a snapshot of another ordering, change nothing.
- `packages/server/test/start-over.test.ts`, 9 tests on the relay: who is told to start over and who is not, down to one missing op, that the welcome holds the whole document, that the snapshot is brought up to date first, and the cases with no base. Since B5 the base in these tests comes from real cuts.
- `packages/server/test/offline.test.ts`, the two tests the brief names, written first, and one for a client that is exactly at the base. They run the real relay, sync client and offline queue. Since B5 the log is cut in them the way it is in use: the last person leaves the document twice.
- `packages/client/test/sync.test.ts`, 6 tests on the sync client, with the wait when it cannot start over and the known limit above.
- `packages/client/test/history-editors.test.ts`: both editor bindings show the new text, undo and redo still work, and typing goes on.
- `packages/server/test/sync-fuzz.test.ts` ran its 300 seeds two more times with a base that moved at random points to the newest snapshot the relay saved. In one run the base moved 1,776 times and 1,554 clients started over, and every run ended with all clients equal to each other and to the log. B5 replaced the moved base with real cuts (section "The cut", Tests).
- Ten faults were planted in the new code, one at a time. The tests caught nine. For the tenth, a clock that stays behind after a start over, a test was added, and it catches it now.

**Not checked.** The caret and the editor after a start over in a real browser. Since B5 a relay does cut logs, so a browser test could now be written for it. None is yet.

## The cut

Brief B5. For a person using Dipper: a large document opens faster on the relay, and a tab that was away for a long time may be told to start over (B4). Nothing else changes, and nothing is deleted.

**The problem.** The log of a document only grew, and the relay read all of it to open the document. On automerge-paper that is 53 MB of log for a document whose snapshot takes 1.9 MB. What the relay reads should grow with the document, not with its history (NFR7). The history must stay on disk, because version history is a future requirement (FR12).

**What a cut is.** The relay keeps two snapshots of a document. The newest is the cache it always had. The one before it becomes the **base**: the document as it was after the first `base.seq` logged ops. The log then begins at `base.seq`. The ops below it move to the end of an **archive** file. An entry keeps its sequence number for good, so nothing else in the relay has to know that a log was cut.

Per document there are now up to five files:

| File | Holds | If it is lost |
| --- | --- | --- |
| `<doc>.jsonl` | The log, from the base on | The ops in it are lost |
| `<doc>.base.json` | The base | The document cannot be opened. It can be built again by hand from the archive, which holds every op below it. No script does that yet |
| `<doc>.archive.jsonl` | Every op below the base, from 0 on | Nothing the relay needs. The history is gone, and with it the way to rebuild a base |
| `<doc>.snapshot.json` | The newest snapshot, a cache | Nothing. The relay serves the base and takes a new one |
| `<doc>.meta.json` | Title and deleted mark | The title |

**Why two snapshots and not one** is option C in `docs/SYSTEM-DESIGN.md`, section 6.2: a client that is behind by less than one snapshot still gets plain ops, and the newest snapshot can stay a cache that the log from the base on can build again.

**When the relay cuts.** Each time it has saved a new snapshot and there was one before it, it cuts below the one before (`Relay.cut` in `packages/server/src/relay.ts`). Never below a snapshot that failed to save, and never at the base a second time. The rule for when a snapshot is taken did not change. A snapshot is also taken when the last person leaves a document, so a small document is cut too, the second time it empties.

**The order of a cut, and why it is not the order of the plan.** The plan wrote the base first, then the archive, then the log. The store does it in this order (`cutBelow` in `packages/server/src/store/file.ts`):

1. Add the entries below the new base to the end of the archive, and sync. Entries the archive already holds are skipped, so none is ever there twice.
2. Put the new base in place of the old one: temporary file, sync, rename, sync the folder.
3. Write the log again from the new base on, with `base` in its header: temporary file, sync, rename.

With the archive first, the base on disk never speaks of ops that are not in the archive yet, and a failure in step 1 changes nothing that anyone reads. An entry leaves the log only in step 3, after it is in the archive and inside the base, both synced.

| A crash, or a failure, after | What is on disk | What happens next |
| --- | --- | --- |
| Step 1, or in the middle of it | The archive is ahead of the log, perhaps with one line cut short. Base and log are the old ones | The log opens as before. The next cut drops the cut line and adds only what is missing |
| Step 2 | The base is the new one. The log file still begins at the old place | Opening leaves out the entries below the base: they are in the archive. The file takes appends as it is. The next cut writes it again |
| Step 3 | All three are new | Nothing |

A cut that fails halfway inside a running relay ends in the same states. The store then says where the log begins now, the relay goes by that, reports the failure (`onCutError`), and tries again at the next snapshot. A failed cut costs disk space and nothing else.

**The base is data, not a cache.** A snapshot file that cannot be read is treated as absent. A base file that cannot be read, is of another document, or does not fit the log beside it is an error, and the document does not open: guessing here could lose the ops below the base without anyone noticing. The store checks on open that the base begins where the log begins or later, and not past its end.

**An archive must be of this log before a cut trusts it.** A cut skips the entries the archive already holds. So an archive that is ahead of the log decides which entries may leave the log without being copied. It is ahead only after a cut that stopped halfway, and then its last line came from this log. The store compares that line, byte for byte, with the same entry in the log, and refuses to cut if they differ or if the archive reaches past the end of the log. That catches an archive left behind by an earlier document of the same name. An archive that ends before the log begins is refused too: entries would be missing from it.

**Opening a cut log.** The relay loads the base, builds its flags from it (`loggedFromSnapshot`, B3), and then reads and checks every op that is still in the log (`fromBase` in `relay.ts`). It refuses a base that holds another number of ops than it says, and a log that does not follow from it. The saved snapshot is used if it has the same version as the log at the same place. If not, the base is the snapshot. So on a cut log the relay always has a snapshot to send, and `buildSnapshot` starts from the base where it used to start from the first op.

**Lines are copied, not written again.** The first version wrote every entry out again as JSON, for the archive and for the new log. That made a long run through the relay 20 to 40 percent slower, and writing the entries out was most of it: 637 ms for 320,000 entries against 174 ms for putting the same bytes on disk. The store now remembers at which byte of the log file each entry begins and copies the lines as bytes. Before any byte is copied, it checks on the file that both ends of the range are ends of lines. So a log file that was changed under a running relay is refused and never cut in the middle of a line. With this, three runs with the cut took 4 to 8 percent longer than without it on the large paste, and 7 to 22 percent longer on automerge-paper (`docs/BENCHMARKS.md`, "The cut").

**What it guarantees.**

- The archive followed by the log is every op the relay ever logged, each once, with its sequence number, in log order. That holds after any number of cuts, after a restart, and after a crash at any step above.
- The base equals a snapshot of exactly the ops below it. Base plus log gives the same document as the whole log did.
- A client gets the same document as before the cut. One that is behind the base is told to start over and keeps its unsent edits (B4). One that holds everything below the base gets plain ops, as before.
- With the rule by bytes and factor `k`, the three files the relay reads (base, snapshot, log) stay within `2 + 2k` times the snapshot. That rule is built and switched off (Cris, 2026-12-22: "Keep it off until B8").

**What it does not give.**

- With today's rule by ops, what the relay reads is about half of what it was, not a few times the snapshot: 29,323 KB in place of 66,812 KB for the 320,000 character paste, and 31,073 KB in place of 56,240 KB for automerge-paper. The newest snapshot on disk was 271 KB and 1,218 KB then. The plan said so (`docs/SYSTEM-DESIGN.md`, 6.2). NFR7's target of about 6 times the snapshot needs the rule by bytes.
- Disk in total still grows with the history, and by a little more than before: the bases and the archive's header are new.
- The relay never reads the archive, so it never checks it either, apart from its header and its last line at each cut.
- A log that was cut stays cut. Turning `cutLog` off stops further cuts and does not put the archive back.
- A relay from before this change cannot open a log that was cut: the header says version 2. A version 1 log is still read, and becomes version 2 at its first cut. Since B34 the newest header is version 3, and a log gets it at its first append or cut ("Ops as runs", "Built so far").

**Known limit, the same as in "Start over".** After a cut, clients that were away start over, and such a client holds the old ops only as a snapshot. If the relay loses all its files, those clients cannot give the document back to it. What protects a document is the relay's disk and its backup. The backup must now hold all five files.

**Options turned down.**

- Finish a half done cut when the log is opened. That makes opening write files, and a full disk would then stop a document from opening at all. Leaving the entries out in memory needs no write.
- Close the store when a cut fails, as a failed append does. A failed cut leaves memory and disk in agreement, so the store can go on.
- One file per stretch of the log, where a cut only moves whole files into an archive folder. It would save the rewrite of the log, but it is another layout than the plan's, and after the byte copy the rewrite is cheap.
- Cut only at snapshots this relay process built itself. A document that is opened, edited a little and left takes one snapshot per visit, so it would never be cut.

**Cost.** A cut reads one small piece of each end of the archive, writes the base once (the size of a snapshot), and copies each log line twice in its life: once into the archive, and about once more in rewrites, because each rewrite copies the part between two snapshots and those parts add up to about the whole log. In memory the relay holds what it held before, minus the entries that were cut. Opening a cut log costs one parse of the base, one of the snapshot, and one check per op still in the log.

**Tests.**

- `packages/server/test/store-contract.ts`, 5 new tests that every store must pass, written before the code: after a cut the rest reads the same, reading below the base throws, sequence numbers go on, the archive followed by the log is the whole log entry for entry, a cut that does not fit is refused, and a snapshot from before the cut counts as absent.
- `packages/server/test/file-store.test.ts`, 21 new tests: the three files after a cut, a version 1 log, a crash after each step for a first cut and for a later one, an archive cut short at four places, failures of each write inside a running store, a line longer than one read of the archive's end, lines the store would write differently, a log file changed under the store, an archive of another log, and each kind of base and archive the store must refuse. A crash is staged by putting back the files a crash would have left.
- `packages/server/test/log-cut.test.ts`, 21 tests on the relay with both stores: 20 random histories cut and checked against the ops that went in, a new relay on a cut log with every check still in force, cuts across three restarts, a failing cut, a cut that gets as far as the base, a snapshot that cannot be saved, a lost snapshot file, a base that is not of its log, and the size bound with the rule by bytes, checked after every batch.
- `packages/server/test/sync-fuzz.test.ts`: the 300 seeds now run five times. Twice with logs that are never cut and with lost logs, as before. Twice with a snapshot every 8 ops, so the log is cut again and again: 1,967 cuts and 941 start overs in one run. Once with the default rule, where a log is cut as clients come and go: 784 cuts and 497 start overs. Every run ends with all clients equal, and the archive and the log together hold every op once. The runs that cut restart the relay but never lose its files, for the limit above.
- Faults were planted one at a time: 23 in the file store, 14 in the relay. The tests caught 33 at once. For three they did not, a test was added or made stricter, and it catches them now. The last one is in a line that cannot be reached, a second check that a copy did not end early.

**Not checked.** A real crash or power loss: the tests stage what one leaves, they do not kill a process in the middle of a write, and they cannot show what a disk does with a sync. Windows. A start over in a real browser. Cris's Mac. How long a relay stands still during one cut of a very large log: only the total over a run was measured.

## Ops as runs (B8, and its code in B34)

Brief B8, first PR, was this section as a plan. Cris said yes to building it on 2026-12-22. The code is brief B34, in four PRs, and "Built so far" at the end of this section says which parts exist. Everything above that is the plan. For a person using Dipper nothing would look different. A typed character would cost between a third and two fifths of the bytes on the wire, the log on disk would be at least 3 times smaller and at best about 49 times, and a tab would hold about 10 MB for a long document where it holds 75 MB today. Every number here is an estimate from `docs/BENCHMARKS.md`, "What the B8 design is estimated to reach".

**The problem.** Dipper makes one op per character and keeps, sends and stores each as its own JSON object: about 230 bytes in the log and on the wire with the replica IDs the pages use, and about 300 bytes in the memory of a tab. Next to Yjs on the same machine that is 11.4 times the bytes per edit and about 19 times the heap (`docs/SYSTEM-DESIGN.md`, 6.10, rows 1 and 2). The snapshot already stores typed text as runs. The ops do not.

**The idea.** A person types a word, and the ops of that word differ only by counting up. So write them once: where the word begins, and its text. That is a **run**: one JSON object that stands for `n` ops of one replica, `n` at least 1. A single op is a run of 1, so there is one form and not two.

### Where runs are used, and where not

The merge keeps working on one op per character. Runs are made and taken apart at the edges:

| Place | Today | With this design |
| --- | --- | --- |
| The merge (`integrate`, the stores, the fuzzer's oracle) | One op per character | Unchanged |
| What `Doc.insert` and `Doc.delete` return, what a change listener gets, what undo records | One op per character | Unchanged |
| The history a `Doc` keeps (`log`) | One object per op | Runs |
| A frame on the wire (`ops`, and the ops of a `welcome`) | One object per op | Runs |
| A line of the relay's log and archive | One op | One run |
| What the file store keeps in memory | One object per op | Runs |
| The relay's check of what it is sent | Per op | Per run, without taking it apart |
| Unsent edits in the browser (IndexedDB) | One record per op | Unchanged |
| The snapshot | Runs of items | Unchanged |

Why not runs all the way into the merge: that would change the ordering code, the tree store and the change events at once, and those are the parts the convergence proof and the fuzzer stand on. Packing at the edges leaves all of them as they are, and every byte that is counted (wire, disk, heap) is at an edge. A paste still makes one short lived object per character while it is applied. If that ever shows in a profile, applying a whole run in one step is a later change that needs no new format.

### The run rule

Ops `o[0]` to `o[n-1]` of one replica are one run when, for every `k` from 1 on:

1. `o[k].id.seq` is `o[k-1].id.seq + 1`, and `o[k].lamport` is `o[k-1].lamport + 1`.
2. `o[k].parents` is exactly `[o[k-1].id]`: nothing from anyone else arrived in between.
3. For inserts: `o[k].originLeft` is `o[k-1].id`, every op has the same `originRight`, and `o[k].pos` is `o[k-1].pos + 1`.
4. For deletes: all targets are of one replica, and either each target's seq is one more than the one before and `pos` stays (the Delete key, a deleted selection), or each is one less and `pos` goes down by one (Backspace).

Points 1 and 3 without `pos` are the rule the tree store joins items by (`canJoin` in `packages/core/src/store/tree.ts`) and the rule the snapshot packs by (`encodeRuns`). Today those two write the same five comparisons out separately. The code PR moves them into one function that the tree store, the snapshot and the op packer all call, so there is one run rule in the code and a test that fails if they drift. What the tree store adds on top stays its own: both runs deleted or both not, a longest run, and its handling of characters that take two string units. Those are about how a store keeps items, not about what was typed.

Point 2 is what makes a run safe to take apart and put back: inside a run, each op depends on the op before it and on nothing else.

### The form

Short names, because a name is paid for with every key press. An ID is written `[replica, seq]`, or as the bare `seq` when it names the run's own replica.

| Field | Meaning | When left out |
| --- | --- | --- |
| `a` | Replica of every op in the run | Never |
| `s` | Seq of the first op | Never |
| `l` | Lamport time of the first op | Never |
| `i` | `pos` of the first op | Never |
| `p` | Parents of the first op, a list of IDs | The one op before it of the same replica, `[a, s-1]` |
| `t` | Insert: the text, one op per code point | It is a delete |
| `ol` | Insert: left origin of the first op, or `null` | The op before it, `[a, s-1]` |
| `or` | Insert: right origin of every op | `null`, the end of the document |
| `d` | Delete: target of the first op | It is an insert |
| `n` | Delete: how many | 1 |
| `back` | Delete: `true` when targets and `pos` count down | They count up and `pos` stays |

A run has `t` or `d`, never both. A run with `s` of 0 has no op before it, so it must write `p` and, for an insert, `ol`. Nothing is implied by an earlier run or frame: a run can be read by itself, which is what lets the relay store and pass on what it was sent without rewriting it.

"hello" typed at the end of a document, and three presses of Backspace after it:

```json
{"a":"ann","s":40,"l":57,"i":12,"t":"hello"}
{"a":"ann","s":45,"l":62,"i":16,"d":44,"n":3,"back":true}
```

Today these are eight ops of about 200 bytes each.

Three functions in the core, pure and without state: `packOps` (ops in order to runs), `opsOfRun` (a run to its ops, one at a time) and `splitRun` (a run to its first `k` ops and the rest). A check of the shape of a run that came from outside sits next to `assertOpShape` and rejects: a text that is empty or holds half of a character pair, a count below 1 or above 1,048,576 (what the frame limit of 1 MiB allows an insert run), a delete that counts down past seq 0 or position 0, and a first op that leaves out what it has no default for.

`pos` stays, though nothing reads it today. It is what would let Dipper later keep no CRDT structure between merges (`docs/SYSTEM-DESIGN.md`, 6.13), and that door costs 10 bytes per edit. Dropping it is in the estimates for scale and is not proposed.

### On the wire: protocol version 7

- `ops` frames and the `ops` of a `welcome` carry runs.
- `algorithm` is sent in `hello` and `welcome` only. Today all ten message types carry it, 23 bytes each time. The relay ties a connection to one document and one ordering at the handshake and nothing after that can change either, so the other frames repeat what both sides already checked. `v` stays in every frame: it is 6 bytes, and "a peer on another version is refused, not half understood" stays true frame by frame.
- A page on version 6 is refused with `unsupported-version` and says to reload, as today (B2).

JSON stays (the brief). A binary form is a later question for the numbers. After this design a key press is about 94 to 111 bytes, of which 26 are the frame around the run, where a Yjs update is 24 in all.

### The relay's check

The relay keeps one flag per logged op and replica: true for an insert (`packages/server/src/logged.ts`). `judge` moves from an op to a run and gives the same four answers:

- **new**: `s` is the next seq of its replica, every parent is logged, and every ID the run names is a logged insert. For an insert run that is `ol` and `or`, two lookups however long the text is. For a delete run it is each of its `n` targets, after one comparison shows the whole range is inside what is logged.
- **duplicate**: the whole run is below the next seq.
- **A run that begins below the next seq and ends above it** is cut with `splitRun`. The first part is a duplicate, the rest is judged. Today a batch that repeats some ops is handled op by op in the same way.
- **gap** and **invalid** as today: something named is not logged yet, or can never be an insert.

Then it records `n` flags. The code PR has a property test that says the two agree: for random histories, judging a run gives what judging its ops one by one gives.

### The log, the archive and old files

- **A line is a run. A sequence number still counts ops.** A run of `n` ops takes `n` sequence numbers. So a snapshot's `seq`, the base and the check that a base covers as many ops as the flags say all mean what they mean today. `readFrom(seq)` gives runs, and cuts the first one if `seq` falls inside it.
- **Log header version 3.** Version 2 code refuses it by the header, with a clear message, as version 1 code refuses a cut log today. The first time the new relay appends to a log with an older header, it first writes the log again under the new header, by the same temp file, sync and rename the cut uses. The lines are copied as bytes.
- **Old lines are read for good.** A line with a `kind` field is an op in today's form, and is read as a run of 1. A line without it is a run. That holds for the log and for the archive, which is only ever added to and so will hold old lines followed by new ones. The archive's header stays at version 1: no code reads an archive line for its meaning (the cut compares bytes), so no old reader can misread a new line. The first reader that does, a script to rebuild a base, has to know both forms.
- **Runs are joined across key presses when the log is written again, not when it is appended to.** An append stays what it is: the lines as they came, synced before the ack (NFR5). The cut already writes the log again from the base (`docs/DESIGN.md`, "The cut", step 3), and the store has those entries in memory as runs. It packs them and writes the packed lines. This is where 69 bytes per op as sent go toward the floor of 5. The archive then gets lines that an earlier cut packed, still as a copy of bytes.
- **A run on disk never crosses the base or the newest snapshot.** Both are named by sequence number, and the cut copies whole lines. Packing joins on each side of those two points and not across them.
- The snapshot and the base file keep format 1.

A relay that goes back to older code cannot open a log with header 3, the same one way step B5 was. The PR that brings it says so first.

### The document's own history

`Doc.log` becomes a list of runs. When an op is applied, it extends the last run if the run rule holds, else it starts a new one. The order of the list stays the order ops were applied here, which is a causal order.

- `opsSince` and `allOps` stay for tests and for `mergeFrom`, and take runs apart as they go. New next to them: `runsSince(version)`, which the sync client sends from, and which cuts a run that the other side holds part of. A count of applied ops replaces `allOps().length`.
- `applyAll` accepts runs and applies their ops one at a time.
- The buffer of ops that wait for something they depend on holds runs, not ops. A run that is not ready costs one entry however long it is.
- With many people typing at the same moment, point 2 of the rule fails for almost every op, and the history is one run per op again, in the smaller form. Runs pay where one person types a stretch alone, which is most of a document's life. The estimates are for one writer.

### Undo, start over, and unsent edits

- **Undo** (B11) records what `insert` and `delete` return, which stays one op per character, so nothing in it changes. It keeps one ID per character for at most 500 actions. A very large paste is one action. That is outside the heap number measured here and is left as it is.
- **Start over** (B4): the `welcome` carries runs, and `Doc.startOver` takes them. Inside, it applies them to a fresh document and adds `runsSince` of this one, where it uses `opsSince` today. What it promises does not change.
- **Unsent edits in the browser** stay one record per op in IndexedDB, keyed by replica and seq, in today's form. So a page that updates finds what an older page left and can read it. Storing runs there is not needed for either target.

### Room for more than one text (design note, not built)

`docs/SYSTEM-DESIGN.md`, 6.15, asks that this change leave room for a document that holds several objects. It does, this way:

- A run may later carry `o`, the ID of the object it belongs to. No `o` means the one text, so every run written before that day stays valid. A run never spans two objects.
- What kind an object is (text, map, list) is said once, by the op that makes the object, not in every run.
- A snapshot would move to format 2 with a list of objects, each with its ID, its kind and its own runs. Format 1 is read as the one text.
- Version 7 rejects a run with a field it does not know, `o` included. Adding objects is therefore a protocol and format step on purpose: a peer that does not know objects must refuse, not drop half a document.

### What this does not fix

- **An op with many parents.** 100 people typing at one place means about 100 parents per op. The new form writes each in 21 bytes where today's takes 35. The count stays. A real fix changes what a parent is, and is not part of this.
- **The version vector** in `hello` still has one entry per page load that edited (6.10, row 6).
- **The snapshot** keeps its long names and full IDs. On automerge-paper it is now larger (2.15 MB) than the whole history would be as packed runs (1.23 MB). B29 changes the snapshot format anyway and can take the short ID form with it.
- **A frame per key press** has a floor in JSON: 26 bytes of frame and 68 to 85 of run.

### Targets

B28 proposed two numbers, both on automerge-paper in `npm run bench:yardstick` (`docs/BENCHMARKS.md`, "Proposed targets for B8"):

| | Today | Target | Estimate for this design |
| --- | --- | --- | --- |
| Sent to a peer per edit | 278.6 bytes, 11.4 times Yjs | At most 4 times Yjs, 97.2 bytes | 93.9 bytes, 3.9 times |
| Heap after all edits | 75.0 MB, about 19 times Yjs | At most 3 times Yjs, 11 to 12 MB | About 10 MB, 2.5 to 2.7 times |

The wire estimate passes by 3 bytes, and only with the bare seq for an ID of the run's own replica, which helps every op of a trace with one writer and fewer ops in real use. If the measured number lands above 97.2, the honest choices are to move the target to 5 times Yjs or to drop `pos`, and that goes back to Cris with the number. It is not to be met by tuning the benchmark.

The log has no target from B28, and none is set here, because where it lands between the two estimates depends on how often the relay cuts, which was not estimated. The code PRs report it instead: bytes per op of the log and the archive for automerge-paper sent one edit per frame, before and after a cut, next to today's 230.

### The test plan for the code

1. **Round trip, as a property test.** For random causal histories from the fuzzer's generator: `opsOfRun` over `packOps(ops)` gives back `ops`, field by field. The same after `splitRun` at every point of every run. Text with characters outside the basic plane included.
2. **One run rule.** The tree store, `encodeRuns` and `packOps` call one function. A test plants a difference and must fail.
3. **The fuzzer with runs on.** `npm run fuzz` sends every delivery through `packOps` and back, in both orderings, 10,000 seeds each, and compares with the oracle as today. The sync fuzz does the same through the relay, with cuts and start overs.
4. **The relay's check.** The property test above: per run and per op agree. Plus runs that overlap the log, runs with a count out of range, and a delete run that names something that is no insert.
5. **Old files.** A log and an archive written by today's code, checked in as test files, load to the same document text and version as before the change. A log with old lines followed by new lines does too. A log with header 3 is refused by a stub of the old reader with its message.
6. **A crash at each step** of the write under the new header and of a cut that packs, staged the way the tests of the cut stage it.
7. **The numbers.** `npm run bench:yardstick` prints the two targets as met or not. `npm run bench:relay` gets a case that sends one edit per frame and prints bytes per op of the log and the archive, before and after a cut.
8. **Faults planted** one at a time in the packer, the splitter, the check and the store, as for B5, and counted in the PR.

### The code, as four PRs after Cris's yes

One code brief is written from this section and takes the number B34. It is built as four PRs so that each can be read and merged by itself, and each leaves the app working:

| PR | What | Version change | Number it moves |
| --- | --- | --- | --- |
| 1 | The run in the core: the form, `packOps`, `opsOfRun`, `splitRun`, the shape check, the one run rule. Nothing uses it yet | None | None |
| 2 | The wire and the log as sent: protocol 7, the relay's check per run, log header 3, old lines read | Protocol 7, log header 3 | Bytes per edit. Log about 3 times smaller |
| 3 | `Doc` keeps its history as runs. The file store keeps runs in memory | None | Heap of a tab, memory of the relay |
| 4 | The cut packs the log | None | Log, from about 69 bytes per op toward 5 |

After PR 4 the snapshot rule by bytes (B9, built and switched off) is measured again, since smaller ops change when it would fire, and the result goes to Cris. He said to keep it off until B8 (2026-12-22).

### Built so far

**Part 1 of 4, the run in the core** (`packages/core/src/run.ts`). Nothing sends, stores or keeps a run yet, so nothing changes for a person using Dipper, and no version changed.

What part 1 guarantees:

- `opsOfRun` over `packOps(ops)` gives `ops` back, field by field, for every list of ops that `assertOpShape` accepts and whose positions are not negative.
- Each stretch of ops has exactly one way to be written. `packOps` writes it, and `assertRunShape` rejects every other way: a default written out, an ID of the run's own agent written in full, a count of 1, a field it does not know. So two peers that hold the same ops write the same bytes, and the relay can compare lines as bytes, as the cut does.
- `splitRun` gives two runs in that one form that stand for the same ops, and packing them again gives the run back.
- One run rule: `continuesStretch` in `run.ts` is what the tree store (`canJoin`), the snapshot (`encodeRuns`) and `packOps` all call.

Three points the plan did not spell out, found while building:

- **Half of a character pair is never joined.** `assertOpShape` accepts an insert of one lone surrogate. Two of them side by side in one text would read back as one character, so `packOps` keeps such an op by itself. Since part 2 `assertRunShape` accepts it alone, as a run of one, and rejects it inside a longer text: the wire has to carry every op a document can make. The snapshot's check still rejects such text, which is older than this work and not changed by it.
- **A position is never negative in a run.** `assertOpShape` only asks for a whole number. No `Doc` makes a negative one.
- **A run holds at most 1,048,576 ops**, also when `packOps` builds it: a longer stretch becomes two runs.

Cost: `packOps`, `opsOfRun` and `splitRun` take time in step with the ops they are given and keep nothing. `packOps` makes one string per run by adding one character at a time. `assertRunShape` reads the text of an insert run once and is independent of the count of a delete run. The tree store's `canJoin` now calls a function where it had the comparisons inline: `npm run bench` on automerge-paper gave a median of 506 and 571 ms for local apply with the change and 552 ms without it, and 284 and 310 ms against 274 ms for remote apply, with a spread of 30 percent or more within each run. No difference that this machine can show.

Tests of part 1 (`packages/core/test/run.test.ts`, 64 tests):

- 200 seeded histories of three replicas that type words, press Backspace and Delete, delete selections and merge: every op comes back, every run passes the shape check, and a run survives JSON. The test also counts that long insert runs, runs of deletes in both directions and text outside the basic plane all occur more than 50 times.
- Every run of 60 of those histories cut at every point, more than 5,000 cuts.
- The two runs of the example above, byte for byte.
- 18 pairs of ops that differ from a run in one point each stay two runs.
- 36 malformed runs are rejected, 7 at the edges are accepted.
- The one rule: 100 random lists of items give the same stretches in the tree store, in `encodeRuns` and in `packOps`. A fault planted in the tree store's or the snapshot's call makes it fail.
- 55 faults were planted in `run.ts` one at a time. The tests caught 50 at once. Four were missed, tests were added, and they are caught now. The last one changes nothing that can be seen: a run with both text and a target is still rejected, by the check for unknown fields.

**Part 2 of 4, first step: the wire** (`packages/core/src/protocol.ts`). Protocol version 7. Part 2 is built as two PRs, the wire first and the log second, so that the format on the wire and the format on disk change one at a time. The log on disk is not touched by this step.

What it does:

- `encode` packs the ops of an `ops` frame and of a `welcome` into runs. `decode` checks the runs and hands back the ops they stand for. The relay, the sync client and every test keep working with one op per character, so nothing else had to change shape.
- `algorithm` is written in `hello` and `welcome` only. `decode` refuses it in any other frame, so the 23 bytes cannot creep back. The relay no longer compares it frame by frame, and the client checks it on the `welcome`.
- **The relay reads at most 16,384 ops from one frame** (`MAX_OPS_PER_FRAME`), counted from the runs before any op is made. A run is short however many ops it stands for: a frame of 73 bytes can name a million deletes, and without the limit the relay would build a million objects before it could refuse them. The sync client sends 500 per frame. A client reads any number from its relay, since a `welcome` can be long.
- A `welcome` is packed over all its ops at once, so a late joiner gets a word as one run even if it was typed one key press per frame.

What it guarantees: for every list of ops that `assertOpShape` accepts and whose positions are not negative, `decode(encode(message))` gives the same ops, in `ops` frames and in a `welcome`. Every op that `decode` hands back passes `assertOpShape`.

Cost: packing and unpacking are in step with the ops of the frame. The relay unpacks what it reads and packs what it sends, which is new work, and the frames it parses are far smaller. `npm run bench:relay`, 320,000 ops in frames of 500, run in turns: 2,238 and 2,372 ms with the change, 3,185 ms without. So the relay got faster here, about 1.3 to 1.4 times, on this machine.

Measured (`docs/BENCHMARKS.md`, "Measured: the wire"): one edit of automerge-paper is 93.9 bytes on the wire, was 278.6. That is 3.9 times Yjs, under the target of 4.

Tests: `packages/core/test/protocol.test.ts` (the exact bytes of a typed word, 60 seeded histories through `ops` frames and through a `welcome`, malformed runs, the algorithm in and out of the handshake, the limit per frame counted across runs, the version number) and `packages/server/test/relay.test.ts`, "ops on the wire" (five key presses passed on as five runs and welcomed as one, a frame over the limit refused with nothing logged, a frame at the limit taken, version 6 refused). 19 faults were planted in the protocol, the run check, the relay and the client. 18 were caught at once. The last was the version number left at 6, which no test pinned. One does now.

Not changed by this step: the relay's log, its check of each op, a document's own history, unsent edits in the browser. A page that was loaded before the relay was updated speaks version 6 and is told to reload.

**Part 2 of 4, second step: the log on disk** (`packages/server/src/store/lines.ts`, `file.ts`, `memory.ts`). Log header version 3. This is the step that changes files in the data folder.

What it does:

- **A line of the log holds a run:** `{"seq":12,"run":{"a":"ann","s":12,"l":13,"i":12,"t":"hello"}}`. `seq` is the sequence number of the run's first op, and a run of n ops takes n sequence numbers. A batch is written as the runs it packs into (`packOps`), in one write, synced before the ack as before. A run never joins ops of two batches: an append stays what came.
- **Old lines are read for good.** A line with `op` is one op in the form from before runs. A line with `run` is a run. A line with both or neither is damage. Both forms are read under any header, in the log and in the archive.
- **A log from before runs is written again once, under a version 3 header, before the first run is added to it:** temporary file, sync, rename, with its lines copied as bytes. So older code never meets a line it cannot read under a header it accepts: it refuses the file by the header, with the message it always had. Opening a log changes no file. If the log cannot be written again, the old file stays as it was and the append fails.
- The archive keeps header version 1. Its lines are old ops followed by runs.
- **The relay still gets one op per entry** from `readFrom`, and checks one op at a time (`judge`). The plan had the check per run in this part. It moves to part 3, with the history as runs: a check per run only pays once the store hands out runs.

One point is built differently from the plan. The plan said that a run on disk never crosses the base, and that a cut copies whole lines. The relay's cuts do fall between lines: it cuts at a snapshot, and a snapshot covers whole batches. But `cutBelow` takes any sequence number, the tests of the store use that, and a store that is only right for one caller is a trap for the next. So **a cut may fall inside a line, and that line is then written as two:** its ops below the base as the last line of the archive, the rest as the first line of the log. Whole lines still move as bytes. Three things follow from it:

- The check that an archive ahead of the log is the archive of this log compares ops, where it compared the last line byte for byte. A line written as two has no twin in the log to compare bytes with.
- Before a cut writes anything, it checks the log file: as long as the lines this store wrote, with a line break before the first and at the end of the last. Before, the first copy of bytes made that check, and a cut that copies nothing whole would have skipped it.
- `bytesFrom(seq)` for a `seq` inside a line counts the rest of that line as the line it would be by itself, which is the line a cut at `seq` writes. So the number is the same before and after such a cut.

What it guarantees (tests below): every logged op reads back equal under the same sequence number, through any mix of batches, cuts and reopenings. The archive followed by the log holds every op once, in the order it was logged. A file from before runs opens to the same text and version, and opening it changes no byte.

Cost:

- **Disk** (`npm run bench:relay -- --edits`, `docs/BENCHMARKS.md`, "Measured: the log on disk"): automerge-paper sent one edit per frame takes 89.4 bytes per op in the log and the archive, was 250.2. That is 2.8 times smaller. The estimate in the plan was 68.9, from 230.6: both left out the 20 or so bytes of `{"seq":n,` and `}` around each line. A paste of 320,000 characters in frames of 500 is 361 KB in the log, was 66,540 KB.
- **Time**: the relay's own run got faster with the smaller files, 1,512 ms for 320,000 pasted ops against 2,342 before this step, and a new relay opens that log in 239 ms against 1,173. Same machine, same hour.
- **Memory**: the store keeps two numbers per line where it kept one per op. For a log from before runs that is one number more per op until its lines are packed (part 4). Not measured.
- **Writing an old log again** copies the file once, at the first append after the update. Not timed. It is one read and one synced write of the log, which a cut already does at every snapshot.

Tests: `packages/server/test/lines.test.ts` (the line forms and the index of lines), `store-contract.ts` (both stores: bytes per batch, a cut inside a run), `file-store.test.ts` (a line per run, damage in either form, whole lines moved as bytes, a line written as two, an archive that is ahead, a file that grew or changed under the store, 30 seeds of random batches, cuts and reopenings with every byte count checked against the file), `logs-before-runs.test.ts` (three sets of files written by the store at commit `2b031f3`, kept in `test/fixtures/logs-before-runs`: they open the same, are written again once, survive a failed and a torn write, go through a cut together with new lines, and a relay serves them before and after a restart). 43 faults were planted in the three store files. 33 were caught at once and 7 after tests were added. The last 3 change nothing that can be seen: one makes a cut write a line anew where it could copy it, one copies whole lines one at a time, and one drops a check that the check after it repeats.

Not built yet: the store's memory and the relay's check as runs (part 3), and joining runs across batches when the log is cut (part 4). Until part 4, key presses sent one per frame stay one line each.

A finding for later: the rule that takes a snapshot by the bytes of the log (B9, switched off) now waits much longer, because a typed batch is one short line. In its test, 50,000 typed characters caused 8 snapshots where they caused more than 20. Cris asked to keep that rule off until B8 is done. It is measured again after part 4.

**Part 3 of 4, first step: the document's history** (`packages/core/src/run.ts`, `doc.ts`). No version changes. Part 3 is built as two PRs, the document first and the relay's store after it, so six PRs in all.

What it does:

- **`RunList`** (`run.ts`): runs that grow one op at a time. `push(op)` joins the op to the last run when the run rule holds, and starts a new run when it does not. `packOps` is now a `RunList` filled in one go, so a history and a frame can never pack the same ops in two ways.
- **`Doc.log` is a `RunList`.** A stretch one person typed is one entry, where each character was an object of its own.
- **`runsSince(version)`** gives what `opsSince` gives, as runs, and cuts a run that the other side holds the start of. **`opCount`** is the number of applied ops. `opsSince` and `allOps` stay, and make their ops anew from the runs on every call. So `allOps()` now costs time and memory in step with the history, where it handed out the list it already had. Callers that asked for it once per edit (two benchmarks, the simulator) now use `opCount` or the ops an edit returns.

Three points of the plan are not built, on purpose:

- **`applyAll` and `startOver` do not take runs, and the buffer of waiting ops does not hold runs.** Since part 2, `decode` hands ops to everything behind it, so nothing in the app has runs to pass in. A page that joins gets a snapshot and the ops after it, so the ops that arrive at once are few, and they die as soon as they are applied. The buffer is empty unless ops arrive out of order, which a relay that sends in log order does not do. Neither target needs these, and each would add a second way into the merge.
- **The sync client still sends from `opsSince`.** It cuts what it sends into frames of 500 ops, and `encode` packs each frame. Sending from `runsSince` would save making those ops once, and would need a second rule for cutting frames.

Two things were found by measuring, and both are fixed here:

- **The text of a run is joined once, when the run closes.** The first build added each character to a string. The engine keeps such a string as a chain of small pieces until someone reads it, 32 bytes a character. The history of automerge-paper took 10.1 MB that way. Joined once it is flat text.
- **Unpacking a Backspace run made boxed numbers.** `opsOfRun` wrote a delete's target as `seq + k * step`, with a step of -1 for Backspace. For the first op that is `0 * -1`, which is -0, and the engine keeps -0 as a boxed number. A boxed number spreads: once one has been stored in the `seq` of an `{ agent, seq }` object, the engine boxes every number it stores in that field from then on, in every such object, 16 bytes each. It did not change any value, so no test saw it: a boxed 5 equals 5. It showed as a store that measured 1 MB larger for the same content, and as a slower merge. The line is in the code since part 1, and a page reaches it since the wire step (PR 43) whenever it receives a Backspace run. `packages/core/test/whole-numbers.test.ts` now runs a script in a Node of its own that asks the engine whether the numbers of ops are still small whole numbers, through runs, the wire and a history.

What it guarantees (tests below): a document gives back every op it applied, field by field and in the order applied. `opsSince(version)` is exactly the applied ops that `version` does not hold, as before. A run handed out never changes later, the open one included. After a snapshot load, `runsSince` refuses what `opsSince` refuses.

Cost (`docs/BENCHMARKS.md`, "Measured: the history as runs"):

- **Memory:** automerge-paper after all edits takes 5.92 MB of heap in `npm run bench:yardstick`, was 75.02. Yjs takes 3.69 to 4.00, so Dipper is at 1.5 to 1.6 times Yjs, and the target of B28 was at most 3. The plan estimated about 10 MB: the history as built is about 1 MB of it, where the plan counted 4.3.
- **Time:** taking in the ops of others is 3 to 7 percent slower on the fastest runs for one writer and 5 to 14 percent for two, since each op is now checked against the run rule. On the medians the difference is inside the machine's own spread. Typing locally shows no cost outside that spread.
- `allOps()` and `opsSince()` make their ops on every call. Nothing in the app calls them per edit: the sync client calls `opsSince` once per `welcome`, and `mergeFrom` is for tests.

Tests: `packages/core/test/history.test.ts` (150 seeds of three replicas, with the ops written down as `insert` and `delete` first returned them, so the record does not come from the history it is compared with), `run.test.ts` (the run limit, a run of deletes after a Backspace run), `whole-numbers.test.ts`. 30 faults were planted in the new code: 26 failed a test at once, 2 after two tests were added, and 2 change nothing a caller can see (a field that is only read for the other kind of run).

**Part 3 of 4, second step: the relay's copy of the edits** (`packages/server/src/store/held.ts`, `file.ts`, `memory.ts`, `relay.ts`, `snapshot.ts`, and `RunList.from`, `unpackRun`, `runsNotIn` in the core). No version changes, and no file on disk changes.

What it does:

- **A store holds its ops in memory as runs** (`HeldOps`), where it held one object per op. The runs are joined across batches: five key presses that came in five frames are one run in memory. On disk they are still five lines, until part 4.
- **A run in memory holds at most 4,096 ops** (`HELD_RUN_OPS`). A read that starts inside a run pays for that run. Without the bound, a paste of 320,000 characters was one run, and every snapshot read all of it again.
- **`runsFrom(seq)`** is new on the store, next to `readFrom(seq)`: the same ops, as runs. The relay uses it wherever it does not need one object per op:
  - **A client that comes back** gets what it lacks, picked run by run with `runsNotIn`, the function `Doc.runsSince` also uses. Only what is sent is unpacked. Before, the relay looked at every op of the log for every `hello`.
  - **A snapshot** is built from ops unpacked one run at a time, so the ops since the last snapshot are never all in memory at once.
  - **Opening a log** checks its ops one run at a time, the same way.
- **`unpackRun`** is the plain loop that all of these use. `opsOfRun` is now that loop behind a generator.

Not built from the plan: **the relay's check per run** (`judge`). A frame reaches the relay as ops since part 2, and the check costs little next to the write to disk. It stays one op at a time.

What it guarantees (tests below): `readFrom` and `runsFrom` give exactly the ops that were appended, under the same sequence numbers, through any mix of batches, cuts and reopenings, in both stores. A client that comes back gets exactly the ops it lacks. What the store hands out is made anew, so a caller cannot change what is held.

Cost (`docs/BENCHMARKS.md`, "Measured: the relay's copy as runs"):

- **Memory:** an open log of automerge-paper, 259,778 ops, holds 2.68 MB of heap where it held 90.19 MB.
- **Time:** a new relay opens a long document in about half the time (90 to 103 ms against 159 to 199 for a paste of 320,000 characters), since a client that holds every op no longer makes the relay look at every op. automerge-paper through the relay is about 1.4 times faster. A paste of 320,000 characters in frames of 500 is about 17 percent slower in the first table of `npm run bench:relay` (1,014 ms against 864, medians of three) and inside the spread in the second. Reading every op of the long log back costs about 90 ms where it cost 1, since the ops are made anew.
- `readFrom` makes its entries on every call. It is still there for the tests and for a `welcome` with a snapshot, which needs every op after the snapshot.

Tests: `packages/server/test/held.test.ts`, `store-contract.ts` (both stores give the same ops as runs from every sequence number, before and after a cut), `packages/core/test/history.test.ts` (`RunList.from` at every op number of 60 seeds), `run.test.ts` (`unpackRun` with a limit, a list with a bound per run). The relay's own tests cover the rest: they pass unchanged, with the three that watch what the relay reads now watching both calls. 39 faults were planted in the new code: 34 failed a test at once, 8 of them by a test that never finished, 1 after a test was added, and 4 change nothing a caller can see, of which 2 change only speed.

**Part 4 of 4: the cut packs the log** (`packages/server/src/store/lines.ts` `packedLines`, `file.ts`, `memory.ts`). No version changes: the lines are runs, which header 3 already allows.

What it does:

- **When a cut writes the log again, it writes the runs the store holds in memory.** The store joins ops into runs as they arrive, whatever batches they came in (part 3, second step). A word typed one key press per frame was one line per key press. After the next cut it is one line.
- **An append is unchanged.** It is still the batch as it came, one line per run, synced before the ack.
- **No line crosses the newest snapshot.** The store remembers the sequence number of the newest snapshot it saved or read since it was opened. The relay cuts below the older of its two snapshots, so the newer one is where the next cut falls. A line that ends there moves to the archive whole at that cut.
- **The archive still gets lines as bytes.** What a cut moves to the archive is what the log holds below the new base, and after the first cut those are lines an earlier cut packed.
- **No op object is made.** A held run is written as it is, and cut only where the base, the newest snapshot or the end of the log falls inside it. A line holds at most 4,096 ops, the bound of a held run.

Two things differ from what was written before:

- In part 2 a cut copied the lines that stay in the log as bytes, and `bytesFrom(seq)` was the same before and after a cut at `seq`. Both are gone for the log, by design: the lines that stay are written anew, packed, and take fewer bytes after the cut than before it. They still hold for what moves to the archive.
- The first stretch of a log, from its first op to the first cut, reaches the archive as it was appended, not packed. Packing it would mean writing archive lines from memory where they are copied from the file today. It is one stretch per document, so it is left.

Option not taken: unpack every held op and pack it again, with no bound on a run. It was built first. It gives the same bytes on disk to within 1 KB in the benchmark, and it made the long trace through a relay that cuts slower (medians 875 against 753 ms), because a cut then made one object per op.

What it guarantees (tests below): every op reads back equal under the same sequence number through any mix of batches, cuts and reopenings, as before. The archive followed by the log holds every op once, in order. After a cut the log is exactly the lines of the held runs, in both stores, so `bytesFrom` counts what the file holds. A store that is opened again holds the same runs as the one that wrote the file.

Cost (`docs/BENCHMARKS.md`, "Measured: the cut packs the log"):

- **Disk:** the automerge-paper trace sent one edit per frame ends at 6.2 bytes per op in log and archive together. It was 89.4, and 250.2 before runs. The floor the design estimated, runs joined over the whole history at once, is 4.7.
- **Time:** no difference that this machine can show, in three rounds run in turns with the step before.
- A log that is never cut is never packed. The relay cuts by default.

Tests: `packages/server/test/lines.test.ts` (one line per held run, any part of what is held, the mark, runs written as held, a short write refused), `file-store.test.ts` (key presses packed into one line, no line across the newest snapshot, the next cut moves that line whole, a store that was reopened, a log cut empty, 30 seeds of random batches, cuts and reopenings with the file compared line by line with lines worked out by hand), `store-contract.ts` (both stores count the same bytes after a cut, a paste longer than a held run, a snapshot the store has not read). 22 faults planted in the code as it is now, all caught. Three of them were missed by the first set of tests, and tests were added for them.

**B9's rule by bytes, measured again** (`docs/BENCHMARKS.md`, "Snapshot by bytes, measured again"). It is still off, as Cris decided. With smaller edits it no longer costs time: it takes 3 to 6 snapshots where today's rule takes 13 or 14. But today's rule now meets what the rule by bytes was for: the log after the last snapshot ends at 0.2 and 0.4 times the snapshot, where it was 36 and 13 times. And the rule by bytes bounds bytes, not ops, so with small ops it leaves many more ops to apply when a document is opened. Recommendation for Cris: leave it off.

## A snapshot in parts (B29)

**The problem.** A client that joins with nothing gets the snapshot in one `welcome` frame, and loads it in one go. For a document made by a script (`packages/core/bench/generated.ts`: one writer types and deletes bursts at random places) with 200,000 characters and 1,052,994 ops, that frame is 10.3 MB. The page parses it in 43 to 56 ms, checks it in 49 to 73 ms, loads it in 450 to 590 ms and reads the text in 67 to 79 ms, each as one step in which it can draw nothing. NFR24 asks for 1,000,000 characters.

Built in three steps, each its own PR:

1. The core loads a snapshot a part at a time. Nothing uses it yet.
2. Protocol 8: the relay sends a large snapshot in parts, the page collects them.
3. The measurement with 1,000,000 characters.

### Part 1 of 3: the core (`packages/core/src/doc.ts`, `snapshot.ts`, `store/`)

- **`Doc.beginLoad(head)` gives a load with `add(runs)` and `finish()`.** `head` is the snapshot without its runs. The runs come in any number of calls, in document order. `loadSnapshot` is the same code with one `add`.
- **Until `finish` the document takes no edit and no op, and makes no snapshot.** Those calls throw. Its listeners hear one `load` change, at `finish`, with the whole text. Why: a document that holds a part of the text and no version is not a replica yet, and nothing may build on it.
- **A part that is wrong ends the load and leaves the document empty and usable.** The check of a call runs before any of its runs goes in. What earlier calls put in is thrown away with the store.
- **The check works one batch of runs at a time** (`RunCheck`). It was one pass over all runs, with a sort at the end to find an item that is there twice. A sort of every run is one long step at the end of a load in parts. Now each agent has a set of the seqs seen (`SeqSet`: bits in blocks of 32,768 seqs, made when first touched), and a run is checked against it as it comes.
- **`Doc.startOverFrom(fresh)`**: the second half of `startOver`, for a document that already loaded the relay's snapshot and applied the relay's ops. `startOver(snapshot, ops)` makes that document and calls it.
- **A store hands out its visible text** (`ItemStore.text()`). The tree store joins one string per run that is not deleted. `Doc.text()` made one object per character before.
- **The tree store keeps the text of a run in one piece** (`inOnePiece` in `store/tree.ts`). V8 holds a text that grows by one character at a time as a chain of small objects until a character is read out of it. Reading the whole text item by item did that as a side effect, and the new `text()` does not. So a typed document that nobody had read held 7.10 MB for automerge-paper, where 6.04 MB was measured before, after a read. The store now reads one character of a run each time it has grown by 16. This changes memory only.

Why a fresh document and not the one the editor shows: the page will fill a new document part by part and let the shown one start over from it at the end (step 2). A half loaded text is then never on screen, and what was typed in the meantime is kept by the code that start over already has. The other way, loading the parts into the shown document, needs the editor locked for the whole load.

What it guarantees (tests below): a snapshot loaded in k parts gives the same document as loaded whole, for every k from 1 to its number of runs, and the two go on alike. A malformed snapshot is refused with the same errors as before, whichever part carries the fault. `startOverFrom` ends as `startOver` does.

Cost, on the 200,000 character document (three runs each, `Intel(R) Xeon(R) Processor @ 2.10GHz`, Node v22.24.0):

| Step | Before | Now |
| --- | --- | --- |
| Check the snapshot | 49 to 73 ms | 15 to 23 ms |
| `loadSnapshot`, which checks too | 450 to 593 ms | 317 to 419 ms |
| `text()` | 67 to 79 ms | 6 to 9 ms |

Memory of the automerge-paper document after all edits (`npm run bench:yardstick`): 5.99 MB, with or without a read of the text. On qa it is 6.04 MB after a read and 7.10 MB without one. Typing the whole trace takes 316 to 408 ms against 336 to 359 ms on qa (medians of three runs each, in turns): no difference that this machine can show.

Not changed by this step: how long a join takes on a page. Nothing calls the new code but `loadSnapshot` and `startOver`.

Tests: `packages/core/test/load-in-parts.test.ts` (12 seeds of fuzz made documents in every number of parts, one `load` change, the guards, waiting ops, the head as it was at the start, seven kinds of wrong part, `startOverFrom` against `startOver` on 10 seeds, the set of seqs against a plain set), `store-text.test.ts` (both stores, with emoji and tombstones). The fuzzer reads `text()` through the checked store, which compares the tree store with the plain one. 42 faults planted: 39 caught at once, 2 after tests were added, 1 changes nothing that can be seen.

### Part 2 of 3: the wire, the relay and the page (`protocol.ts`, `server/src/relay.ts`, `client/src/sync.ts`)

Protocol version 8. A version 7 peer is refused with `version-mismatch`, as at every change: restart the relay and reload the open tabs. No file in the data directory changes.

**The messages.**

- A `welcome` may carry `parts: n`. Its `snapshot` then has everything but the runs (`runs` is an empty list): format, algorithm, version, heads, `maxLamport`. Its `ops` are the ops after the snapshot, as before.
- Then `n` messages `{t: 'welcome-part', index, runs}`, with `index` from 0, in order. Each carries whole runs.
- `decode` checks only that `parts` is a whole number of 1 or more with a snapshot that has no runs, that `index` is a whole number of 0 or more, and that `runs` is a list that is not empty. The runs themselves are checked by the load (`RunCheck`, part 1), against the head. Why: a part cannot be checked alone. Whether a run is ahead of the version or there twice depends on the head and on the parts before it.

**Why the head rides in the welcome, and the ops too.** The brief had the welcome "without the snapshot". The page needs the head before the first part: `Doc.beginLoad(head)`. And the ops after a snapshot are few: fewer than 1,000 with the defaults, because the relay takes a new snapshot at the `hello` when more are loose (unless saving it fails). So they get no parts of their own. They are applied after the last part.

**How the relay cuts the parts** (`welcomeParts` in `protocol.ts`). It walks the runs in order and closes a part when its weight reaches `WELCOME_PART_BYTES`, 256 KiB. The weight of a run is a rough count of its JSON: 100, plus its text, plus 3 for each number in `deleted`, plus about 30 for each origin. Why rough: the exact size needs `JSON.stringify` of every run twice. The parts of the 200,000 character document come out at 239 KB at most, under the 256 KiB asked for. A run is never cut, so a part can be larger than the limit by one run. A snapshot that fits in one part is sent whole in the `welcome`, as before: small documents see no change. `welcomePartBytes` on the relay and the server sets the limit, and `Infinity` switches parts off.

**How the relay sends them** (`onHello`, `sendPart`). The welcome and the first part go out in the step that handles the `hello`. Each next part goes out in a later step of its own (`setImmediate`, or the `defer` option in tests), so other clients are served between two parts. Until the last part is out, every other frame for that session waits in a list (`Session.joining.held`) and goes out after the last part, in the order it came. That covers ops and acks of the room, presence and titles. Two frames do not wait: a `pong`, which carries nothing that has an order, and an `error`, after which what was held is dropped.

Why hold the frames at the relay, when the page holds ops too: the page has to hold ops in any case (below), but the relay holding them means a client gets `welcome`, the parts, then the rest, on every path. One order is easier to test than two.

**How the page collects them** (`SyncClient`, `joining`).

- A `welcome` with `parts` makes a new, empty document of the same kind (`Doc.blank()`) and begins a load into it. The document on screen is not touched. The status stays `syncing`, and `onLoading(done, of)` is called from 0 to `n`. The status line shows "Syncing, loading 3 of 12" (`loadingText`).
- Each `welcome-part` must be the next one. Its runs go into the load.
- After the last part: finish the load, apply the ops of the welcome, apply the ops that came meanwhile, and let the document on screen take it over (`Doc.startOverFrom`, part 1). What was typed during the parts is kept, and is sent to the relay once live. Then the usual end of a handshake.
- An `ops` frame that comes during the parts is kept and applied after them. The relay holds such frames back, so this is the second guard, not the first. The relay is noted to hold those ops, so they are not sent back to it. A test found that fault: without the note the page counted them as its own unsent edits.
- A part out of order, a part that the load refuses, a second welcome, or a part with no welcome: close the socket and ask again from `hello`. A socket that closes between parts does the same. Nothing of a load that did not finish reaches the document on screen, so the next `hello` says exactly what that document holds.

Each part is one WebSocket message, and the browser runs each message as a task of its own. So the page can draw and take key presses between two parts. That is the "turn" the brief asks for. There is no timer in the page for it.

**A join in parts always ends in `startOverFrom`,** also when the relay did not say `startOver`. A whole snapshot without `startOver` is loaded only into an empty document, and a client that typed since its `hello` asks again. In parts that would throw away a long load for one key press, so the page keeps what was typed and goes on. `onStartOver` is called either way, because the editor gets its whole text anew.

What it guarantees (tests below):

- The page ends with the same document as from one frame, with every op once.
- A half loaded document is never on screen, never live and takes no op from the relay.
- An op that another client sends during the parts reaches the joining client after the last part, once.
- A join that is cut short at any point starts again and ends well.

What it does not do:

- It does not cut a run. A document that is one paste of 1,000,000 characters is one run, so it still comes as one message and loads in one step.
- It does not cut the ops after the snapshot into parts. With the defaults that is fewer than 1,000 ops, applied in one step.
- The relay makes the JSON of each part anew for every join. It keeps no copy of the text of the parts.
- The relay does not wait for the client to read. Parts go out one per step, however fast the socket takes them. A slow client makes the relay's send buffer grow by the size of the snapshot, as one frame did before. A limit on unread data is B14.
- It does not make opening a document at the relay faster. The first client to join a closed document waits while the relay reads the log (365 to 475 ms for the 200,000 character document here). Only the `hello` of that client pays it.

Cost, measured on the 200,000 character document with a real relay and a real sync client in one process (`docs/BENCHMARKS.md`, "Measured: a snapshot in parts, step 2"): 44 parts of at most 239 KB. The longest step in the page is 29 to 44 ms, where one frame took 655 to 733 ms. The bytes sent are the same but for 2 KB of frame headers. On the relay, a join to an open document is one step of 5 to 6 ms and 43 steps of about 1 ms, where it was one step of 66 to 71 ms.

Tests: `packages/core/test/welcome-parts.test.ts` and `protocol.test.ts` (the cut, the two messages), `packages/server/test/welcome-parts.test.ts` (the relay: the count, the order, held frames, `pong`, a client that leaves, an error, start over, a small snapshot), `packages/client/test/sync.test.ts`, "a large document that arrives in parts" (the page: nothing on screen before the end, a socket closed after part 2 of 5, typing during the parts, ops during the parts, five kinds of wrong frame, start over), `packages/server/test/integration.test.ts` (a real socket), and two runs of 300 seeds in `sync-fuzz.test.ts` where every snapshot of two runs or more comes one run a part, with edits, drops, offline spells and restarts between two parts: 1,442 loads begun and 591 finished in the first.

### Part 3 of 3: the measurement (`packages/server/bench/join.ts`)

`npm run bench:join` opens a made up document through a real relay and a real sync client in one program, and times every step on both sides (`docs/BENCHMARKS.md`, "Measured: a snapshot in parts, step 3"). Choices in the script, each with its reason:

- **The client is bound to a CodeMirror editor state.** The last step of a join hands the whole text to the editor, and for a large document that is the longest step. Without the editor the number would be too kind.
- **The document is left on disk as one that was closed twice.** A relay that opens a document reads the snapshot and the log after the base. A log that was never cut would make the `hello` to a closed document look worse than it is for a document in use.
- **"Before" is the same code with parts switched off** (`welcomePartBytes: Infinity`). That is how every version before protocol 8 sent a snapshot, and it runs on the same machine in the same minute.
- **Relay and client share one process, so the garbage collector is run between the relay opening the document and the client's first step.** Otherwise a pause for the relay's garbage is counted as a pause of the page.

What the numbers say for 1,000,000 characters, on this machine: the longest step of the page goes from about 3 s to 42 to 58 ms. The work itself does not get shorter: 2.6 to 3.4 s in the client. So the page stays usable while a large document opens, and NFR24 ("usable in under 2 s") is not met yet. The brief's 50 ms for a single step is met on most joins and missed on some.

What is left, in the order the numbers give:

1. **The store takes a loaded snapshot one item at a time.** About 3 s of the client's work for 1,000,000 characters. A snapshot already groups items into runs, and the tree store keeps runs. Handing it whole runs is the next step. Built right after: "A load by runs" below.
2. **The snapshot form is 51.9 bytes per character.** Short names and no text for deleted characters would cut the transfer and the 0.4 to 0.5 s of `JSON.parse`. It changes a stored format (the snapshot file, the base, the offline copy in the browser), so it needs its own brief.
3. **The relay reads the whole snapshot and base to open a document:** 1.1 to 1.5 s for this one. Only the first client after the document was closed pays it.
4. **The last step of a join gives the editor the whole text at once:** 42 to 47 ms here. It cannot be cut while the editor takes its text in one transaction.

### A load by runs (`store/types.ts`, `store/tree.ts`, `snapshot.ts`, `doc.ts`)

Not in the brief. The measurement above showed where the time of a load goes, and this takes most of it away.

**The problem.** A load put every item of a snapshot into the store by itself: `insertAt` walks down the tree for each one, makes an item object, tries to join it to the run before, and `markDeleted` then looks a deleted one up again and cuts it out. For 1,000,000 characters that is about 3,100,000 items and about 3 s.

**The store takes a stretch whole** (`ItemStore.append`). A stretch is what one agent typed in one go and what stands together in the document, all deleted or all visible: an agent, the first seq and Lamport time, the two origins, a text of one code point per item, a length. `append` puts its items at the end, and must end exactly as `insertAt(size, item)` for each of them would.

- **The linear store** does it item by item. It is the oracle, so it stays simple.
- **The tree store** cuts the stretch into runs of at most `maxRunLength` items (64) and pushes them onto the last leaf. No walk down the tree: the store keeps a pointer to the last leaf. No item object is made: a run of the store is the same thing as a part of a stretch. The counts go up the tree once per run, and a full leaf is split as always.
- **A snapshot run is cut where its deleted flag changes** (`stretchesOf` in `snapshot.ts`). A run with nothing deleted is one stretch, and its text is used as it is.

**Both stores refuse the same things, before they change anything.** A text that does not hold exactly `len` whole code points (`assertStretch`), and a stretch with an ID that is already there. For the second the tree asks its index whether any run of that agent holds a seq of the range (`RunIndex.holdsAny`): the run that holds the first seq, or a run that starts inside the range. Why a check at all, when the snapshot check already refuses an item that is there twice: `insertAt` refuses a duplicate, and a store that takes more on trust through one door than through the other is a trap for the next caller.

**A stretch is not joined to the run before it.** The runs of a snapshot are already as long as the rule allows (`continuesStretch`), and two parts of one run differ in their deleted flag. So there is nothing to join, and no time is spent looking.

**The text of a load is put together only when someone listens.** `finish` built the whole text for its `load` change in every case. A page loads a large document into one that nobody listens to (part 2), and the take over builds the text once more. Now `finish` asks the store for the text only if the document has a listener.

What it guarantees (tests below): for both stores, `append` ends with the same items, counts and lookups as `insertAt` at the end for each item, also with emoji, with deleted stretches, and mixed with edits before and after. A document loaded from a snapshot is the same document as before this change.

Cost (`docs/BENCHMARKS.md`, "Measured: a load by runs"), same machine:

| | Before | Now |
| --- | --- | --- |
| `loadSnapshot`, 1,000,000 characters | 2,655 to 3,017 ms | 483 to 518 ms |
| `loadSnapshot`, 200,000 characters | 424 to 547 ms | 86 to 193 ms |
| automerge-paper, load from the saved form (`npm run bench:yardstick`) | 99 to 108 ms | 24 to 29 ms |
| automerge-paper, heap after load | 5.06 to 5.07 MB | 4.69 to 4.71 MB |
| A join to 1,000,000 characters in parts, all steps of the client | 2,622 to 3,429 ms | 896 to 1,051 ms |
| The same, client and relay together, document open at the relay | 2,806 to 3,688 ms | 1,099 to 1,301 ms |
| The same, document closed at the relay | 4,128 to 4,932 ms | 2,231 to 2,496 ms |

With the document open at the relay, a join to 1,000,000 characters is now under the 2 s of NFR24 on this machine. With the document closed it is not, because the relay needs 1.2 to 1.4 s to open it.

What it does not do:

- It does not speed up ops. A replica that is sent a long log of ops still applies them one by one.
- It does not fill the leaves. After a load a leaf is about half full, as after typing at the end: a leaf is split in the middle when it is full.
- It does not make the relay open a document faster.

Tests: `packages/core/test/store-append.test.ts` (both stores against item by item, duplicates at nine places, nine kinds of wrong text, the tree's own rules at four sizes, 20 seeds of appends mixed with typing and deletes against the linear store, one stretch of 200,000 items with emoji), `snapshot.test.ts`, "a run as stretches" (every run of 100 random histories gives the items `decodeRuns` gives), `load-in-parts.test.ts` (a listener added during the load, no text built when nobody listens, a store that refuses a run). The tests of part 1 and of snapshots, which compare a loaded document with one that replayed every op, all run on the new path.

## One port (B13)

Brief B13, the first of phase 3. Until now Dipper was two servers: Vite for the pages and the relay for the socket, on two ports. That is right for `npm run dev` and wrong for a deployed Dipper, which should be one address a friend can open.

**One HTTP server takes everything** (`packages/server/src/server.ts`). The relay makes a `node:http` server and hands the WebSocket handshake to `ws` itself (`noServer`). Three kinds of request arrive on the one port:

| Request | Answer |
| --- | --- |
| A socket on `/ws` | The relay, as before |
| `GET /healthz` | 200 `{"ok":true}` when the data folder can be written, 503 `{"ok":false}` when not |
| `GET` or `HEAD` of anything else | A file of the built page, when `STATIC_DIR` is set. 404 when it is not |

Why one server and not a second port for the page: one address means one certificate, no cross-origin rule, and nothing for the page to be told. No new dependency: `node:http` and the `ws` package that was already there.

**The built page finds the relay by itself** (`packages/client/src/config.ts`). The built page takes its own host and port and adds `/ws`, with `wss` when the page is `https`. The dev pages keep the relay on a port next to them, because Vite serves them and not the relay. Which of the two a page is, Vite tells it (`import.meta.env.DEV`). `?relay=` still wins in both. A built page opened as a file has no host, so it falls back to `ws://localhost:8787`.

One thing this changes: a built page put on some other static host used to guess `ws://<host>:8787`. It now guesses `<host>/ws`, so on such a host the address has to name the relay with `?relay=`.

**`npm run dev` and the tests are unchanged.** With no `STATIC_DIR` the relay serves no page and still takes a socket on the bare address (`ws://localhost:8787`), which is how the dev pages, the browser tests and the benchmarks name it. With `STATIC_DIR` the bare address is the page, and a socket is taken on `/ws` only. A socket on any other path is refused with 404 before the handshake.

**Files, and the way out of the folder** (`packages/server/src/static.ts`). Serving files by hand has one classic fault: a path like `/../package.json` that climbs out of the folder. Three rules close it.

1. The path is taken from the request as it was sent. A URL parser would tidy `/../x` into `/x`, and then the test would pass while a client that sends the path untidied gets through.
2. The path is decoded once and resolved, and must then start with the folder plus a separator. The separator matters: `/srv/dist-old` starts with `/srv/dist` and is not inside it.
3. The same check runs again on the real location of the file, after links are followed. A link inside the folder may point out of it.

Everything that fails gets the same 404, so an answer never tells what exists outside. `GET` and `HEAD` only, 405 for the rest.

**Caching.** Vite names every file under `assets/` by a hash of its content, so such a name never means other content: one year, `immutable`. `index.html` keeps its name across builds, so it gets `no-cache`, which means "ask first", and a new build is seen on the next load. Every answer carries `x-content-type-options: nosniff`, and a kind of file the table does not know goes out as plain bytes, which a browser downloads and never runs.

**The health check writes a file.** `/healthz` writes a small file into the data folder and removes it. Listening is not enough: a relay that cannot save would take edits and lose them, so a monitor must see that as down. The file's name starts with a dot, which no document's files do. The answer is never cached.

**Shutdown.** `close()` stops listening, sends every socket 1001, and ends the sessions when the last connection is gone, as before. Browsers keep an HTTP connection open between requests: those are closed at once when idle, and cut after the grace time (1 s) when not.

**What it listens on.** Still `127.0.0.1` unless `HOST` says otherwise. The relay has no accounts and no links with a key yet (B6), so it must not be on a public address before that. A test connects to every other address of the machine and must be refused.

**Tests.** `packages/server/test/static.test.ts` (21 tests): the files and their types, the cache rules, ten paths out of the folder, links, HEAD, 405, the health check with the data folder writable, gone and read only, sockets on `/ws`, on the bare address and on other paths, and a close with both HTTP and sockets in use. `packages/client/test/config.test.ts` (3 new tests). `e2e/one-port.e2e.ts`: the page is built, a relay serves it, and two browser tabs edit one document through `/ws` on the same address. Written before the code, except the browser test and the tests added after planted faults showed gaps.

**Not built:** compression (the page's script is 279 kB as sent, 91 kB if it were gzipped), HTTP/2, a "not modified" answer for `index.html` (1.9 kB each load), a start script that builds and serves in one command (B16), limits on sockets and requests (B14).

## Links that carry a key (B6)

Brief B6. Until now the relay opened every document for anyone who could reach it. That is right on one machine and wrong on the internet. The options and the choice are in `docs/SYSTEM-DESIGN.md`, 6.5: no accounts and no database, a link says what it allows and the relay checks a signature.

Built in three parts. Part 1 is the check itself. Nothing switches it on yet, so apart from the protocol version nothing changes for `npm run dev`.

### Part 1 of 3: the token, the roles and the relay's check (`server/src/auth.ts`, `server/src/relay.ts`, `core/src/protocol.ts`)

**A token says which document, which role and until when.**

```
token     = payload "." signature
payload   = base64url(JSON {doc, role, exp})        exp: seconds since 1970
signature = base64url(HMAC-SHA256(key, payload))
```

About 130 characters. The key is a secret only the person who runs the relay holds. Anyone can read the payload, nobody without the key can make a signature that fits, and the relay keeps no list of tokens. `node:crypto` does the work: no new dependency.

**The signature is over the payload as it was sent.** The relay never has to rebuild the JSON in one exact form before it checks, which is where such schemes usually go wrong. And the payload is read only after the signature passed, so nothing a stranger wrote is ever parsed.

**One written form only.** Node reads base64 loosely: it skips letters it does not know, and the last letter of a signature has two bits that mean nothing, so several texts stand for the same bytes. The check takes only the text `makeToken` would write. A token is then one string, and two different strings are never the same token.

**Compared in constant time** (`timingSafeEqual`), so the time an answer takes tells nothing about the right signature.

**Three roles.**

| Role | May |
| --- | --- |
| `read` | See the text, the title and the carets, and show its own caret |
| `write` | Also edit and rename |
| `owner` | Also delete the document |

Delete is its own role because it turns everyone away, and a link for writing gets passed around. `mayEdit` and `mayDelete` in the core say what a role may do, in one place for the relay and the page.

**The relay checks first, before it touches the document.** A hello is judged before the document is looked up or read from disk. A stranger then learns nothing about a document, not even that it exists or was deleted, and costs the relay no disk work. A test counts the opens of the store: zero.

**Three answers, all with the new error code `forbidden`.** No token: "this document opens only with a link that carries a key". A token that ran out: "this link ran out. Ask for a new one". Anything else: "not valid", with no word on what was wrong with it. Saying that a link ran out gives nothing away, because its signature was right, and it tells a friend what to do.

**What a role may not do ends the connection.** A reader that sends ops, or a writer that sends a delete, gets `forbidden` and is closed, and nothing is logged. The page of a reader never sends ops, so such a frame is not a slip to forgive.

**The welcome says the role** (`role`), so the page can offer only what will be taken. That is for the person's sake. The relay refuses the rest whatever a page does.

**The relay holds no key and no clock.** It is handed a function (`access`) that judges a hello. `accessWith(key, now)` makes one from a key and a clock. Tests hand in their own. With no function the relay behaves as before: everyone may do everything, and a welcome names no role.

**The key must be at least 32 characters.** A key is guessed offline against any one link, so its length is the whole defence. An error about the key never shows the key.

**Protocol 9.** A hello may carry `token`, a welcome may say `role`, and `forbidden` exists. The token goes in the hello and not in the address of the socket, so it is not written into the logs of a proxy. The protocol checks only its length (at most 1,024 characters): what a token means is the relay's business.

**What this does not do.**

- One link cannot be taken back. Every link made with a key is good until it runs out or the key is changed, and a new key ends all links at once.
- A link is all it takes: whoever has it has its role. There are no people here, only links.
- A connection that is open when its link runs out stays open until it drops. The next hello is refused.
- A reader gets the whole document as every client does, with the text that was deleted from it.

**Tests.** `packages/server/test/auth.test.ts` (15 tests): a good token for each role, another document, running out to the millisecond, a changed payload, a changed, cut or lengthened signature, another key, the second written form, a token that is too long though all of it is signed, fifteen payloads that are signed and wrong, the key's length. `packages/server/test/access.test.ts` (10 tests): the three refusals and no open of the store, a deleted document, what each role may and may not do, a relay with no check. `packages/core/test/protocol.test.ts` (4 new tests). Written before the code, except the tests added after planted faults showed gaps.

### Part 2 of 3: the key, the pages that may connect, and the command that makes a link (`server/src/server.ts`, `main.ts`, `link.ts`, `scripts/make-link.mjs`)

Part 2 switches the check on, for a relay that is given a key. The page does not send a token yet (part 3), so a relay with a key can be reached by programs and by tests, and not yet from the editor.

**Three settings, all from the environment.**

| Setting | What it does |
| --- | --- |
| `DIPPER_KEY` | The key links are signed with. Set: a document opens only for a hello with a good token. Not set: as before, every document opens for everyone |
| `DIPPER_ORIGINS` | Sites whose pages may open a socket, separated by commas. Not set: no page is refused for where it comes from |
| `DIPPER_BASE` | Only for the command that prints links: the address the page is served at |

**No key, no address others can reach.** A relay without a key starts only on `localhost`, `127.x.x.x` or `::1`. On any other address it stops with a line that says why. The rule is inside `startServer` and not in `main.ts`, so no way of starting a relay can skip it. Until now this was only a sentence in the docs: `HOST=0.0.0.0 npm run dev:server` would have put every document on the network for anyone to open and delete.

**A key that is too short stops the start** (under 32 characters), before anything listens. The key is never printed. The start line says only "key set" or "no key".

**The pages that may connect.** A browser says in every WebSocket handshake which site the page is from (`Origin`), and a page cannot change that. With `DIPPER_ORIGINS` set, a socket from a page of any other site is refused with 403 before the handshake. A socket that names no site is taken: it comes from a program, and a program can name any site it likes, so refusing it would stop nobody. This check is not what keeps strangers out, the token is. What it stops is a page on some other site using a visitor's browser to talk to the relay. The comparison is exact text: the list is turned into the form a browser sends once, at the start, and an entry that is not a site stops the start, because a typo there must not pass for "no list".

**Worth knowing, and not new:** with no key and no list, a page of any site that is open in a browser on the same machine can open a socket to a relay on `localhost`. That has been so since M3. Setting `DIPPER_ORIGINS` closes it. Whether dev should get a default list is a question for B16.

**The command.**

```bash
DIPPER_KEY=... npm run link -- <id> --role read --days 7 --base https://dipper.example.com
DIPPER_KEY=... npm run link -- --new --role owner
```

It prints `https://<host>/?doc=<id>#t=<token>`. The token is in the fragment: a browser never sends the fragment to a server, so the token reaches the relay only inside the hello. It does stay in the history of the browser that opens the link. Defaults: `write`, 30 days, `DIPPER_BASE` or `http://localhost:8787`. `--new` makes an ID of the form the page makes, for a document that comes into being when the link is first opened.

The key is read from the environment and from nowhere else. `--key` is refused with a line that says why: an argument shows in the list of running programs and stays in the history of the shell. The link goes to standard output alone, and the line that describes it to standard error, so the link can be piped.

**With a key, only the holder of the key makes documents.** The page's "New document" makes an ID, and nothing signs a token for it. That is the plan for step 1 (`docs/DEPLOYMENT.md`, 6.1: "Cris makes links with one command"). Part 3 makes the page say so.

**Tests.** `packages/server/test/server-access.test.ts` (13 tests, real sockets): a relay with a key refuses a hello with no token, a wrong one and one for another document, and welcomes a good one with its role. The end of a token is judged by the clock the server was given. A short key stops the start and is not in the error. No key: no start on `0.0.0.0`, `::`, a LAN address or a name. The list of pages: on it, not on it (six near misses), no `Origin`, no list, and the list together with a token. `packages/server/test/link.test.ts` (7 tests): the link's form, its token checked with `checkToken`, the arguments. The command itself was run by hand.

### Part 3 of 3: the page (`client/src/config.ts`, `sync.ts`, `rights.ts`, `binding.ts`, `history.ts`, `delete-doc.ts`, `status.ts`, `main.ts`)

The page reads the key from its link, sends it, and offers only what the relay said the link may do. The relay is what enforces a role (part 1). The page's part is not to offer what would be refused: the relay answers a refused edit by ending the connection.

**The key is read from the fragment only** (`tokenOf`, `#t=`), never from the query. A key that is empty or longer than `MAX_TOKEN_LENGTH` is reported on the page, in words that do not repeat it: the relay would call such a hello malformed, which tells the reader nothing.

**The sync client** sends the token in every hello, also after a drop. It keeps the role of the last welcome (`SyncClient.role`) and tells the page (`onRole`). As a reader it sends no ops, no rename and no delete. As a writer it sends no delete. What a reader's document holds that the relay lacks stays there and is counted as pending.

**What the page offers** is one small function, `pageRights` in `rights.ts`:

| The page knows | Text and title | Delete button |
| --- | --- | --- |
| No key in the link, no answer yet | open | shown, as before |
| A key in the link, no answer yet | closed | hidden |
| Answer with no role (the relay has no key) | open | shown |
| Answer `read` | closed | hidden |
| Answer `write` | open | hidden |
| Answer `owner` | open | shown |

**Why a page with a key waits for the answer before it takes edits.** Until the relay answers, the page cannot know whether its link may write. The options:

| Option | For | Against |
| --- | --- | --- |
| Take edits at once, as a page without a key does | A writer can type with no connection right after a reload | What a reader types before the answer stays in that browser for good. It is restored on every visit and shown as part of a document nobody else has |
| Take none until the first answer (chosen) | A reader's page never shows text of its own | A writer who loads the page with no connection cannot type until the relay is reached |
| Remember the role of the last visit in the browser | Both of the above | One more stored fact that can be wrong: a link can be swapped for one with another role |

After the first answer the role is kept across a dropped connection, so a writer who goes offline while the page is open edits as before. A page without a key is as it always was.

**A read only editor has two locks.** `EditorState.readOnly` makes CodeMirror ignore typing, paste and cut and put the drawn text back. A transaction filter (`noLocalEdits` in `binding.ts`) drops any other local change of the text. Changes from the document are not held back by either: the first is only a flag that commands read, and the binding sends its changes past all filters. So a reader goes on seeing what the others write, and the text can still be selected and copied. Both sit in one `Compartment`, so they are switched while the editor runs (`setReadOnly`). The textarea editor sets its `readOnly` attribute.

**Undo and redo are locked too** (`History.lock`). An undo does not pass through the editor: it changes the document by ID and the editor then shows the result. A read only editor alone would not stop it. The list of steps is kept, so they are there again if the lock is taken off.

**A reader is told so**, in a line above the editor for as long as the page is live: "Your link can read this document. It cannot change it." If edits made in that browser earlier were not sent (an earlier visit with a better link), the line gives their count and says they stay in this browser. The line about sending restored edits is not shown to a reader, because it would not be true.

**A refusal is said in plain words** (`refusalText`): the document opens only from a link, the link ran out, or the key is not valid for this document. The three are told apart by words of the relay's answer. An answer in other words is shown as the relay wrote it.

**A link with another key for the same document** changes only the part after `#`, and a browser does not load a page again for that. The page listens for `hashchange` and loads again when the key differs, because the key is read once at load.

**The start page** keeps each row's link as it was opened, with its key: a row must open its document again, and the link is in the browser's history anyway. "Delete for everyone" on a row sends that row's key (`deleteOnRelay`, `token`). If the welcome names a role that may not delete, no delete is sent and the row says why.

**"New document" on a relay with a key** opens a document that no link was made for, and the page then says it opens only from a link. That is step 1 of the plan: the holder of the key makes documents, with `npm run link -- --new`.

**Limits, said plainly.** A reader's page receives the whole document, deleted text included (part 1). A role is read at the handshake: a connection that is open when its link runs out stays open until it drops. The page cannot tell a relay with a key from one without before it connects, so "New document" is offered on both.

**Tests.** `packages/client/test/sync-access.test.ts` (9 tests): the token in the hello and after a drop, the role of every welcome, what a reader, a writer and an owner send, and that `forbidden` ends in `refused` with no retry. `rights.test.ts` (4): the table above. `binding.test.ts` (4 new): a read only editor drops local changes, shows remote ones, moves the selection, and takes edits again. `history.test.ts` (1 new): the lock. `config.test.ts` (2 new), `status.test.ts` (2 new), `delete-doc.test.ts` (3 new). In a browser, on GitHub only: `e2e/one-port.e2e.ts` starts a relay with a key made for the run and opens the built page with an owner's, a writer's and a reader's link, with no key, and with the key of another document.

## Limits (B14)

On the internet, one person or one broken page must not use the relay up (NFR21). The arithmetic is in `packages/server/src/limits.ts`, with the time handed in, so it is tested without sockets and without waiting. `server.ts` applies it. The relay itself (`relay.ts`) still knows no clock and no socket.

| Setting | Default | What it limits |
| --- | --- | --- |
| `DIPPER_MAX_SOCKETS` | 200 | Sockets open at once on the whole relay. One more is refused with 503 |
| `DIPPER_MAX_SOCKETS_PER_ADDRESS` | 20 | Sockets open at once from one client address. One more is refused with 429 |
| `DIPPER_MESSAGES_PER_SECOND` | 50 | Messages one socket may send per second, over time |
| `DIPPER_MESSAGE_BURST` | 200 | Messages one socket may send at once before the rate counts |
| `DIPPER_MAX_WAITING_MB` | 128 | What may wait in the relay for one client to read it. Over it the socket is cut off |
| `DIPPER_TRUST_PROXY` | not set | The header a proxy in front of the relay writes the client's address into |

0 switches a limit off. A value that is not a whole number from 0 up stops the start and names the setting: a typo must not pass for "no limit". `startServer` without `limits` applies none, which is what tests and benchmarks run with. `main.ts` always applies them, so `npm run dev` and a deployed relay have them.

**A socket over its pace is slowed down, not closed.** This is the one place where the code departs from the brief, which said to close the socket with code 1008. The brief also said to measure what the page sends before picking numbers. Measured with the real sync client:

| What the page does | Messages it sends at once |
| --- | --- |
| A paste of 10,000 characters | 20 |
| A paste of 130,000 characters (a browser test does this) | 260 |
| A paste of 1,000,000 characters | 2,000 |
| Back online after 20,000 characters typed offline | 40 |

The page sends 500 ops per message. So one large paste is over a burst of 200, and a real person holding a key down sends about 60 messages a second (an edit and a caret for each repeat). The options:

| Option | For | Against |
| --- | --- | --- |
| Close the socket over the rate (the brief) | Simple. Says "too many" in so many words | The page connects again and sends the same paste again, is closed again, and so on: the paste never arrives. A held key would end the connection after 20 seconds |
| Close, with a burst large enough for the largest paste (2,500) | Simple | A burst of 2,500 messages of up to 1 MiB each is no limit |
| Stop reading from the socket until its debt is earned back (chosen) | A real burst arrives whole, only later. A flood gets the rate and no more. The relay queues nothing: while it does not read, TCP makes the sender wait | A large paste takes longer to reach the others. A socket that floods is not told why it is slow |

How it works: each socket has a bucket (`Pace`) that holds up to the burst and earns the rate each second. A message costs one. Messages that were already read when the bucket ran dry are still handled, and the bucket goes below zero. The relay then stops reading from that socket (`ws.pause()`) for as long as the debt takes to earn back, looks at the debt again, and reads on once nothing is owed. Other sockets are not touched.

What it costs a real page, measured here with the real relay process (`main.ts`) and the real sync client, from the paste until the relay had confirmed all of it:

| Paste | No pace | 50 a second, burst 200 |
| --- | --- | --- |
| 130,000 characters | 1.1 s | 1.0 s |
| 320,000 characters | 2.1 s | 8.3 s |
| 1,000,000 characters | 6.8 s | 38.4 s |

Up to 100,000 characters at once nothing changes, because that is the burst. Above that the paste arrives at 25,000 characters a second. The connection stayed live in every run. What the pace buys: without it, the relay did nothing but that one paste for 6.8 seconds, and everyone in every other document waited. With it, one socket takes about a quarter of the relay's time. `DIPPER_MESSAGES_PER_SECOND` and `DIPPER_MESSAGE_BURST` move the numbers without a code change.

**Sockets are counted when they exist, and until they close.** The check comes last at the upgrade, after the path and the site of the page, so a request that is refused for another reason learns nothing about how full the relay is. A socket is counted inside the handshake's callback, so a handshake that fails on the way counts nothing, and its place is given back on `close`. An address with no socket left is forgotten.

**The client address** is the address of the connection. With `DIPPER_TRUST_PROXY` set to a header name, it is the last address in that header: the one the proxy itself saw. What stands before it was sent by the client. Without the setting the header is ignored, because anyone can send such a header to a relay that is not behind that proxy. An IPv4 address counts the same whether it comes plain or wrapped as IPv6. Behind a tunnel that runs on the same machine every socket comes from that machine: set `DIPPER_MAX_SOCKETS_PER_ADDRESS=0` there, and the total still applies.

**A client that stops reading is cut off** once more than `DIPPER_MAX_WAITING_MB` waits for it (`sendWithin`). This closes the finding of the load test (docs/BENCHMARKS.md, "A client that stops reading"): the relay kept one byte for every byte such a client had not read, with no limit. It is cut without a goodbye, because a client that reads nothing would not read that either. If it is alive after all, it connects again and asks for what it lacks, as after any drop. 128 MB by default, because a healthy client that opens a document of 1,000,000 characters has about 52 MB sent to it in one go. Checked by hand with the real relay and a socket that sent 1,500,000 pings and read nothing: with no limit the relay held it all (459 MB in the process) and the socket stayed open. With a limit of 8 MB the socket was cut off after 3,276 answers.

**A page that is refused** (503 or 429) tries again by itself, slowly, and says "Connecting" meanwhile. It does not say why. That is left as it is.

**Limits, said plainly.** These are limits per socket and per address. Twenty sockets of one address can still send 1,000 messages a second together. A message can be up to 1 MiB, so the pace bounds the count, not the bytes. There is no limit on the size or the number of documents.

**Tests.** `packages/server/test/limits.test.ts` (29 tests, no sockets): the bucket (a burst, 300 in a second, 40 a second for a minute, the rate for an hour, a clock that goes back), the counts, the address with and without a trusted header, the settings, and the cut of a socket that stopped reading. `packages/server/test/server-limits.test.ts` (11 tests, real sockets): the third socket of an address gets 429 and the first two still work, a closed socket gives its place back, a socket refused for its path is not counted, 503 when full, the header is ignored unless trusted, a burst over the limit is answered in full and the next message waits, a second socket is not slowed, and the relay still closes at once while a socket is held back.

## Sockets that went silent (B15)

A phone that falls asleep or loses its signal leaves its socket open on the relay, and its caret on everyone's screen. Nothing would ever close it: no data flows, so no error shows. B2 gave the page a watch for a relay that went silent. This is the other direction.

**How.** Every 30 seconds (`PING_INTERVAL_MS`, or the server option `pingIntervalMs`) the relay goes round its sockets. One that showed no sign of life since the last round is cut off. Every other one is sent a WebSocket ping. A browser answers that ping by itself, so the page has no code for it and did not change. The cut fires the socket's `close` event, which already ends the session and tells the others that the caret is gone. A socket is always asked once before it is judged, so a vanished client is gone after one to two rounds: 30 to 60 seconds.

**A sign of life is anything that arrives, not only the answer to a ping.** The answer comes in line behind everything the client sent before it. With the pace of B14, the frames of a paste of 1,000,000 characters are let in over about 38 seconds, and the answer waits behind them. Counting only answers would cut a healthy page off in the middle of its paste. This is the same rule the page uses for the relay (B2).

**Cut, not closed.** A goodbye (`close`) to a peer that is gone waits 30 seconds for an answer that never comes, and the caret would stay that long. `terminate` drops the socket at once.

**The timer** starts once the relay listens and is cleared when it closes, so a relay that could not start, or was closed, leaves none behind. An interval of 0 switches the rounds off.

**What this does not catch.** A tab whose own code is stuck still answers pings, because the browser does that. Such a tab keeps its socket. It is B2 on the page that notices a link gone quiet. A socket that floods and is held back by its pace for longer than two rounds is cut off too, which is fine: nothing was read from it in that time.

**Tests.** `packages/server/test/server-dead-sockets.test.ts` (8 tests, real sockets, rounds of 25 to 300 ms): a socket that reads nothing is cut within three rounds and the other client of the document sees its caret go. A socket that has said nothing yet is asked once before it is cut. A socket that answers stays for 20 rounds. A socket that answers no ping but keeps sending stays, and is cut once it stops. Interval 0: no ping. The timer is cleared on close, and none is started by a relay that could not start.

## Logs and the share start (B16)

Step 1 of the free plan puts the relay on the internet from Cris's Mac, behind a tunnel. Two things were missing: a way to see what the relay does, and a start that cannot be public by accident.

### The log

**One line of JSON per event, on stdout.** `start`, `join`, `leave`, `delete`, `refused`, `failure`, `stop`. JSON, because a line is then read by a person and by `grep` alike, and one format is one code path. Everything a running relay says is such a line. What ends a start (a missing key, a bad `PORT`) is a plain sentence on stderr, because it is for the person at the terminal and there is no relay yet to log for.

**A line cannot hold text.** NFR22: no document text, no token, no key. This is kept by the form of the code, not by care at each call:

- `LogEvent` (`log.ts`) is a closed list of events, and no event has a field for free text. A line holds the name of a document, a count, a role or a code.
- The relay tells of joins, leaves, refusals and deletes through `onEvent` (`relay.ts`), and a `RelayEvent` holds the same kinds of value. A refusal carries the error code the client was told, never the message beside it, because some messages name what the client sent.
- `lineFor` checks each value again as the line is written: a `doc` that is not a document name becomes `null`, a code or role that is not a short word becomes `other`, a count that is not a whole number from 0 becomes `-1`. A document name is 1 to 64 letters, digits, `_` or `-`, so it cannot carry a sentence.
- The key is a `true` or `false` in the `start` line. Nothing else of it reaches `log.ts`.

**A failure is logged without its message.** The line holds what failed (`store`, `snapshot`, `cut`, `server`), the document, the name of the error's class and the code of the system when the error or its cause has one (`ENOSPC`, `EACCES`). The message is left out, because a message about a file that cannot be read may quote the file, and the file holds what people typed. The price: a line says "the log of `notes` could not be read", not at which byte. On a relay for this machine alone (`npm run dev`) the whole error is still printed to stderr beside the line, as before: the terminal is the owner's, and the documents are too. A public relay prints no error at all.

**`room` is the number of connections in that document after the event.** One person with two tabs counts twice. A join by a socket that takes the place of its own closing socket is a `leave` and then a `join`. When the relay stops, every session it ends gets its `leave` line, so every `join` in a log has a `leave`. A delete is one `delete` line with the number it closed, and no `leave` lines.

**A log that fails must not stop the relay.** `logTo` swallows what `write` throws, and the relay swallows what `onEvent` throws. There is nowhere left to report either.

**Refusals before a socket exists** (`step: "connect"`) carry a reason in words and the number of sockets the relay holds: `wrong-path`, `wrong-site`, `relay-full`, `address-full`. Plain page requests are not logged: there is no access log, and a scan of the address would fill it.

### The share start

**`npm run share`** (`scripts/share.mjs`) builds the editor page and starts the relay with it on `127.0.0.1:8787`. The settings are made by `shareSettings` (`share.ts`), which is checked before anything is built, so a missing key is a sentence after a second and not after a build.

**`DIPPER_PUBLIC=1`: a relay behind a tunnel says so.** B6 has a rule: a relay with no key listens on this machine alone. Behind a tunnel the relay does listen on this machine alone, and is public all the same, so that rule would let it start with no key. `DIPPER_PUBLIC=1` is the tunnel's side of the story, told by the start script: the relay then starts only with a key and with a list of sites (`missingForPublic`, checked in `startServer` so that no way of starting can skip it). Any value but `1`, `0` or nothing ends the start, so `true` is never read as "not public".

**The start script fixes three settings whatever the environment says:** `HOST=127.0.0.1`, `STATIC_DIR` (the build it just made) and `DIPPER_PUBLIC=1`. A share is the built page on this machine's own address behind a tunnel, and nothing else.

**The documents live outside the repo:** `dipper-data` in the home folder, or `DATA_DIR`. A `DATA_DIR` inside the repo ends the start. Inside the repo, a clean-up of the working tree could delete every document, and a careless commit could publish them: the repo is public.

**The limit per address is off under `npm run share`** (`DIPPER_MAX_SOCKETS_PER_ADDRESS=0` unless the environment names a number). Behind a tunnel on the same machine every socket comes from the tunnel, so the limit of 20 per address would be 20 for all friends together. The limit on all sockets (200) still holds. Whether Funnel passes the visitor's address in a header is not stated on Tailscale's pages.

**The key is in a file in the home folder** (`~/.dipper/env`, runbook step 3), loaded with `source`. It is never an argument, never printed, and never in the repo.

**Stdout is the log, stderr is the script.** What the build prints and what the script says go to stderr, so `npm run --silent share >> relay.log` keeps a file of log lines only.

### The runbook

`docs/DEPLOY-MAC.md`. Funnel runs in the foreground (`tailscale funnel 8787`, no `--bg`), so it is on exactly while that terminal command runs, and a forgotten Funnel is not possible after a restart of the Mac. Each `tailscale` command was read on Tailscale's pages on 2026-12-23. The runbook lists what those pages do not say.

**Backups are taken with the relay stopped.** A cut rewrites three files of a document (archive, base, log), one after the other. A copy of the folder while the relay runs could take them at two different moments. The store repairs a base that is newer than its log. Whether it opens every other mix was not tested. Stopped, no mix is possible, and a stop and a start take seconds.

### Known limits

- A crash of the relay itself (an error nothing catches) is printed by Node with its message. No such message is known to hold document text.
- No line for a socket that connects and never says hello. It shows only in the `sockets` count of a later `refused` line.
- The log is not rotated. At the load of section 2.3 of DEPLOYMENT.md it grows by a few lines per visit.
- Whether WebSockets pass through Funnel, and whether the Standalone Mac app can run Funnel, are not stated on Tailscale's pages. The runbook's first run settles both.

**Tests.** `log.test.ts` (20: the form of a line, and what it never holds), `events.test.ts` (19: what the relay tells), `server-log.test.ts` (20: real sockets, real files, and the public rule), `main.test.ts` (11: the relay as a program, started as `npm run dev:server` starts it), `share.test.ts` (15: the settings). `scripts/smoke-share.mjs` runs the share start from end to end and reads the log for the typed text, the token and the key. It runs in CI in the `test` job.

## Tooling

**Node 22.18 or newer runs TypeScript directly.** Type stripping is on by default there, so the fuzzer and benchmark scripts run with plain `node` and no extra runner. Source imports use `.ts` extensions and the build rewrites them to `.js`. The code avoids syntax that needs a compiler (enums, parameter properties), enforced by `erasableSyntaxOnly`.

**TypeScript 5.9, pinned.** TypeScript 7 is the newest major, but 5.9 is the stable line every tool supports. Moving up later is one version bump.

**fast-check for properties.** Approved by Cris on 2026-12-11. It shrinks failures and prints a replayable seed.

**Playwright for the browser tests.** Approved by Cris on 2026-12-11. The unit and acceptance tests run in Node, which has no IndexedDB, no key handling and no layout, so the page wiring, the storage adapter and the drawn carets were untested. The options:

| Option | For | Against |
| --- | --- | --- |
| Fake DOM and fake IndexedDB in Node | Fast, no browser to install | Tests the fakes. The risk is in what the real browser does. |
| vitest browser mode | Same runner as the unit tests | Runs one page per test file. Two tabs that share storage and a reload are the point here. |
| Playwright (chosen) | Real Chromium, several tabs in one profile, reloads, starts `npm run dev` itself | A second runner, and CI downloads a browser (about a minute). |

The tests live in `e2e/` as `*.e2e.ts` so vitest does not collect them. They run one at a time against one relay, each on a document name of its own. They use the full Chromium without a window, not the smaller headless shell, because the goal is to see what a person's browser does. Only Chromium: the code under test uses nothing engine specific, and each extra engine is another download on every CI run.

**A recorded walkthrough next to the tests.** A passing test says nothing a person can look at. `npm run walkthrough` plays the same features slowly and records them. Playwright records one video per page, so two real tabs would give two videos to watch side by side by hand. The walkthrough instead opens one window with two frames, each holding the editor page: one video shows both. Frames of one origin share IndexedDB and each has a WebSocket of its own, so they behave like two tabs. What is lost: a window has one keyboard, so typing "at once" is alternating keystrokes, and closing a tab is not shown. The real two tab cases stay in the tests. CI keeps the video for 30 days with `actions/upload-artifact`, pinned by commit like the other actions.

## The phone layout (B17)

An open document takes the whole screen of a phone: one line with the title, the status and a menu, then the editor down to the bottom edge. The page itself does not scroll, only the text does.

**One page, one stylesheet.** The same HTML serves a laptop and a phone. The layout switches at 720 px of width, and also at 500 px of height, which is a phone held sideways. The switch looks at the size of the screen and not at touch, so a narrow window on a laptop gets it too. The options were a second page for phones (two pages to keep in step) and a menu on every screen (hides controls where there is room).

**The menu** is a button that sets one class. It holds the way back to the list of documents, Delete, and under `npm run dev` the tools for study. The status never goes into it: a person must see that they are offline without looking for it. The editor stays on screen while the menu is open.

**The keyboard.** Android and iOS differ:

| | What the keyboard does to the page | What Dipper does |
| --- | --- | --- |
| Android, Chrome | Makes the page shorter, because the viewport tag asks for it (`interactive-widget=resizes-content`) | The editor shrinks with the page |
| iPhone, Safari | Covers the page. Only the visual viewport gets smaller, and it may move down the page | `visible-area.ts` tells the stylesheet the height and the top of the part that can be seen, and the layout fits itself into it |

In both cases the editor then scrolls its own caret into view. A pinch zoom also makes the visual viewport smaller. The layout ignores it, or the text would shrink away from the person zooming in.

**Limits.**

- The textarea editor (`?editor=textarea`) leaves the scroll to the caret to the browser. A textarea has no call for it. The editor people get is CodeMirror.
- The tests change the size of the page, and give it a stand-in for the visual viewport. No real keyboard was opened. `docs/PHONE-CHECKS.md` is for that.

**Tests.** `e2e/mobile.e2e.ts` runs in Chromium as a Pixel 7 and in WebKit as an iPhone 15, both cut to 360 by 740, on the built page and on the dev page: no sideways scroll, no button under 44 px, the status on screen, typed text in a second page, the menu, and the caret above the keyboard in both ways. `packages/client/test/visible-area.test.ts` holds the zoom rule.

## Back from sleep, and undo buttons (B18)

A phone that slept, or a page that came back from the back forward cache, may hold a dead socket or a retry that is
still waiting. The page calls `SyncClient.resume()` when it is shown again (`visibilitychange`), when it comes back from
the back forward cache (`pageshow`), and when the browser says it is online (`online`). `resume` replaces `pingNow`,
which only pinged an open link. Two public methods for the same moment would leave the page to choose between them.

What `resume` does, and why:

- A link waiting to retry connects now, and the retry is cancelled. Otherwise the wait can last as long as the retry cap,
  5 s by default.
- An open link gets one ping and the full silence limit to answer. Its timers ran late while the page was away, so the
  next regular ping may be far off.
- A socket that is still opening is left alone. Two events in a row, such as `visibilitychange` and `pageshow`, must not
  open two sockets. One exception: a socket that has been opening for a full silence limit (30 s, measured by the clock
  the client already takes) gets one new attempt. Nothing says whether it failed.
- Nothing happens after `setOnline(false)`, while refused or gone, after `stop()`, or before `start()`. A page the
  person switched off stays off. Reconnecting cannot fix a refusal or a deleted document.
- The retry delay goes back to its first value when `resume` connects. A page shown again is a new reason to try. A
  failure after it then waits as a first failure does, and not at the cap left over from an earlier outage.

Undo and redo answers, for the toolbar buttons:

- `History.canUndo` and `canRedo` count the open typing step, and reading them does not close it. A letter typed a
  moment ago makes undo available at once.
- `canRedo` turns false as soon as an edit would be recorded, also while that edit is still open. Recording clears the
  redo list, so the button shows that at once.
- A composing step whose text was all taken out again counts for nothing, as it does when the step closes.
- Both answers are false while locked. The lock is for a page that may only read.
- `onChange` runs only when one answer changed. Typing a word is one call, not one per key.

The two buttons stand in the toolbar on every screen, not only on phones, and do what the keys do. Two choices:

- A press does not take the focus from the editor (`mousedown` is cancelled on the group). On a phone, losing the focus
  closes the keyboard, and the next tap would have to open it again.
- The buttons also work in the middle of a word that an input method composes. The keys do nothing there, because the
  input method owns them. A button that did nothing would look broken: Android keyboards compose plain words, so
  "in the middle of a word" is where a person usually is.

What the browser tests prove: type, Undo, Redo by touch in both pages on both phone profiles, with the focus kept; Undo
while composing, in both editors; each of the three events connects once with the page's clock standing still, all three
in a row connect once, and none connects a page that was switched off (`mobile.e2e.ts`, `input.e2e.ts`,
`network.e2e.ts`).

What the unit tests prove (`sync.test.ts`, `history.test.ts`): a retry that is waiting connects at once and its timer is
gone; two resumes in a row give one socket; an opening socket is left alone, and one opening for 30 s is replaced once;
a switched off, refused, gone, stopped or unstarted client does not connect; the retry delay starts again after a
resume; the answers and the listener follow every case above. Seven faults were planted by hand and each was caught by
a test: the retry timer not cancelled, an opening socket replaced at once, `setOnline(false)` ignored by `resume`, redo
ignoring the open step, the listener called without a change, a read closing the open step, and the lock ignored by
`canUndo`.

Known limits:

- The client sets no timer on a socket that is still opening. Such a socket ends when the platform gives up on it, which
  the client does not measure, or at the next `resume` once it has been opening for 30 s. A page that gets no event
  waits for one of the two.
- `canUndo` does not see remote edits. If a remote delete removes the text of the newest step, `canUndo` stays true
  until the button is used, and that undo changes nothing. `history.test.ts` pins this. Checking every step against the
  document on each button read would cost time for a rare case, so it is not done.
- The listener runs inside the call that changed the history. Re-entry is not tested, so the listener should only read
  the two answers.

## Keyboards that compose (B19)

**What was measured.** `e2e/ime.e2e.ts` types the Telex steps V, Vi, Vie, Viê, Việ, Việt into one tab with the DevTools protocol. A second tab inserts "B: " at the start between two steps. Before the fix, the CodeMirror editor came out right in both tabs: "B: one Việt two". The textarea editor came out wrong in both tabs: "B: one ViViệt two". A remote change written into the textarea during the composition broke the composition, and the composed text stayed in the textarea twice. The second tab saw the letters form while the first tab composed, in both editors.

**The choice.** The textarea keeps the text it showed while a composition runs. A change from the document that arrives then is held. It is written once, when the composition ends, with the caret moved. Local input is not held: each step goes into the document at once, so the other tabs see the letters form. A local step is placed by the ID of each character the textarea shows, not by an offset. Offsets would have to be moved through every held change by hand, and an edit that spans a held insert could delete the friend's text. IDs stay put on their own.

**Undo ends the composition.** The Undo button (B18) works in the middle of a composed word, and an undo is a change of the document from outside the textarea, so it would be held and not show. So an undo or redo that has something to do first ends the composition in the binding: the last input is read, held text is written, and then the step is taken back. The two together were tried first without this: the textarea kept the word that Undo had taken out of the document.

**The cost.** During a composition the first tab shows a friend's text only when the composition ends. While composing, the binding keeps one ID per character of the text. It is built once at the start of the composition and changed by each local step. Each step that happens while a change is held costs a copy of that list.

**What the tests prove.** `packages/client/test/textarea-binding.test.ts` covers a held change written once at the end with the caret moved, remote inserts before, inside and after the composed word, remote deletes before the caret and over the word, several changes in one write, local steps at once, a snapshot during a composition, two compositions in a row, a cancelled composition, and characters outside the basic plane. Two more tests cover a local step after a held insert and a step that removes a character a friend already removed. A property test with fast-check runs random mixes of composition steps and friend changes for 300 cases. Both replicas converge, the textarea equals the document after each step outside a composition, and every typed word and every friend word appears once, in runs with no friend delete (a delete can remove a word on purpose). The e2e runs the same case in both editors.

**Known limits.** The DevTools composition is not a real phone keyboard. Android keyboards also compose plain English words, which this does not test: the by-hand line in `docs/PHONE-CHECKS.md` covers that. A snapshot that replaces the text during a composition is written at the end, but a step made after it places its characters by the offset they had, because the old IDs may be unknown to the document. Not tested: blur during a composition, `destroy()` during one, and `setReadOnly` or `select()` during one. The browser normally ends a composition in those cases, and the held text is then written at the end. Destroying the editor drops held text along with the element.

## The copy in the browser (B20)

**The problem.** A page opened with no connection showed no text. The browser kept only the edits that the relay had not confirmed.

**What was built.** `packages/client/src/local-copy.ts` keeps one snapshot per document in this browser, in a new store of the same IndexedDB database. It is the snapshot the relay sends to a page that joins, so there is no new format and nothing new on the wire. When a document opens, the copy goes in first, then the queued edits, then the page says hello. The hello names the version of the copy, so the relay sends only what is newer.

**Only confirmed text goes into a copy.** A document that began as a snapshot cannot send single ops from below it (`opsSince`). An unconfirmed edit inside a copy could therefore never reach the relay. So a save needs the relay to have confirmed everything in the document. Unconfirmed edits stay in the offline queue, and go on top of the copy at the next load. The two together are the whole document.

**When it is saved.** After 2 seconds with no change, and at most once every 30 seconds. Two moments do not wait: the page is hidden, because a phone may close it without another word, and the connection drops. Nothing is saved when nothing changed.

**Nobody types before the copy is in.** A snapshot goes only into an empty document. The editor is read only for the few milliseconds until the storage has answered.

**Who may open a copy, and what it allows.** The copy holds the key of the link it was saved with, which the list of documents already keeps, and the role the relay gave that link. It opens only for the same key. A writer's link can write with no connection, and a reader's cannot. Without the saved role, a page with a key would show the text and refuse every key press. The relay still decides: it checks every edit when the connection is back.

**When a copy goes.**

| What happened | Why the copy goes |
| --- | --- |
| The document was deleted, by anyone | Its text must not stay on the device |
| It was taken off this device's list | The same. One storage call removes both |
| The relay refuses the key | This link may not see the document any more. The page also stops taking edits |
| The copy is damaged, or of another format or ordering | It is a cache. The page starts empty, as before |
| The relay lost text that the copy holds | See below |

**A relay that lost its text.** After a restore from an old backup, a page with a copy holds text that the relay lacks and that the page cannot send again. The sync client then waits, as it always did ("Start over"). Before, a reload got out of this, because the page began empty. With a copy, every reload would end in the same wait. So the page now removes the copy, keeps the text on the screen, and says what to do: copy what you want to keep, then reload. Turned down: keep the copy and stay stuck, or drop the text without a word. A reader's page used to go live in this state and show the lost text as part of the document. It now waits too.

**Two tabs.** Both save to one place. A save is skipped when the stored copy, saved with the same key, holds an op that the new one lacks. Looking and writing are one transaction. An older copy could otherwise leave queued edits that build on text the copy no longer has.

**The upgrade.** The database goes from version 2 to 3. Each store is made only if it is missing, so the queue and the list stay. A browser test makes a version 2 database with an unsent edit and a listed document, and finds both.

**The cost.** Measured in `docs/BENCHMARKS.md`, "The copy in the browser". In one step the save took over 30 ms for automerge-paper, more than a frame. It is now two steps, each in an idle moment where the browser can name one. Safari cannot, so there the first step runs when the 2 seconds are over.

**Tests.** `packages/client/test/local-copy.test.ts` (9), two tests on the sync client, one in `packages/server/test/offline.test.ts` for a copy older than the cut of the log, and seven browser tests in `e2e/network.e2e.ts` and `e2e/one-port.e2e.ts`. Eleven faults were planted. Ten were caught, and a test was added for the one that was not, a refused key.

**Known limits.**

- The copy can be up to 30 seconds behind if the browser is killed while it is in view. Edits made after the last save and already confirmed are then missing until the relay answers. An unsent edit that builds on them waits unseen until then. Nothing is lost.
- After text was lost at the relay, the removed copy may have been the last one. The page says so before that matters, and a phone can still close the page by itself.
- A reader with old unsent edits in this browser gets no copy, because those edits never count as confirmed.
- No test types before the storage has answered. Copies of documents not opened for months stay, which the brief leaves out.

## Dipper on the home screen (B21)

**The problem.** The copy of B20 is of use only when the page itself loads, and a phone with no connection could not load it. There was also no icon and no full screen.

**The shell worker.** `packages/client/src/sw.ts` is a service worker written by hand. On install it fetches every file of the built page again, past the browser's own cache, and stores them. It answers only for those files and for the page itself. Everything else, `/ws` and `/healthz` included, goes to the network as if there were no worker. A fetch never adds to the cache.

**The key stays out.** The page is stored under one fixed address with no query and no part after "#". So the name of a document and the key of a link are in no cache name and no cached address. A browser test reads all of them.

**A new build replaces the old one.** `packages/client/shell-build.ts` runs at the end of the product build. It lists the files, makes one hash over their paths and contents, and writes both into `sw.js`. One changed file gives a new worker with a new cache name. It takes over only when every file is stored, and then drops the older shell caches. The first visit after a deploy still shows the old page while the new one loads. The next visit shows the new one. `npm run dev` has no worker, so nobody develops against a cache.

**Which address an icon opens.** The brief says that the start address keeps the query. A manifest is one file for everybody, so it cannot name a document, and it must never hold a key. What an iPhone does was tried in the iOS 17.2 simulator, with small test pages:

| The page has | The icon opens | As an app |
| --- | --- | --- |
| A manifest | The start address of the manifest. The document and the key are lost | not opened |
| A manifest link that a script takes out | The same: iOS has read it already | not opened |
| No manifest | The whole address, with the key | No, in Safari |
| No manifest, and the tag `apple-mobile-web-app-capable` | The whole address, with the key | Yes |

The app on the home screen also had its own storage. With a manifest it would therefore open an empty list, and have no way to the document. So on an iPhone or iPad a document page names no manifest, and a script adds the link everywhere else (`packages/client/src/install.ts`). The key is then in the icon, where a bookmark would keep it. On Android and on a computer the app opens the list of documents. Chrome wants a start address in the manifest before it offers to install.

**The hint.** iOS has no install button, so Safari shows one line on the first document that goes live: tap Share, then Add to Home Screen, and open it there once while online. That last part matters, because the app starts with no copy and no worker of its own. OK closes the line for good on that device. An empty list inside an iPhone app says how a document gets there.

**Kept storage.** Once a document is live, the page asks the browser to keep its storage, one time per visit. If the answer is no, a line says that the browser may clear it. On a phone the line is in the menu, so that it does not take room from the text.

**Tests.** Unit tests for the worker, the build step, the manifest, the icons and the choices above. `e2e/install.e2e.ts` runs nine tests on the built page served by the relay: Chrome's own list of what stops an install is empty, the last text shows and takes an edit with the server stopped, and a new build replaces the old one. Eighteen faults were planted. Sixteen were caught, and two tests were made stricter for the other two.

**Turned down.** A worker library, since the worker is small. A manifest made by the page for each document: the name of the document and maybe the key would be in it. Lighthouse for the install check: its install checks were taken out of use, so the test asks Chrome itself through the developer tools protocol.

**Known limits.**

- The simulator has iOS 17.2. A newer iOS and a real phone were not tried.
- One icon on an iPhone is one document. The app can open only documents that were opened in it, and a link tapped in another app opens in Safari.
- A key that is replaced makes the icon useless, as with a bookmark. Add it again from the new link.
- A page that starts to load in the moment when a new worker takes over could ask for a file of the old build. A reload fixes it. This was not seen.
- A failed install of a new worker is tested outside a browser only.
