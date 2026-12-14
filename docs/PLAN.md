# Dipper plan

## 1. Scope and guiding principle

Dipper is a collaborative text editor built on a text CRDT written from scratch in TypeScript (core, server and client). No Yjs, Automerge or other CRDT library. Work goes one milestone at a time. A milestone is done only when its acceptance tests pass, the test output is pasted in the PR, and `docs/PROGRESS.md` is updated. The guiding principle: **convergence is a property of the library, proven by the fuzzer. The server never transforms or reorders operations.** Every design choice gets a short "why" in `docs/DESIGN.md`, good enough to defend in a system design interview.

## 2. Package layout and boundaries

npm workspaces, Node 22+, vitest.

| Package | Holds | Rule |
| --- | --- | --- |
| `packages/core` | CRDT, storage, simulated network, wire protocol types | Pure: no network, no DOM, no clock. Randomness and time are passed in |
| `packages/server` | WebSocket relay, op log, snapshots, presence fan out | Imports core. Never decides order |
| `packages/client` | CodeMirror 6 editor (textarea fallback), sync, demo pages | Imports core |

Key interfaces, all in core:

- **`Integrate` strategy**: `(doc, item) => void`. `rgaIntegrate` in M1, `fugueMaxIntegrate` in M3. Why: M3 changes one function and no types, and both orderings stay swappable for the side-by-side demo (research: algorithms.md, differentiation.md).
- **`ItemStore` storage interface**: `findByIndex`, `findById`, `insertAt`. Linear array in M1, balanced tree in M4. Why: M4 swaps storage without touching ordering, and the M1 list stays as the test oracle (research: algorithms.md, testing.md).
- **`SimNetwork` simulated network**: seeded, deterministic, with delay, drop, reorder, duplicate, cut and heal. It records a replayable schedule per seed. Why: one module drives the M2 fuzzer in Node and the fault lab in the browser (research: differentiation.md).
- **`OpLogStore`** (server): `append`, `readFrom(serverSeq)`, `saveSnapshot`, `loadSnapshot`. Why: the file or SQLite choice stays reversible.

Data model: the `Id`, `Version`, `Item` and `Op` types from algorithms.md, unchanged. `seq` is contiguous per replica from 0.

## 3. Milestones

### M1: RGA core as a pure library

- **Goal:** a correct single-process RGA text CRDT.
- **In:** insert, delete, merge, Lamport timestamps, unique (agent, seq) IDs. **Out:** network, performance, UI.
- **Decisions applied (research: algorithms.md, testing.md):**
  - Lamport is a separate field, not part of the ID. Why: the ID stays a contiguous counter, so "is this the next op" is one comparison.
  - Deletes are first-class ops with their own ID and a target ID. Why: a relay and an op log need every change to be addressable.
  - Every op records `originRight`, `parents` and the original `pos`, though RGA reads none. Why: FugueMax and eg-walker need them, and adding them later changes the log format.
  - The library buffers ops that are not causally ready (next `seq` for that replica, all `parents` seen) and ignores duplicates. Why: the published proofs assume causal delivery without duplicates, and a real network gives neither.
  - The tie-break for equal Lamport is fixed and documented (open decision 1).
- **Deliverables:** `core/src/types.ts`, `doc.ts` (local insert and delete, `apply`, buffer, version vector), `integrate/rga.ts`, `store/linear.ts`, `prng.ts` (mulberry32), unit tests, `docs/DESIGN.md`.
- **Acceptance (`npm test`):**
  - Two replicas that exchange all ops have equal text and equal ID sequences.
  - Applying the same op twice changes nothing.
  - An op delivered before its parents is buffered, then applied when they arrive.
  - An op whose `seq` skips a number is never applied early.
  - Two concurrent deletes of one character leave one tombstone and equal text.
  - fast-check properties (200 to 500 runs): duplicate apply is a no-op, concurrent ops commute, causal permutations converge.
- **Done when:** `npm run build`, `npm run typecheck` and `npm test` are green.

### M2: Convergence fuzzer

