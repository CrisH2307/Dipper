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

**The op log file.** One file per document, `<dataDir>/<doc>.jsonl`. The first line is a header with the format name, format version, document name and algorithm. Each further line is `{"seq":n,"op":{...}}`. On open, bytes after the last newline are cut off: that is a write that did not finish, and it was never acked. A complete line that does not parse, a seq out of step, or a header that does not match stops the open with an error and leaves the file as found, because that is damage, not a crash, and guessing would lose acked ops quietly. Document names are checked against the protocol's pattern again in the store, so no name can reach outside the data directory even if a caller forgets the check.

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

**Why the binding is pure functions over `@codemirror/state`.** The binding never touches the DOM. It needs a host with two methods, `state()` and `dispatch()`, so it runs and is tested in Node. Only the thin `editor-cm.ts` needs a browser, and that is the part that is not covered by tests.

**Code points, not UTF-16 units.** The CRDT has one item per code point. JavaScript strings and CodeMirror offsets count UTF-16 units, where an emoji is two units. All conversion sits in `text/codepoints.ts`. An edit that would cut a surrogate pair in half is widened to cover the whole pair, and a lone surrogate is replaced with U+FFFD, as `String.prototype.toWellFormed` does. A lone surrogate must never become an item: two halves inserted by different replicas could end up side by side and read as one character, and then item counts and code point counts would disagree.

**Local changes are applied from the last range to the first.** A transaction can hold several ranges. Applying them back to front means an earlier range's positions are still valid when its turn comes.

**Echo suppression.** A remote op becomes a CodeMirror transaction tagged with the `fromDoc` annotation, and a local edit sets a `writing` flag while it calls into the `Doc`. Either mark stops the change from being sent back where it came from. Without this every edit would loop.

**One transaction per remote op.** Simple, and the editor text equals `doc.text()` after every step, which is the invariant the tests assert. The cost is an O(document) scan per remote op to turn a code point index into a UTF-16 offset. Fine for a demo, a known limit for long documents.

**Where the caret goes.** The selection is left to CodeMirror, which maps it through each change. A caret keeps the character on its left, so a remote insert exactly at the caret lands after it.

**A fresh replica ID on every page load.** 48 random bits. Two tabs sharing one ID would both number their ops from 0, and one ID would then name two different ops, which breaks every guarantee the CRDT gives. A stored ID cannot be trusted to be unique per tab, so none is stored. The cost: the version vector gains one entry per page load.

**Bad URL parameters are reported, not defaulted.** `?doc=`, `?algorithm=`, `?relay=` and `?editor=` are validated. Opening the wrong document or the wrong ordering silently is worse than an error message.

**The pending count is read after the edit.** The page shows how many local ops the relay has not acked. It asks the sync client after each change instead of counting events itself, so the number cannot drift.

**The compare and lab pages need no relay.** `compare.html` replays the scripted interleaving cases under RGA and FugueMax side by side. `lab.html` runs a fuzz seed in the browser and steps through it. Both use `replay` from core, which lives next to `check` so the browser and the fuzzer run the same code. Frames are computed up front, so stepping back is an array lookup. The lab does not run the FugueMax tree oracle: that stays in `npm run fuzz`.

**Why plain HTML pages and no framework.** Three small pages with a few buttons. A framework would add a dependency to defend and nothing to show. A test checks that every element ID a page script asks for exists in its HTML file.

**`npm run dev`.** `scripts/dev.mjs` starts the relay and Vite as plain node child processes, prefixes their output, and stops both when either exits (SIGTERM, then SIGKILL after 3 s). No extra dependency for process management.

Known limits:

- The DOM glue and the CSS are not covered by tests. Everything below them is.
- No undo. CodeMirror's history extension is not loaded, and the CRDT has no undo of its own.
- Remote cursors arrive in M6.

## Tooling

**Node 22.18 or newer runs TypeScript directly.** Type stripping is on by default there, so the fuzzer and benchmark scripts run with plain `node` and no extra runner. Source imports use `.ts` extensions and the build rewrites them to `.js`. The code avoids syntax that needs a compiler (enums, parameter properties), enforced by `erasableSyntaxOnly`.

**TypeScript 5.9, pinned.** TypeScript 7 is the newest major, but 5.9 is the stable line every tool supports. Moving up later is one version bump.

**fast-check for properties.** Approved by Cris on 2026-12-11. It shrinks failures and prints a replayable seed.