- **Goal:** prove convergence under a hostile network.
- **In:** `SimNetwork`, fuzz runner, shrinker. **Out:** real sockets.
- **Decisions applied (research: testing.md, differentiation.md, system-design.md):** per run, 2 to 5 replicas (default 3), 40 to 80 ops, 70% inserts. Each step is one of: local edit, deliver a random queued message, deliver a duplicate, cut or heal a link. The run ends with heal and flush. Duplicates and reordering are included because reconnect resends ops. Each run is logged as an event array naming ops by ID, so it can be shrunk (delete chunks, re-run) and replayed in the browser.
- **Deliverables:** `core/src/sim/network.ts`, `core/fuzz/run.ts`, `core/fuzz/shrink.ts`, `core/test/regressions.test.ts`.
- **Acceptance:**
  - `npm run fuzz` runs seeds 0 to 9,999 and every run ends with equal text and equal ID sequences on all replicas.
  - `npm run fuzz -- --seed N` replays one seed with the same schedule every time.
  - A deliberately broken comparator makes the fuzzer fail and print the seed (checked once, shown in the PR).
  - The measured time for 10,000 runs is recorded in `docs/PROGRESS.md`. The 30 second CI budget is an estimate, not a measurement.
- **Done when:** the `fuzz` CI job is green and blocks merges. A failing seed becomes a regression test before the fix.

### M3: FugueMax ordering

- **Goal:** remove backward interleaving and show the difference.
- **In:** `integrate/fuguemax.ts` (list form), tree-form oracle, interleaving tests. **Out:** YATA (compared in docs only).
- **Decisions applied (research: algorithms.md, testing.md, differentiation.md):**
  - The interleaving test types **backward**. Forward typing does not interleave in RGA, so the test as first worded would fail.
  - The list form is only conjectured equal to FugueMax, and the proof covers the tree form. So the fuzzer compares the list form against a tree-form oracle built from Algorithm 1 of the Fugue paper.
  - Both orderings stay in the build, chosen when a document is created.
- **Deliverables:** `integrate/fuguemax.ts`, `core/fuzz/oracle-tree.ts`, `core/test/interleaving.test.ts`, shared scenario file `core/src/scenarios.ts`.
- **Acceptance (`npm test`, `npm run fuzz`):**
  - Fixed replica IDs `ann` < `bob`, fixed tie-break. Ann inserts `c`, `b`, `a` at index 0. Bob concurrently inserts `z`, `y`, `x` at index 0. FugueMax yields `abcxyz` or `xyzabc`. RGA yields neither (hand-derived expectation under the recommended tie-break: `xaybzc`).
  - Named test "A.1.8": Ann inserts `b`, then prepends `a`. Bob concurrently inserts `x`. RGA yields `axb`. FugueMax keeps `a` and `b` adjacent.
  - `npm run fuzz` passes 10,000 seeds for each ordering, and the FugueMax list form equals the tree-form oracle on every seed.
- **Done when:** all of the above is green in CI.

### M4: Balanced tree and benchmarks

- **Goal:** index to ID lookup in O(log n), with numbers on a real trace.
- **In:** tree storage, trace loader, benchmark script. **Out:** tombstone garbage collection.
- **Decisions applied (research: algorithms.md, testing.md, differentiation.md):**
  - Order statistic tree with pluggable per-node counts and an ID to node map. Why: eg-walker later needs two counts per node.
  - The tree stores **runs**, not single characters. Why: one object per character cost 64.8 to 71.9 MB on a 260k-op trace, against 2.4 MB with runs.
  - The M1 linear list stays as the oracle for the tree.
  - Headline trace: `automerge-paper` (259,778 transactions), committed with CC BY 4.0 attribution to automerge-perf. CI smoke trace: `sveltecomponent`. One concurrent trace (`friendsforever`) is a benchmark only, never a correctness gate, because it has no concurrent inserts at one position.
- **Deliverables:** `store/tree.ts`, `core/bench/replay.ts`, `core/bench/traces/` with `ATTRIBUTION.md`, `docs/BENCHMARKS.md`.
- **Acceptance:**
  - `npm test` replays `sveltecomponent` on both stores and the result equals the trace `endContent`.
  - `npm run fuzz` passes 10,000 seeds with the tree, and tree and linear list hold equal ID sequences after every run.
  - `npm run bench` reports local apply, remote apply, load time and `heapUsed` after forced GC: 3 warmup and 10 measured runs, median, min, max, for linear list (before) and tree (after).
  - `docs/BENCHMARKS.md` holds both tables, the machine, the Node version, and the published yardsticks on the same trace (reference-crdts 31 s, Yjs 0.97 s, diamond-types native 0.056 s).
- **Done when:** numbers are recorded and the tree is the default store.

### M5: Relay server and browser editor

- **Goal:** two tabs converge live.
- **In:** wire protocol, relay with op log, editor, two demo pages. **Out:** auth, multi-server routing, pub/sub.
- **Decisions applied (research: system-design.md, algorithms.md, differentiation.md):**
  - The relay validates op shape, appends to the log and fans out. It persists the log from day one, because the handshake needs it.
  - The server stamps each logged op with a per-document sequence number. It is used only for snapshots and tailing, never for merge order.
  - Two-way version-vector handshake, specified first: the client sends its vector, the server replies with the ops the client lacks and its own vector, the client sends what the server lacks. One code path serves first load and reconnect.
  - Every message carries a protocol version and an algorithm tag. A replica with a different tag is refused. Why: RGA and FugueMax replicas would diverge.
  - Differentiators, in order: RGA vs FugueMax side by side, then the fault lab with seed replay.
- **Deliverables:** `core/src/protocol.ts`, `server/src/relay.ts`, `server/src/store/file.ts`, `client/src/sync.ts`, `client/src/editor-cm.ts`, `client/src/editor-textarea.ts`, `client/src/pages/compare.ts`, `client/src/pages/lab.ts`.
- **Acceptance:**
  - `npm test`: an integration test starts the relay, connects two core clients over real WebSockets, sends interleaved edits, and both end with equal text.
  - `npm test`: a client that connects late receives exactly the ops it lacks.
  - `npm test`: a client with the wrong algorithm tag is refused.
  - `npm run dev`: typing in two tabs shows the same text in both (recorded as a GIF).
  - Compare page: A.1.8 shows `axb` under RGA and adjacent `a`, `b` under FugueMax.
  - Fault lab: entering an M2 seed replays that run step by step.
- **Done when:** tests are green and the GIF is in the PR.

### M6: Offline, persistence, presence

- **Goal:** survive disconnects and restarts, and show cursors.
- **In:** IndexedDB queue, snapshots, presence. **Out:** log truncation, tombstone garbage collection.
- **Decisions applied (research: system-design.md, differentiation.md):**
  - Unacked ops live in IndexedDB and are deleted only after the server ack. Reconnect reruns the handshake.
  - Load is snapshot plus tail log. Snapshots are stamped with the server sequence number. The full log is kept, so it supports checkpointed replay.
  - Presence is a separate, ephemeral channel: 15 s heartbeat, 30 s timeout, never logged, cursors anchored to element IDs.
  - Time-travel slider: optional, and the first thing to cut.
- **Deliverables:** `client/src/offline-queue.ts`, `server/src/snapshot.ts`, `core/src/presence.ts`, `client/src/cursors.ts`.
- **Acceptance (`npm test`, `npm run dev`):**
  - Two clients edit while disconnected, reconnect, and converge.
  - A client killed before the ack resends its queue on restart, and no op is applied twice.
  - A server restarted from snapshot plus tail serves the same document.
  - A presence entry disappears after 30 s without a heartbeat (time is injected in the test).
- **Done when:** tests are green and the section 7 demo script runs end to end.

### Stretch: eg-walker

- **Goal:** merge from the event graph, with no CRDT state kept in steady state.
- **In:** a core prototype reusing the M3 ordering and the M4 tree with two counts per node (research: algorithms.md). **Out:** client and server integration.
- **Acceptance:** `npm run fuzz` shows the prototype produces the same text as FugueMax on 10,000 seeds.
- **Done when:** that passes and its limits are in `docs/DESIGN.md`.

## 4. Order and work split

Order: M1 to M6, then the stretch. Each branch is cut from `origin/qa`. One PR per milestone or smaller, into `qa`.

| Step | Parallel branches (no shared files) | Must wait for |
| --- | --- | --- |
| M1 | none: it defines the types everything imports | plan approval |
| After M1 | `feat/sim-network` (`sim/`, `fuzz/`), `feat/fuguemax` (`integrate/fuguemax.ts`, interleaving tests), `feat/trace-bench` (`bench/`) | M1 merged |
| M3 close | tree-form oracle wired into the fuzzer | M2 merged |
| M4 | `feat/tree-store` (`store/tree.ts`) | M2 and M3 merged, because the fuzzer is its gate |
| M5 | first `feat/protocol`, then `feat/relay` (server), `feat/editor` (client), `feat/compare-page` in parallel, then `feat/fault-lab` | M4 merged |
| M6 | `feat/offline-queue` (client), `feat/snapshots` (server), then `feat/presence` (touches both) | M5 merged |

## 5. Open design decisions

Decisions 1 and 2 need the owner's answer before M1. The rest follow the recommendation unless the owner objects.

| # | Decision | Options and trade-offs | Recommendation | Hard to reverse |
| --- | --- | --- | --- | --- |
| 1 | Tie-break for equal Lamport | (a) higher replica ID first, as in the RGA specification paper. (b) lower first, as in reference-crdts. Both converge | (a). With `ann` < `bob` it gives the `axb` and `xaybzc` results (hand-derived, not yet executed) | Medium: changes every expected string and any saved log |
| 2 | fast-check as a dev dependency | (a) use it: shrinking and seed replay for free. (b) hand-written properties: no dependency, more code | (a). Repo rules need the owner's yes for dependencies | No |
| 3 | Tombstone garbage collection and log truncation | (a) keep all. (b) collect when every replica has acked: needs membership tracking | (a). Out of scope, cost documented | No |
| 4 | Balanced tree and run storage | B-tree: runs fit in leaves, more code. Treap: short code, needs seeded priorities. Splay: reads mutate the tree. Rope-like binary order statistic tree: simple, one run per node | B-tree with runs in the leaves and counts in inner nodes | No: behind `ItemStore` |
| 5 | Wire encoding | JSON: readable, easy to debug, larger. Binary: smaller, more code | JSON with a version field. Binary only if measured as a problem | No: versioned |
| 6 | Server op log storage | File append (JSON Lines): no dependency, one writer. SQLite: indexed tailing and transactions, adds a dependency | File append | No: behind `OpLogStore` |
| 7 | Snapshot interval | Every N ops, on a timer, or when the last client leaves | Every 1,000 logged ops and on last leave (estimate, tune in M6) | No |
| 8 | Presence anchor | Index: drifts under concurrent edits. ID of the character left of the cursor (null for start): stable | Left character ID. If it is a tombstone, show at the nearest visible position to its left | No |
| 9 | FugueMax list form or tree form | List: same item type as RGA, one function changes, only conjectured equal. Tree: proven, larger change | List form in the library, tree form as fuzzer oracle | Medium |
| 10 | Editor change to CRDT ops | CodeMirror: map each change range to delete ops, then insert ops. Textarea: no ranges, so diff by common prefix and suffix on each input event | CodeMirror ranges as primary. Prefix and suffix diff for the fallback. Remote changes are tagged so they are not echoed | No |
| 11 | eg-walker scope | (a) replace the CRDT. (b) prototype checked against FugueMax. (c) design note only | (b) | No |

## 6. Risks and mitigations

| Risk | Mitigation |
| --- | --- |
| List-form FugueMax differs from the proven algorithm | Tree-form oracle in every fuzz run |
| RGA and FugueMax replicas sync with each other | Algorithm tag in the handshake, refuse on mismatch |
| Tree bugs hidden by the tree's own tests | Linear list oracle, same 10,000 seeds |
| Fuzzer too slow for CI | Measure in M2. Never skip seeds or raise timeouts: fix the cause |
| Two tabs reuse one replica ID, so (agent, seq) repeats | Replica ID per tab, offline queue keyed by replica ID |
| M5 grows too large | Small PRs. The fault lab is last and can move to M6 |

## 7. Final deliverable

**README, in this order:** RGA vs FugueMax GIF, seed replay GIF, benchmark table from `docs/BENCHMARKS.md`, architecture diagram (core, relay, client, op log), how to run (`npm ci`, `npm test`, `npm run fuzz`, `npm run bench`, `npm run dev`), links to `docs/`. It does not call the partition simulator unique.

**Demo script (2 tabs, `npm run dev`):**

1. Type in tab A. The text appears in tab B, with A's cursor.
2. Set tab B offline. Edit in both tabs. Reconnect. Both show the same text.
3. Restart the server. Reload. The document is still there.
4. Open the compare page and run A.1.8: RGA shows `axb`, FugueMax does not interleave.
5. Open the fault lab, enter a seed, and step through the replay.

## 8. After M6

M1 to M6 are built. The next work is planned in `docs/SYSTEM-DESIGN.md` (requirements, design, deep dives and a
build plan in phases, undo first) and broken into one brief per PR in `docs/BRIEFS.md`. No brief starts before Cris approves it.
