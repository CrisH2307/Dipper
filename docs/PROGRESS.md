# Progress

## M1: RGA core library (2026-12-11)

Done.

- `packages/core`: `Doc` with local insert and delete, remote apply, causal buffering, deduplication, version vectors, `opsSince` for sync.
- RGA ordering behind the `Integrate` function, linear array behind the `ItemStore` interface.
- 16 unit tests and 3 fast-check properties (300 runs each): duplicate apply is a no-op, any delivery order converges, concurrent ops commute.
- CI: `test` (build, typecheck, test) and `pr-rules` (commit authors, trailers, dashes).
- Design notes in `docs/DESIGN.md`.

## M2: convergence fuzzer (2026-12-11)

Done.

- `SimNetwork`: seeded runs with reordering, duplicates, cut links, and heal with a version-vector handshake.
- `generate`, `check` and `shrink` in `packages/core/src/sim/fuzz.ts`. Runs are step lists that replay exactly.
- `npm run fuzz`: seeds 0 to 9999 pass with RGA on the linear store. Measured 6.5 s on a 4 core Intel Xeon at 2.30 GHz, Node 22.23. The plan's 30 s was an estimate.
- `npm run fuzz -- --seed N` replays one seed and prints its steps.
- Four orderings with planted bugs (`packages/core/fuzz/broken.ts`). The fuzzer fails on seed 0 for each and shrinks the run to 2 or 3 steps. A test requires a failure within 50 seeds.
- Shrunk runs from those bugs are recorded in `packages/core/test/regressions.test.ts`. No seed has failed against the real ordering so far.
- 36 tests pass. CI now runs the `fuzz` job.

## M3: FugueMax ordering (2026-12-11)

Done.

- `packages/core/src/integrate/fuguemax.ts`: FugueMax in list form. It is now the default ordering. RGA stays selectable.
- `packages/core/fuzz/oracle-tree.ts`: FugueMax in tree form, from Algorithm 1 and Definition 6 of the Fugue paper (arXiv 2305.00583v3). The fuzzer compares the list form against it on every replica of every seed.
- `packages/core/src/scenarios.ts`: scripted cases shared by the tests and the M5 compare page.
- Interleaving results, executed (replicas `ann` and `bob`):

  | Case | RGA | FugueMax |
  | --- | --- | --- |
  | Typing forward (`abc` and `xyz`) | `xyzabc` | `abcxyz` |
  | Typing backward (`c`, `b`, `a` and `z`, `y`, `x` at index 0) | `xaybzc` | `abcxyz` |
  | A.1.8 (`b` then `a` in front, and `x`) | `axb` | `abx` |

  The hand-derived strings in the plan and the research notes all match what the code produces.
- `npm run fuzz` now runs seeds 0 to 9999 once per ordering. Measured: RGA 6.5 s, FugueMax 13 s (4 core Intel Xeon at 2.30 GHz, Node 22.23). The list form equals the tree form on all 10,000 seeds.
- Two wrong but convergent variants of the list form are rejected by the oracle on seed 0 (tested).
- Property tests, regression runs and fuzz tests now run under both orderings. 63 tests pass.

Not proven: that the list form equals the tree form in general. The paper states it as a conjecture. The 10,000 seed comparison is evidence only.

## M4: Tree store and benchmarks (2026-12-11)

Done.

- `packages/core/src/store/tree.ts`: `TreeStore`, a B-tree whose leaves hold runs of typed characters and whose inner nodes hold two counts per child (all items, visible items). Runs split on a mid-run insert and on a delete, nodes only split. It is now the default store of `Doc`. The public API of `Doc` is unchanged.
- `packages/core/fuzz/checked-store.ts`: a store that forwards every call to the tree and to the linear store and throws on the first difference. `npm run fuzz` uses it by default (`--store linear`, `tree` or `checked`), with a tree of node width 4 and run cap 4 so that every split path runs.
- `packages/core/fuzz/broken-store.ts`: three planted tree bugs, kept out of the library. The fuzzer catches a run that joins across different right origins on seed 0 (RGA) and seed 6 (FugueMax), and stale visible counts and a miscounted inner split on seed 0 for both orderings. With the default node width the last two are missed on 100 seeds, which is why the fuzzer uses width 4 (tested).
- `packages/core/bench/traces/`: `automerge-paper`, `sveltecomponent` and `friendsforever` from josephg/editing-traces, CC BY 4.0, with `ATTRIBUTION.md`.
- `npm test` replays `sveltecomponent` (18,335 transactions, 169,517 ops) through `Doc` on both stores: the text equals the recorded end text, a second document fed the ops ends with the same text and ID sequence, and both stores give the same ID sequence. The tree replay takes about 0.5 s, the linear one 12 to 15 s, so that one test has a 120 s timeout instead of the default 5 s.
- `npm run bench` (`packages/core/bench/replay.ts`), results in `docs/BENCHMARKS.md`. automerge-paper, 259,778 edits, medians of 10 runs after 3 warmup runs:

  | Metric | Linear store (before) | Tree store (after) | Ratio |
  | --- | --- | --- | --- |
  | Local apply | 77,961 ms (3 runs after 1 warmup) | 357 ms | 219x |
  | Remote apply | 13,238 ms | 175 ms | 76x |
  | Load (parse JSON op log, apply) | 13,830 ms | 479 ms | 29x |
  | heapUsed after GC, whole document | 102.3 MB | 79.3 MB | 1.3x |
  | heapUsed after GC, store alone | 47.8 MB | 5.6 MB | 8.5x |

  The linear local apply was run 4 times instead of 13 because one run takes over a minute. It varied between 65 and 101 s over the day. The tree ends with 182,315 items in 13,684 runs, 687 leaves, height 3.
- `npm run fuzz`: seeds 0 to 9999 pass for both orderings on the checked store, with the FugueMax tree oracle on. Measured: RGA 16.6 s, FugueMax 26.0 s, 43 s in total (4 core Intel Xeon at 2.30 GHz, Node 22.23). Every seed ends by comparing the full item sequence of the tree with the linear store's.
- `Doc` keeps its causal frontier keyed by agent instead of by ID string: about a fifth off remote apply time, found by profiling once the store was no longer the bottleneck.
- The linear store now rejects an out of range raw index in `visibleIndexOfRaw` and a repeated ID in `insertAt`. Both were silent before.
- Property tests and regression runs now run on the linear store and on the checked tree. 152 tests pass.

Not proven, not done:

- The tree is tested against the linear store, not proven equal to it. Evidence: 10,000 seeds per ordering, a model test with sessions of up to 1,500 commands, one real trace of 169,517 ops.
- Memory is dominated by the op log, which is still one object per character: about 74 of the 79.3 MB above. Storing the log as runs is future work.
- No tombstone collection and no rebalancing after deletes.
- The benchmark is one machine and one Node version. Neither trace has concurrent inserts at one position, so the cost of the ordering under heavy concurrency is not measured. The published timings of other libraries in `docs/BENCHMARKS.md` are their authors' numbers on other machines.

Next: M5, relay server and browser editor.

## M5: Relay and editor (2026-12-11)

Done:

- Wire protocol in core (`protocol.ts`): `hello`, `welcome`, `ops`, `ack`, `error`, each validated by `decode`. Every message carries the protocol version and the ordering name.
- Relay in `packages/server`: one room per document, causal check on append, fan out to the other connections, op log as JSON Lines with an fsync before each ack. The rules (`relay.ts`) never see a socket and are tested without one.
- Sync client in `packages/client/src/sync.ts`: the same handshake for first load and for reconnect, batching per microtask, retry with backoff, an offline switch.
- Editor page with CodeMirror 6 and a textarea fallback, a status line, a pending count and an offline switch. Compare page (RGA next to FugueMax on the scripted cases) and lab page (step through a fuzz seed).
- `Doc.onChange` reports each applied op as a text change, which is what the editor binding consumes.
- `npm run dev` starts the relay on port 8787 and the pages on port 5173.
- New dependencies, waiting for a yes: `ws` (the relay's WebSocket server) and `vite` (dev server and bundler). CodeMirror 6 was approved before.
- Fixes found while building this, each with a test: change listeners now run after the op is counted in the version, version vectors accept any agent name (including names like `constructor`), and an insert op must carry exactly one code point.

Checked:

- 392 tests pass, including the relay against real WebSocket connections, a sync fuzz test on a simulated network, and the editor binding in Node.
- `npm run fuzz`: 10,000 seeds per ordering still pass.
- By hand from Node against a running `npm run dev`: two sync clients converged, one went offline, both edited, both converged after reconnect, and a third client that joined later loaded the same text. The three pages were served.

Not proven, not done:

- Nothing was opened in a real browser. The CodeMirror view glue, the CSS and the two tab demo are untested by a person or a browser.
- No auth, no Origin check, no heartbeat (a dead connection keeps its agent name until the socket closes), no back pressure, and the `welcome` is one frame.
- The op log only grows. Snapshots arrive in M6.

Next: M6, offline queue, snapshots and presence.

## M6: Offline edits, snapshots and presence (2026-12-11)

Done:

- Offline queue in the client: every local op is written to IndexedDB and removed when the relay confirms it. The next page load puts what is left into its document before the handshake, so an edit made offline survives a reload or a closed tab.
- The sync client now counts and resends ops of any agent the relay lacks, not only its own, and reports what the relay holds on every welcome and ack.
- Snapshots: the relay builds one from the log every 1,000 ops (an interval that grows with the document since "Faster relay under a long run of ops" below) and when the last client leaves, saves it next to the log, and sends it to a client that joins with nothing, together with only the ops logged after it. Items are packed into runs. The log is still complete and still the truth.
- Presence: carets travel as character IDs, the relay passes them on without logging them, a heartbeat and a timeout remove a tab that died, and the CodeMirror editor draws the carets and selections of the other tabs. The page lists who else has the document open.
- Protocol version 2: `welcome` may carry a snapshot, new `presence` message.
- Measured on the automerge-paper trace (one run, 4 core Intel Xeon at 2.30 GHz, Node 22): op log 53.2 MB of JSON, snapshot 1.92 MB, load 545 ms from the log and 255 ms from the snapshot. The table is in `docs/DESIGN.md`.

Checked:

- 495 tests pass (39 files). `npm run fuzz`: 10,000 seeds per ordering still pass (RGA 16.5 s, FugueMax 24.1 s). The sync fuzz test (300 seeds of edits, drops, offline spells, relay restarts and lost logs) passes with snapshots in play. It found one fault on the way: a client that began as a snapshot was refused for good after the relay lost its log. It now waits and retries.
- Acceptance tests run the real relay, sync client and offline queue together in memory: two clients edit while disconnected and converge, a page dies before the ack, a page dies before anything is sent, offline edits survive a reload on top of a snapshot. After each, the relay log holds every op exactly once.
- A relay restarted from its files serves the same document from the snapshot plus the ops logged after it (20 seeds).

Not proven, not done:

- Nothing was opened in a real browser. The IndexedDB adapter, the caret drawing and the page wiring in `main.ts` are untested by a person or a browser. Everything below them is tested in Node.
- A tab killed within milliseconds of a keystroke can lose it: writes to IndexedDB are batched and asynchronous.
- After a reload with no relay, restored edits that depend on relay text are kept but not shown until the relay answers.
- The log is never truncated, and opening a document still reads all of it.
- Still no auth, no Origin check and no back pressure on the relay.
- The stretch goal (eg-walker) was not started.

## Browser tests (2026-12-11)

Done:

- Playwright as a dev dependency (approved by Cris) and seven tests in `e2e/` that drive the real pages in headless Chromium against the relay that `npm run dev` starts.
- CI job `e2e` runs them on every PR and on push to `qa`.

Checked, in CI (Chrome for Testing 160, Ubuntu 24.04), first run, 7 passed in 5.7 s:

- Two tabs converge after plain typing, Backspace, Enter, text inserted in one piece with an emoji, and both tabs typing at once. A third tab that joins late shows the same text.
- A tab draws the caret, the label and the selection of the other tab, keeps the selection on its characters when text is typed before it, and removes caret and name when the other tab closes.
- Four edits typed offline are in IndexedDB, survive a reload, reach the other tab, and leave IndexedDB once the relay confirms them. The page says how many it restored.
- A textarea tab and a CodeMirror tab share a document in both directions, and the CodeMirror tab draws the caret of the textarea tab.
- A wrong `?algorithm=` is reported and no editor starts. `compare.html` and `lab.html` load and step forward and back.
- No page threw an uncaught error in any test.

No fault was found in the pages. This closes the "nothing was opened in a real browser" gap of M6 for Chromium.

A recorded walkthrough (`npm run walkthrough`, also run by the `e2e` job) plays typing, the remote caret, a selection, typing in turns, offline edits and a reload in two frames side by side, about 30 s. CI keeps its video and six pictures for 30 days as the artifact `walkthrough` of the run. It passed in CI, with checks that the editor, the caret, the selection, the offline status and the restore notice are on screen when they are shown.

Not proven, not done:

- The tests were not run on the machine that wrote them, only in CI. They were not checked by breaking a feature to see the test fail.
- Only Chromium. Firefox and Safari are not tested.
- How things look is not judged: colors, where the caret label sits, layout on a small screen.
- "Offline" is the page's own button. A sleeping laptop and a killed tab are not tested in a browser. (A dropped connection is tested since "Wider browser tests" below.)
- The arrow keys beyond one caret move are not tested. (The undo keys and a paste from the real clipboard are tested since "Wider browser tests" below.)
- Nobody has tried the pages by hand yet.
- The walkthrough video was not watched by its author: the machine that wrote it cannot download CI artifacts. Its checks passed, but nobody has confirmed that it reads well.
- The walkthrough shows two frames in one window, not two real tabs, and plays "typing at once" as alternating keys.

## Cleanup (2026-12-11)

Asked: find code that is redundant, duplicated or dead, and remove it without changing behaviour.

Measured first, on `qa` (6,330 lines of source, fuzz and benchmark code):

- Unused code: none. `tsc --noUnusedLocals --noUnusedParameters` reports nothing in core, client or server, and every export is imported by source or by a test.
- Repeated code: 8 runs of five equal lines in source, in five places, and 1 run of eight equal lines in tests. The five places: the two editor bindings, the step buttons of the two comparison pages, and three places in `fuzz/` where a broken ordering or a broken store copies real code on purpose, so the fuzzer has something to catch.
- So the code is not mostly redundant. What was removed is small.

Done:

- One function, `applyEdit`, writes an editor edit into the document. The CodeMirror binding and the textarea binding each had their own copy.
- The two binding tests share one `exchange` helper.
- `watchPending` is removed (48 lines and its 121 lines of tests). It read the pending count a second time because `Doc` once told its listeners about an op before counting it. `Doc` tells them last now, so the sync client's own report is right.
- The relay sends to "everyone else in the room" through one method for ops and for presence.

Two faults found on the way, both fixed with a test that fails on `qa`:

- A paste of more than about 120,000 characters threw "Maximum call stack size exceeded" in both bindings, after the document had taken the text, so editor and document no longer matched. Cause: `ops.push(...doc.insert(...))` passes one argument per character. Before: 150,000 and 300,000 characters fail. After: 150,000 ops in 273 ms, 300,000 in 642 ms, same text on both sides (one run each, on the machine that wrote the fix).
- After a reload with edits restored from the offline queue, the line under the editor kept saying "4 local ops not acknowledged yet." once the relay had them, until the next edit. Cause: the sync client only reports a changed count, and it started from 0 with the restored ops already in the document. It now reports once at start.

After the cleanup the same scan finds the step buttons and the three `fuzz/` places, nothing else.

Checked: `npm run typecheck` passes. `npm test`: 38 files, 497 tests pass (`qa`: 39 files, 495 tests; one test file left with the helper, new tests cover the two faults and the shared function). The browser test of offline edits now also reads the pending line.

Not proven, not done:

- The repeated step buttons of `compare.html` and `lab.html` (four listeners and one key handler each) are left as they are: sharing them saves about ten lines and the browser tests only step forward and back.
- The large paste is tested through the binding with a made transaction, not through a real clipboard in a browser. (Tested in a browser since "Wider browser tests" below.)
- The paste timings are single runs, not a benchmark.
- `Op.pos` is not read by any code today. It stays, because the event graph walker in the stretch goal needs it (see DESIGN.md).

## Faster out of order delivery (2026-12-11)

Asked: measure, then make the slow paths fast, with before and after numbers.

Measured first: `Doc` rescanned its whole buffer after every applied op, so n ops that arrive early cost O(n²). 20,000 ops received backwards took 2,961 ms against 12 ms in order.

Done:

- The buffer is indexed by what each op waits for (DESIGN.md, "The buffer is indexed by what each op waits for"). No change to what `Doc.apply` accepts, returns or reports.
- `npm run bench:order` measures in order, reversed and shuffled delivery. Its commit comes before the change, so the old numbers can be reproduced.

Numbers (median of 5, ms, full tables in BENCHMARKS.md):

| Ops | Reversed before | Reversed after | Shuffled before | Shuffled after |
| --- | --- | --- | --- | --- |
| 5,000 | 176 | 9 | 196 | 9 |
| 20,000 | 2,961 | 32 | 4,651 | 42 |
| 80,000 | 43,875 (one run) | 194 | not run | 277 |

Checked: `npm run typecheck` passes. `npm test`: 38 files, 501 tests pass, four of them new (two ways an op can wait for two things, a second copy of a buffered op, 30,000 ops received backwards). `npm run fuzz`: 10,000 seeds pass for each ordering, and the fuzzer delivers out of order and with duplicates. Remote apply in causal order on automerge-paper is unchanged within noise (288 ms before, 297 and 274 ms after).

Not proven, not done:

- The order in which ops that become ready at the same moment are applied has changed. Any such order is causal and all replicas converge (the fuzzer compares text and item IDs), but `allOps()` of a replica that received ops out of order can list them in another causal order than before.
- A client of the relay rarely buffers at all, because the relay sends ops in causal order. This removes a worst case. It does not speed up a normal session.
- The old code was timed once at 80,000 ops, not five times.

## Faster editor binding on large documents (2026-12-11)

Measured first: the CodeMirror binding found every position by scanning the editor text from its start. That is one scan per remote op, per typed character and per caret move. 2,000 remote inserts into 400,000 characters took 2,993 ms.

Done:

- When the editor's length in UTF-16 units equals the document's length in code points, the text has no surrogate pair, and an index is an offset. The binding, the caret drawing and the selection report then read no text (DESIGN.md, "Positions are converted without reading the text when it holds no surrogate pair").
- `npm run bench:editor` measures remote inserts and typing at three document sizes, with and without an emoji. Its commit comes before the change.

Numbers (2,000 ops, ms, median of 3, full tables in BENCHMARKS.md):

| Characters | Remote before | Remote after | Typed before | Typed after |
| --- | --- | --- | --- | --- |
| 20,000 | 208 | 13 | 218 | 18 |
| 100,000 | 833 | 11 | 934 | 16 |
| 400,000 | 2,993 | 13 | 3,502 | 17 |

Checked: `npm run typecheck` passes. `npm test`: 38 files, 512 tests pass, eleven of them new. The new tests compare the fast answers with the scan for texts with and without pairs, run two bound editors under random edits with no two-unit character, and check with a spy that a bound editor without such a character does not scan its text. That last test fails when the count handed to the fast path is off by one in either direction (tried by hand, three variants).

Not proven, not done:

- A text with at least one emoji, or any other character outside the basic plane, is as slow as before. The fix (a sorted list of pair positions) is described in DESIGN.md and not built.
- Measured without a view. Nothing here shows how a browser feels with 400,000 characters.
- The textarea binding is unchanged. It rewrites the whole textarea value on every remote op, so it stays O(document) per op by design.

## Wider browser tests (2026-12-11)

Asked: widen the tests (undo, paste, a real dropped connection) and keep the README and these notes true to the code.

Done, five new browser tests (12 in all):

- A dropped connection. One tab reaches the relay through a small TCP proxy that the test can cut and restore (`e2e/link.ts`). While it is cut, the tab says it is connecting, shows after 2.5 s that the relay does not answer, keeps its four typed ops in IndexedDB, and the other tab no longer lists it. After the restore it is live again within 20 s, both tabs hold both edits, and IndexedDB is empty.
- Delete, Backspace over a selection, typing over a selection, and Backspace on an emoji make the same edits in the other tab.
- The undo and redo keys change nothing, in the CodeMirror editor and in the textarea editor. Checked after every key.
- Text written to the real clipboard is pasted, cut and pasted again, and the other tab follows.
- A paste of 129,999 characters (1,625 lines) from the clipboard reaches the relay and a replica outside the browser whole, the other tab draws its first and its last line, and a character typed afterwards arrives.

A replica that runs in Node with the client's own sync code (`e2e/replica.ts`) reads the relay's document in these tests, so a large text is compared as a string and not read back out of an editor that only draws what is on screen.

Found by these tests:

- "No undo" was not true in Chromium. With "hello" typed in one tab and " world" in the other, Ctrl+Z turned the text into "hell world" in both tabs and Ctrl+Shift+Z put the "o" back. The browser ran its own undo. Both editors now cancel it (DESIGN.md, "The undo keys do nothing"). The first version of the test compared the text only at the end and passed, so it was changed to check after every key.
- The large paste needs about 10 s to reach the relay and come back (10,466 ms and 9,254 ms in two CI runs). The same insert takes 0.4 s in a document outside the browser. A profile of the relay shows the time goes into rebuilding its snapshot every 1,000 ops. Not changed here. It is the subject of the next section.

Checked: `npm run typecheck` passes. `npm test`: 38 files, 512 tests pass. In CI (Chrome for Testing 160): 12 browser tests passed in 25.9 s and the walkthrough passed. The run before the undo keys were cancelled printed the "hell world" lines above. The run after it passed the checks after every key.

Not proven, not done:

- Still only Chromium. The two clipboard tests skip any other browser. Firefox and WebKit were not added.
- There is no undo. Building one on the CRDT (undo only your own ops, as new ops) is a feature of its own and was not started.
- The proxy closes the connection, as a relay that stops or a route that resets does. A link that goes silent without closing, a sleeping laptop and a killed tab are not tested, and the sync client has no timer that would notice a silent link.
- The dropped connection test was not run with the retry code broken to see it fail.
- The paste time is one number per CI run on a shared runner, not a benchmark.

## Faster relay under a long run of ops (2026-12-11)

Found by the large paste in the browser tests: 129,999 pasted characters needed about 10 s to pass the relay.

Measured first: `npm run bench:relay` (its commit comes before the change). The relay rebuilt and saved its snapshot every 1,000 logged ops, and each build costs time in proportion to the document. 320,000 ops took 28.4 s with snapshots and 1.2 s without.

Done:

- The next snapshot waits until the ops logged since the last one number at least 1,000 and at least half of what that snapshot covers (DESIGN.md, "When one is taken", with the five options that were weighed).
- A client that joins with nothing brings the snapshot up to date first when 1,000 or more ops are loose, so a welcome carries fewer than 1,000 loose ops, as before.

Numbers (median of 3, ms, full tables in BENCHMARKS.md):

| Ops | Run before | Run after | No snapshots | Join afterwards, before | Join afterwards, after |
| --- | --- | --- | --- | --- | --- |
| 20,000 | 182 | 111 | 80 | below 1 | 10 |
| 80,000 | 1,677 | 389 | 322 | below 1 | 50 |
| 320,000 | 28,385 | 1,975 | 1,278 | 1 | 308 |

Checked: `npm run typecheck` passes. `npm test`: 38 files, 515 tests pass, three of them new: the rule at its edges, the number of snapshots during runs of 2,000 and 8,000 ops (fewer than 20, where a fixed interval of 10 takes 200 and 800), and a join in the middle of a run (one build, no loose ops, then 49 loose ops without a build, then a build at 50). Each new test fails when the rule is broken: with the fixed interval back, without the build at a join, with that build one op late, and with a growth of 0.2 (tried by hand). The older relay tests pass unchanged, among them the restart test and the one that expects fewer loose ops than the interval.

Not proven, not done:

- The cost moved, it did not vanish: the first join with nothing after a long run waits for one build (0.3 s after 320,000 ops), and that build blocks the relay for every document, as each snapshot did before.
- A snapshot that cannot be saved is still rebuilt with every batch of ops. Not changed.
- With no snapshots at all the relay takes a 320,000 op paste at about 250,000 ops per second. Where that remaining time goes was not profiled.
- Measured with one sender and one paste. Scattered edits from several clients were not measured.

## One redraw per message in the editor (2026-12-13)

The question left open on 2026-12-11: after the relay got faster (PR 14), the large paste in the browser tests reached the relay sooner, and the other tab showed its end later than before.

Measured first, from the CI logs of three runs with PR 14 in them (129,999 characters, Chromium, a shared runner):

| Commit | At the relay and back, ms | End drawn in the other tab, ms |
| --- | --- | --- |
| `0bbef58` (PR 14) | 6,011 | 12,922 |
| `387b756` (PR 15) | 5,567 | 9,320 |
| `06104ec` (`qa`) | 5,445 | 9,149 |

Before PR 14 the relay was the slow part and the two times were 75 ms apart (10,404 and 10,479 ms). So the other tab needs about 9 s or more for this paste whatever the relay does. Read in the code: the binding gave the editor one transaction per remote op, 130,000 for this paste, and a view redraws once per transaction. The sender was read too: the offline queue already stores the ops of one tick with one call, so nothing was changed there.

Done:

- `Doc.onSettled` tells its listeners once at the end of every call that changed the visible text.
- The CodeMirror binding collects the changes of one call and gives the editor one transaction when the call ends (DESIGN.md, "One transaction per call on the `Doc`, not per op", with the three options that were weighed). The sync client hands each message of up to 500 ops to one call, so the paste is 260 transactions.
- The selection is mapped change by change, so the caret ends where it did with one transaction per op.
- `npm run bench:editor` prints a second table for the paste as the other tab receives it. Its commit comes before the change.

Numbers:

| Large paste in CI, Chromium | At the relay and back, ms | End drawn in the other tab, ms | The other tab trails by, ms |
| --- | --- | --- | --- |
| Before, three runs | 5,445 to 6,011 | 9,149 to 12,922 | 3,704 to 6,911 |
| After, `e29aaa3` | 5,049 | 5,105 | 56 |

In Node with no view the time is the same before and after (415 and 516 ms before, 433 and 488 ms after), because there a transaction costs almost nothing. The count is what changed: 130,000 transactions before, 260 after. Single ops that arrive alone cost what they did (8, 8 and 12 ms for 2,000 remote inserts into 20,000, 100,000 and 400,000 characters).

Checked: `npm run typecheck` passes. `npm test`: 38 files, 526 tests pass, eleven of them new. Six are on the new signal: once per call, nothing for a call that leaves the text as it was, told with no change listener attached, once for a snapshot with the ops it releases, still told when a change listener throws, and a listener that edits. Five are on the binding: the ops of one call are one transaction, a call that changes nothing gives the editor nothing, the binding stops when the editor text changes under it, and a run of 40 seeds per ordering compares text and selection after one call with the same ops given one by one. That last test fails when the binding leaves the selection to CodeMirror (tried by hand).

Not proven, not done:

- The paste times are one sample per CI run on a shared runner, not a benchmark.
- The after row is one run. The way through the sender and the relay, about 5 s for this paste, is now the whole wait and was not looked at here.
- The textarea editor is unchanged. It still rewrites its whole value for every remote op.
- A text with an emoji still scans for every offset: the paste takes 22 s in the benchmark with one emoji in the text, before and after.
- Several messages that arrive in one tick are still one transaction each. Joining them would need the editor to lag the document (option C in DESIGN.md).

## One write per message in the textarea editor (2026-12-13)

The textarea editor set the whole value of its textarea once for every remote op. A browser lays the whole text out again each time the value is set, so a message of 500 ops did that 500 times.

Done: the textarea binding now keeps the text and the selection in memory while the changes of one call on the `Doc` arrive, and writes them to the textarea once when `Doc.onSettled` fires. The selection is still mapped change by change, so it ends where it did before.

Checked: `npm run typecheck` passes. `npm test`: 38 files, 529 tests pass, three of them new: the ops of one call are one write, a call that leaves the text as it was writes nothing, and a run of 40 seeds compares text and selection after one call with the same ops given one by one. All three fail on the code before the change (tried by hand).

Not proven, not done:

- No time was measured. The textarea host has no stand in for the browser's layout in Node, and the large paste test in CI uses the CodeMirror editor. What is proven is the count: one write per call where it was one per op.
- Nobody tried the textarea page by hand after the change. The browser tests of that page in CI are the only check in a browser.

## Text with emoji as fast as text without (2026-12-13)

One emoji anywhere in the text made the editor binding read the text from its start for every op, to turn a character position into an editor offset. A paste of 130,000 characters into such a text took 22 s in the benchmark.

Done:

- `text/pairs.ts`: a sorted list of where the two-unit characters sit. The offset of a character is its position plus the pairs before it, found by binary search.
- The binding keeps one list for the editor text and passes every local and remote change through it. Carets of other people and the reported selection use it too.
- After every change the binding checks that the editor length equals the document length plus the number of pairs. The check costs nothing and stops the binding if the list ever falls out of step.
- The shortcut for texts with no pair (compare the two lengths) is gone: an empty list does the same job.
- `npm run bench:editor` prints a third table for the hard case, many emoji with edits in the middle. Its commit comes before the change.

Numbers (`docs/BENCHMARKS.md`, "Text with emoji, after the pair list"): 2,000 remote inserts into 400,000 characters with one emoji went from 2,849 ms to 9 ms. The paste with one emoji went from 21,985 ms to 422 ms. With 1,250 emoji and edits in the middle, 390 ms went to 10 ms.

Checked: `npm run typecheck` passes. `npm test`: 39 files, 541 tests pass, twelve of them new, all on the list: against a scan for fixed texts, the offset between the halves of a pair, edits before, between, on and after pairs, a paste of 200,000 emoji, and 60 seeds of random edits compared with a scan at every position. The binding test that used to prove the scan comes back with an emoji now proves it does not. With the list update for a remote delete broken by hand, 8 binding tests fail, and the error they show is the one of the new check.

Not proven, not done:

- A text with several hundred thousand emoji, edited near its start, was not measured. Each edit shifts every pair after it.
- No browser number. The large paste test in CI has no emoji in its text.
- The textarea editor still reads its text from the start for every remote op. It is the fallback editor and was left alone.

## Undo and redo in the core (2026-12-21)

Brief B11, the first of phase 1. The logic for FR11 with no keys yet: nothing changes for a person until B12.

- `packages/core/src/undo.ts`: `UndoManager` wraps one `Doc`. `record(ops, removed)` takes one local action, `undo()` and `redo()` make new ops by ID and return them. At most 500 actions are kept.
- `Doc.isVisible(id)` is new. `SimNetwork.send` is public now, so a test can queue ops it made itself.
- Found while testing: a character that undo brings back has a new ID, and older entries of the list still named the old one. The list now replaces the old ID when the character comes back (`docs/DESIGN.md`, "Undo").
- `npm run bench:undo` is new.

Numbers (`docs/BENCHMARKS.md`, "Undo and redo"): undo of a 10,000 character paste took 10.2 to 10.8 ms in three runs, under the 16 ms of NFR12. The editing traces did not change.

Checked: `npm run build` and `npm run typecheck` pass. `npm test`: 40 files, 567 tests pass, 26 of them new. `npm run fuzz`: 10,000 seeds pass for both orderings. `npm run bench` ran to the end.

Not proven, not done:

- No editor calls it. The keys, the grouping of typed characters and the time in a browser are B12.
- With other replicas editing, where text comes back is a choice, not a proof: after the nearest visible character to its left. The tests check that replicas converge and that undo only touches its own characters, not that the place is the one a person expects in every case.
- Undo of a cut of 10,000 characters took 12.3 to 12.9 ms, close to one frame on this machine. At 50,000 characters undo is over a frame, as the plain paste is.
- Also in this PR, docs only: Cris's answer on what "file sharing" means is in `docs/SYSTEM-DESIGN.md`, sections 2, 8.3 and 9.

## Load test with 10, 50 and 100 people (2026-12-21)

Brief B27. It changes no shipped code. `npm run bench:load` starts the real relay in one process and 10, 50 or 100 real clients in a second one, and measures how long an edit takes to reach the others.

Numbers (`docs/BENCHMARKS.md`, "Load"), seven runs on two virtual machines: with 100 people and 10 typing, p95 from typed to applied at another client was between 3.0 and 5.5 ms, and the relay used between a tenth and a sixth of one core. NFR23 holds there, so B30, B31 and B32 are not asked for by this test. Every client ended with the same text in every case.

Found on the way: an op lists one causal parent per person typing at the same time, so it grows from about 229 bytes with 1 person typing to about 2,700 when 100 type at the very same time. Recorded in `docs/SYSTEM-DESIGN.md`, 6.10, row 5, for B8.

Fixed after Cris ran it, three times. Each time it was the worst case and the script, not the relay.

1. On his machine the first version printed FAILED. The script gave up 60 s after the typing stopped, while the clients were still applying a backlog. It now waits until every client holds every op, says how long that took, and names the check that failed. Typing also keeps its rate when a timer is late.
2. His run of that version ended with Node's "heap out of memory" at about 4 GB (2026-12-22). The test program holds all 100 copies of the document, and with 100 typing at once one op takes about 5,100 bytes in each copy, against about 456 with one person typing (measured). A worst case of 70 s needs up to about 18 GB. The script now types only as long as a case fits in half of the heap limit (the worst case: 2 s of warm up and 6 s measured at a 4 GB limit), stops with a clear line instead of an abort if a case still passes 85% of the limit or the relay process ends, and prints the memory of the test program and of the relay per case.

3. His third run passed on his Mac (Apple M5): p95 of 11.1 ms with 100 people and 10 typing, all texts the same. Its last row was wrong: the relay showed 0 CPU, and 54,815 characters were typed where about 4,000 were planned. The script kept typing while it waited for the relay's numbers, and on his Mac the relay was behind and answered about 100 s late. Now the typing stops first, a late relay gets "not measured", and the note says which side fell behind. His run also gave the first number for the relay with all 100 typing: about 195 ops a second on his Mac, likely held back by one disk sync per message (B32 would be the fix).

Found while checking the relay for the same problem: it keeps without limit what a client has not read, about one byte per byte (measured with a client that joined and then read nothing: 99 MB more for 101 MB unread). No brief covers it. Noted at B14 as open.

Checked: `npm run build` and `npm run typecheck` pass. `npm test`: 40 files, 567 tests pass, none new, since this brief adds a script and no tests. `npm run bench:load` ran to the end three times under a 4,144 MB heap limit and exited 0, the third time with the script as it is now. A copy with every disk sync made 4 ms slower did not end within 10 minutes before the last fix and ended in 38 s after it, with every delivery timed and the same text. A copy with the shortening off and a 648 MB limit stopped at 560 MB with a FAILED line and exit 1, no abort. Killing the relay during a run gave a FAILED line that says the relay ended. Earlier: a copy of the script with clients held 24 to 40 s behind failed with a 1 s wait and passed with the full wait, with every delivery timed and the same text everywhere.

Not proven, not done:

- The script as it is now was not run on Cris's machine. His third run was one version earlier. Its first three rows stand, its last row does not. The crash itself was not reproduced here: this machine never filled 4 GB, because it types in bursts and its ops stay small. The cause rests on the measured cost per op and on his output.
- The worst case now lasts a few seconds and says little about the relay. The process that plays the clients falls behind first.
- The relay's limit for slow clients is not built. That is a change to the relay and not part of this brief.
- One machine, loopback, no browser, inserts only, one document, a data center disk. Nothing here is a number for the internet or for Cris's Mac.
- The relay's ceiling was not found. At 100 people and 10 typing it had most of a core left.

## Undo and redo keys in both editors (2026-12-22)

Brief B12. Ctrl+Z (Cmd+Z on a Mac) takes back your own last action, Ctrl+Shift+Z or Ctrl+Y puts it back, in the CodeMirror editor and in the textarea. What another tab typed is never taken back. This completes FR11.

What was built:

- `packages/client/src/history.ts`: decides what one undo step is, and reads the keys. Fast typing is one step, a pause of 500 ms or a caret move starts a new one, and text typed through an input method is one step.
- Both bindings report each local edit with the text it deleted. Both editors run undo and redo on the keys and on the browser's menu undo, and put the caret where the change was.
- The browser test "the undo and redo keys change nothing" is replaced by three tests.

Checked: `npm run build` and `npm run typecheck` pass. `npm test`: 42 files, 593 tests pass, 26 of them new. `npm run fuzz` passes 10,000 seeds for both orderings.

Not proven, not done:

- The three browser tests were not run here: this machine has no browser. CI runs them.
- No test drives a real input method (Vietnamese, Japanese, Chinese). The logic for it is tested by feeding the steps a composition makes.
- Chromium only. Firefox and Safari are not tested.
- The undo list is lost on reload, and there is no undo button. Both are out of scope of the brief.

## `npm run dev` picks a free port (2026-12-22)

Not a brief. On Cris's Mac `npm run dev` stopped because another program had port 5173. The script now checks both ports first, moves to the next free one, tells the pages where the relay is, and prints the address to open.

Checked: `npm test`: 43 files, 598 tests pass, 5 of them new. Run here with both ports taken by other listeners: the relay moved to 8788, the pages to 5174, the page answered and was given relay port 8788. Run with both ports free: 5173 and 8787 as before. The built pages hold no trace of the setting and use 8787.

Not checked: on a Mac. The check connects over the loopback address, which works the same on every system as far as I know, but it was only run on Linux.

## The product build holds only the editor (2026-12-22)

Not a brief. Cris's rule: the comparison page and the fault lab are for his own understanding and do not ship. `npm run build:client` now builds the editor page alone, without the menu that linked to the other two, and the built editor runs FugueMax only. `npm run dev` is unchanged.

Checked: `npm test`: 44 files, 603 tests pass, 5 of them new. A product build made here holds `index.html`, one script and one style sheet. The words "compare.html", "lab.html" and "Fault lab" are not in it, and the build setting that switches RGA off reads as product in the built script.

Not checked: the built page in a browser. There is no browser here, and the browser tests on GitHub run against `npm run dev`, not against the product build.

## A title for each document, B24 (2026-12-22)

A document has a title apart from its ID. Anyone in the document can rename it in the field above the editor, every tab shows the new title at once, and no link changes. The relay keeps the title in `<data>/<doc>.meta.json` and puts it in the welcome. Protocol version 3.

Checked: `npm run build`, `npm run typecheck`, `npm test` (44 files, 640 tests pass, 42 of them new), `npm run fuzz` (10,000 seeds for each ordering). The new tests cover: the title rule, a record read back the same after a reopen, a torn temporary file and a failed save leaving the old record, a rename reaching the sender and the others, refused titles saving nothing, a later joiner and a new relay on the same data getting the title, and the same over real sockets with a restart.

Not checked here: the page in a browser. The new browser test (rename in one tab, shown in the other, kept across a reload, no address changed, markup shown as text) runs only on GitHub. No test types a title through a real input method. Chromium only.

## The product editor page without its developer tools (2026-12-22)

Not a brief. Follows Cris's rule that users see the text editor and nothing made for study. The built editor page no longer holds the line that explains the CRDT, the "Go offline" switch, the box of facts, or the hints under the editor. `npm run dev` shows all of them as before.

Checked: `npm test`: 45 files, 647 tests pass, 2 of them new. A product build made here: the built page holds the title field, the status, the list of people and the editor, and none of the words "offline", "fact-", "CRDT".

Not checked: the built page in a browser. The browser tests on GitHub run against `npm run dev`.

## A start page with the documents on this device, B25 (2026-12-22)

Opening Dipper with no `?doc=` now shows the documents opened in this browser, newest first, each with its title, its ID and when it was last opened, plus a New document button. A row can be taken off the list, which deletes nothing. The list is kept in the browser, so the page works with the relay stopped. A missing `?doc=` no longer opens `demo`.

Checked: `npm run build`, `npm run typecheck`, `npm test` (46 files, 663 tests pass, 16 of them new). The new tests cover: three opens give three rows newest first, a second open moves a row to the top and makes no second row, a rename updates the row, 1,000 new IDs are all different and are valid document names, and a stored row can only link to this site.

Not checked here: anything in a browser. The storage code (IndexedDB) and the start page itself are covered only by the new browser test, which runs on GitHub in Chromium. The start page with the relay stopped was not tried by hand.

## Delete a document, and bring one back, B26 (2026-12-22)

A document can now be deleted for everyone: "Delete document" above the editor, or "Delete for everyone" on its row of the start page. The page asks first, and the question names the title and the ID. After that every open tab says the document was deleted, and its address opens it for nobody. Nothing is removed from disk: the relay only writes the time into the document's record. `node scripts/restore-doc.mjs <id>` on the relay's machine brings it back with the same text and title, and the relay can stay running. A tab that was offline keeps its unsent edits, and they are sent after a restore. The protocol version is now 4 (a new message `delete`, a new error code `gone`). Notes: `docs/DESIGN.md`, "Deleting a document". How to use it: `README.md`, "Delete a document, and bring one back".

Checked: `npm run build`, `npm run typecheck`, `npm test` (47 files, 693 tests pass, 30 of them new), `npm run fuzz` (10,000 seeds for each ordering). The restore script was run by hand on a temporary folder: no ID, an ID with no record, a deleted document, and a document that is not deleted. The relay tests and the first client tests were written before the code and failed first. The tests for the restore function, for the start page's delete and for the texts were written together with their code.

Not checked here: anything in a browser. The two Delete buttons, the question, the notice in the other tab and the return to the start page are covered only by the new browser test, which runs on GitHub in Chromium. Not tried: a delete from the start page of a very large document, where the page first receives the whole document.

## A link that goes silent is noticed, B2 (2026-12-22)

A connection can stop carrying data without closing, for example when a laptop sleeps or Wi-Fi drops. The page used to keep saying Live while edits piled up unsent. Now the page asks the relay "are you there" every 15 seconds, and when nothing at all arrived for 30 seconds it closes the connection and connects again. A hidden tab and a laptop that just woke up are not judged on their silence: the page asks at once and gives the relay 30 seconds to answer. A tab left open from an older version of Dipper no longer retries for ever: it stops and says to reload. The protocol version is now 5 (new messages `ping` and `pong`). Notes: `docs/DESIGN.md`, "A link that goes silent".

Checked: `npm run build`, `npm run typecheck`, `npm test` (47 files, 712 tests pass, 19 of them new), `npm run fuzz` (10,000 seeds for each ordering). The new client tests move a clock by hand. Two more run against the real relay with real time and short limits (ping every 10 ms, give up after 30 ms). The tests were written before the code and failed first, except those two.

Not checked here: anything in a browser. A real silent link (sleep, dropped Wi-Fi), a hidden tab in Chrome and a tab from the older version were not tried by hand. The 15 and 30 second limits themselves ran only on a clock the tests move.

## A snapshot that failed to save waits before the next try, B1 (2026-12-22)

When the relay cannot save a snapshot, for example on a full disk, it used to build the whole document again with every batch of edits and fail again each time. That made a full disk slow the relay down more the larger the document was. Now a failure starts a wait: the next try comes after 1,000 more logged edits, then 2,000, then 4,000, doubling up to 64,000. A snapshot that works resets the wait. Nothing changes for a person using Dipper while the disk is fine. Notes: `docs/DESIGN.md`, M6, "When one fails".

Checked: `npm run build`, `npm run typecheck`, `npm test` (47 files, 716 tests pass, 4 of them new), `npm run fuzz` (10,000 seeds for each ordering). The three tests on the relay were written before the code and failed first: 20 tries became 5. `npm run bench:relay` was run twice before and twice after. For 320,000 ops: 1,536 and 1,384 ms before, 1,555 and 1,581 ms after. The runs on this machine differ by 10 to 30 percent from one to the next, so no difference can be read from them. The change adds one comparison of two numbers each time a snapshot is considered.

Not checked here: a disk that is really full. The tests use a store that refuses to save.

## A code map, and a test for which package may import which, B33 (2026-12-22)

Nothing changes for a person using Dipper. `docs/CODE-MAP.md` is one page for someone new to the code: the three packages and what each owns, the interfaces between them, where the code of each requirement is, the path of one keystroke through the files, and for each core algorithm where its note in `docs/DESIGN.md` is. Three new tests read the import lines of every source file. The core may import only its own files. The server may not import the client, and the client may not import the server. The brief asked for the first two tests. The third, for the client, was added because it is the same few lines.

What the compiler already catches, tried before the tests were written: a line `import '@dipper/server'` in a core file passes `npm run build` and `npm run typecheck`. An import of a name from `'@dipper/server'` fails, but only because the server package has no entry file today. A relative import of a server file fails `npm run build` and passes `npm run typecheck`. So the compiler does not guard the rule, and the tests do.

Checked: `npm run build`, `npm run typecheck`, `npm test` (50 files, 728 tests pass, 12 of them new). The tests were made to fail on purpose, in changes that were thrown away: `import '@dipper/server'` in `packages/core/src/id.ts`, a relative import of the relay in the same file, and an import of the client in `packages/server/src/relay.ts`, by name and by relative path. Each failed with the file and the line. The number of imports the search finds was compared with a plain text search: 85 against 86 in the core (the one extra is a word in a comment), 26 and 26 in the server, 105 and 105 in the client.

Found while writing the map: four of the nine core algorithms have a note in `docs/DESIGN.md` with all three parts (guarantee, cost, test). Five lack one or two of them: the buffer for early ops, RGA, the linear store, snapshot runs and carets. The map lists which part is missing. The notes were not written here, since the brief asks only to name them.

Not checked here: `npm run fuzz` was not run again, because no file under `src` changed. The search for imports reads line by line, so an import written across lines in an unusual way, or one inside a text that spans lines, could be missed or miscounted. The tests read `src` only. Test files are not covered, and the server's tests import the client on purpose, to run a real client against the relay.

## How long a key takes to show, measured in a browser, B10 (2026-12-22)

Nothing changes for a person using Dipper. `npm run e2e:latency` is a new command. It opens the editor twice in Chromium, types 200 keys into one of them and prints three times: from a key to the next frame of the same tab, the script the page runs for one key, and from a key to the character in the other tab. It does this on an empty document and on one of 100,000 characters that the tabs load from a snapshot. It is not part of `npm run e2e` or of the checks on GitHub, because times depend on the machine.

Checked: `npm run build`, `npm run typecheck`, `npm test` (50 files, 728 tests pass, none new: the new test is a browser test). The session that wrote the test has no browser. So one commit on the branch made the `e2e` check on GitHub run the new test twice, and a later commit took that out again. It passed four times in two rounds. The numbers of the last round are in `docs/BENCHMARKS.md`, "Typing": script for one key about 1 ms, no key missed its next frame, the other tab had the character within 21 ms at p95. The part of the test that needs no browser (make the large document, get a snapshot back) was also run by hand against a local relay.

Changed after the first round: the second time was first taken with a message the page sends to itself. It read 3 ms at p50 and 16 ms at p95, because the browser delivers such a message after it has drawn the frame. It is now taken between the `input` event on its way down and on its way back up, which holds only the page's own handlers.

Not checked here: the test on a person's computer. Cris's Mac has not run it yet, so `docs/BENCHMARKS.md` holds numbers from a shared GitHub machine only. Nothing was measured over a real network. Each run leaves one document of about 24 MB in the relay's data folder (a temporary folder when no `npm run dev` is running).

Fixed after the first run on Cris's Mac (2026-12-22): the run failed there, because the browser tests used whatever program answered on port 5173, and on that Mac it is another program. The tests now pick two free ports and start their own relay and pages (`docs/DESIGN.md`, "The browser tests pick their own ports"). Checked here without a browser: with a stand-in program on ports 5173 and 8787 the old setup gave the other program's page, and the new setup started Dipper on 5174 and 8788 and reached both. Not checked here: the rerun on the Mac.

Run on Cris's Mac after the fix (2026-12-22, Apple M5, by Cris): both cases passed. Script for one key 1.6 and 1.7 ms at p95, no key missed its next frame, the other tab had the character within 8.8 and 9.3 ms at p95. The numbers are in `docs/BENCHMARKS.md`, "Typing". That is one run. Which ports that run used is not known here: the lines that show them were not in the output that was pasted.

## What the text of deleted characters costs, B7 (2026-12-22)

First brief of phase 2. Nothing changes for a person using Dipper: this is a measurement, and no shipped code changed. A deleted character must stay in the document as a marker, because a late edit may still point at it. The question was whether Dipper should at least throw away its text (option B in `docs/SYSTEM-DESIGN.md`, section 6.4). `npm run bench:tombstones` answers it on the two editing traces.

Result: it pays little. On the trace with the most deletes (automerge-paper, 42.5 percent of all characters are deleted) the snapshot would get 4.3 percent smaller and the text structure in memory 1.3 MB smaller, which is under 2 percent of what a tab holds for that document. On the other trace it saves next to nothing. Building it would need a new snapshot format. Recommendation in `docs/BENCHMARKS.md`: do not build it now. Cris decides.

Also found: every page load that edits adds 20 bytes to the first message a client sends. The relay refuses messages over 1 MiB, so after about 52,000 such page loads a client that already holds the document can no longer join. Tried by hand against a local relay: 49,000 pass, 53,000 are refused. No fix is planned, and it is written down in `docs/SYSTEM-DESIGN.md`, section 6.10.

Checked: `npm run build`, `npm run typecheck`, `npm test`. The script ran three times: it ends with code 0 in about 10 seconds, and every count and byte size is the same each time. The heap numbers moved by about 0.02 MB. The replay of the trace with two agents moved from `bench/replay.ts` into `bench/trace.ts` so both scripts use it. `npm run bench` was not run in full again after that move (it takes 13 minutes). One short run of it on the trace with two agents worked and gave the same 23,720 items in 2,673 runs as before.

A mistake caught on the way: the first two versions of the heap measurement reported that the store shrank to nothing. Both measured a store that was being freed at that moment. The numbers above come from a version that builds a fresh store for every sample, and they match a separate check by hand (4.94 MB to 3.72 MB on a store kept by the document).

Not checked here: any machine but this one. The size of a snapshot from the product, where agent IDs are longer than in the traces.

## The relay can open a document from its snapshot, B3 (2026-12-22)

Nothing changes for a person using Dipper. This is the first step toward cutting old history out of the log (B5), and it is switched off until then.

To check a new edit, the relay must know for every logged op whether it added a character or deleted one. Until now it found that out by reading the whole log each time it opened a document. It can now also work it out from the snapshot plus the ops logged after it: every character that was ever added is still in the snapshot, also when it was deleted later, so an op with a character in the snapshot added one, and any other op was a delete. Notes in `docs/DESIGN.md`, "The relay's flags from a snapshot".

The relay falls back to reading the whole log when there is no snapshot, or when the snapshot does not fit the log as far as that can be seen without the old ops. What it cannot see: it trusts the snapshot for the ops the snapshot covers. That is why the option stays off while the whole log is still there.

Checked: `npm run build`, `npm run typecheck`, `npm test` (51 files, 740 tests pass, 12 of them new), `npm run fuzz` (10,000 seeds for each ordering). The tests were written before the code and failed first. On 40 seeds, with a snapshot at 4 points of each log, the result from the snapshot equals the result from the whole log, and two relays, one opened each way, give the same answer to every batch they are sent. The sync fuzzer runs its 300 seeds a second time with the option on: a restarted relay opened a document from its snapshot 1,598 times in that run. The new code was also broken on purpose in six ways, one at a time. Five were caught at once. The sixth showed that one test did not test what its name said, and that test was rewritten until it caught it.

Also changed: the relay's check of an op moved from `relay.ts` into `logged.ts`, with no change to what it does. When a document fails to open, the relay now always closes the log it had opened.

Not checked here: how much time it saves. On a log that is still whole it only skips ops that are already in memory, so the saving belongs to B5. A snapshot file that is damaged in a way the four checks cannot see.

## Dipper measured next to Yjs and Loro, B28 (2026-12-22)

Nothing changes for a person using Dipper. Until now every comparison with a CRDT library in these docs used numbers from other people's machines. `npm run bench:yardstick` now measures Dipper, Yjs and Loro on one machine and the same two editing traces, one edit at a time. Cris said yes to the two libraries as development packages. They live in `packages/yardstick` only, and a test keeps them out of everything that ships.

Result on the larger trace (259,778 edits, numbers in `docs/BENCHMARKS.md`):

- Applying edits, Dipper is the fastest of the three: a little faster than Loro and about 3.5 to 4 times as fast as Yjs.
- Loading a saved document, Dipper is the slowest: about 9 to 16 times slower than Yjs and over 100 times slower than Loro.
- Dipper sends 11.4 times the bytes of Yjs for one edit (278.6 against 24.3).
- After typing the whole document, Dipper's heap is about 19 to 20 times that of Yjs (75.0 MB against about 4 MB).
- Dipper's snapshot is 6.9 times the size of Yjs's saved document, and it holds no history.

So the gap is size and load time, not the speed of editing. That is what brief B8 (compact ops) is for. Two targets for B8 are proposed, and Cris decides: at most 4 times Yjs on the wire (about 97 bytes per edit) and at most 3 times Yjs in heap (about 11 to 12 MB). Both are estimates.

Also found: the docs gave about 205 bytes per op, measured with short replica IDs. With the IDs of 12 characters that the pages use, it is about 231 in a list of ops and 278.6 as one frame.

Checked: `npm run build`, `npm run typecheck` (now also the new package), `npm test` (52 files, 743 tests, 3 new). The script ran four times in full: it ends with code 0, and every size was the same each time. Times moved by up to a quarter. The three new tests were tried against an editor page that imports Yjs: two of them fail, as they should.

`AGENTS.md` changed in one line: no CRDT library "in shipped code", and `packages/yardstick` may use them to compare.

Cris ran the script once on his Mac (Apple M5). Every size is the same to the byte, the order in every row is the same, and Dipper is further ahead on applying edits there (130 ms against 586 ms for Yjs and 214 ms for Loro). His numbers are in `docs/BENCHMARKS.md`, "On Cris's Mac".

Not checked here: more than these two machines. Automerge and Diamond Types. Why Dipper's apply time is higher here than in the run of 2026-12-11. Whether the two proposed targets can be reached.

## A snapshot rule by bytes, built, measured and left off, B9 (2026-12-22)

Nothing changes for a person using Dipper: the relay takes its snapshots by the same rule as before.

The plan was to change when the relay takes a snapshot, so that cutting old history out of the log (B5) saves more disk: take one whenever the log after the last snapshot is `k` times as large as that snapshot. The rule is built and tested. The measurement says it is too expensive today, so it is not switched on.

Measured on two documents sent through the relay as fast as it takes them (`docs/BENCHMARKS.md`, "Snapshot by bytes (B9)"):

- It does what it is for: the log after the last snapshot ends at 0.5 to 2.1 times the snapshot. Today's rule leaves 13 to 36 times.
- It makes the run 1.4 to 10 times slower, for every `k` the brief names (2, 4 and 8). The brief allowed about 10 percent.

The reason: for every snapshot the relay builds the whole document again, and the new rule asks for 19 to 207 snapshots where today's rule takes 13 or 14.

Open for Cris: wait with this rule until ops are smaller (B8), which should make it cheaper but is not measured, or accept the cost now, or change the plan. Until then B5 can still cut the log, and saves about half the disk as the plan already says.

Also in this PR: a store can now say how many bytes its log takes from any entry on (`bytesFrom`), and the relay benchmark can compare the snapshot rules on a paste and on a long editing session.

Checked: `npm run build`, `npm run typecheck`, `npm test` (52 files, 748 tests pass, 5 of them new), `npm run fuzz` (10,000 seeds for each ordering). The benchmark sweep ran twice, and the two runs agree. Four planted faults in the new relay code were each caught by the new tests.

Not checked here: any other machine. Whether people typing would feel the slower relay. Whether smaller ops really make the rule affordable.

## A client that was away too long can start over, B4 (2026-12-22)

Nothing changes for a person using Dipper yet. This is the part that brief B5 needs before it may cut old edits out of the relay's log.

What it is for: once the log is cut, a tab that comes back after a long time may lack edits that the relay can no longer send one by one. The relay then tells it to start over: it sends the saved copy of the document (the snapshot) and the edits after it. The tab takes that as its new document and puts everything it had typed and not yet sent on top. Then it sends those edits to the relay as usual.

What was built:

- The document can start over in place (`Doc.startOver`). It keeps every edit it held that the relay lacks, goes on under the same replica ID, and never gives an ID out twice.
- The relay can be told where a document's log begins (the base). A client behind it gets a welcome that says `startOver`. No log is cut yet, so no document has a base, and only tests set one.
- The sync client starts the document over when the welcome says so. The editor, the carets of others, the undo list and the offline queue keep working without being set up again. The page puts the caret back on the character it was on.
- The protocol version is now 6.

It differs from the brief in one point, on purpose. The brief said to make a new document and fill it from the offline queue in the browser's storage. The built way works inside the document the page already has. It loses no edit, needs no read from disk in the middle, and needs no new editor. The reasons are in `docs/DESIGN.md`, "Start over".

One limit to know: a tab that started over keeps the old edits only as one saved copy. If the relay later loses its whole log, such a tab cannot give the old edits back to it one by one. The same was already true for every tab that opened a document someone else wrote in. The relay's disk and its backup are what protect a document.

Also in this PR: Cris's Mac numbers for the relay benchmark (`docs/BENCHMARKS.md`, "On Cris's Mac" under the relay section), and a small benchmark `npm run bench:start-over`. A start over of the 259,778 op trace takes 135 to 214 ms here.

Checked: `npm run build`, `npm run typecheck`, `npm test`, `npm run fuzz`. The random network test ran its 300 seeds two more times with a base that moves at random points: the base moved 1,776 times, 1,554 clients started over, and all clients ended equal each time. Ten planted faults: nine were caught, and a test was added for the tenth.

Not checked here: the caret and the editor after a start over in a real browser. The browser tests cannot make the relay tell a tab to start over until B5 cuts a log for real.

## The relay cuts old edits out of its log, B5 (2026-12-22)

What changes for a person using Dipper: a large document opens faster on the relay. A tab that was away for a long time may now be told to start over, which keeps what it typed (built in B4, switched on by this). Nothing is deleted.

What it is for: the relay kept every edit ever made in one file per document and read all of it to open the document. Now it keeps two saved copies of the document, the newest and the one before. The one before is called the base. The edits older than the base move to an archive file, and the log begins at the base.

What was built:

- The store can cut a log (`cutBelow`). Per document there are two new files: `<doc>.base.json` and `<doc>.archive.jsonl`. The archive is only ever added to.
- A cut has three steps: add to the archive, put the base in place, write the log again. It is safe to stop after each. A crash in the middle loses nothing, and the next cut finishes the job without writing an edit twice.
- The relay cuts each time it has saved a new copy and there was one before. It opens a cut log from the base and checks every edit that is still in the log.
- A base that is missing or damaged stops the document from opening, with a message that says why. It is not guessed around, because that could lose edits without anyone noticing.
- `npm run bench:relay` prints a second table: what is on disk and how long a document takes to open, with and without the cut.

It differs from the brief in two points, on purpose:

1. The brief wrote the base first and the archive second. The archive is written first here. So the base on disk never speaks of edits that are not in the archive yet. The reasons are in `docs/DESIGN.md`, "The cut".
2. A cut moves lines from file to file as they are, and does not write each edit out again. The first version did write them out, and that made a long run 20 to 40 percent slower.

Measured here, three runs (`docs/BENCHMARKS.md`, "The cut"):

- What the relay reads to open the 320,000 character paste: 29,323 KB, was 66,812 KB. For the long editing session (automerge-paper): 31,073 KB, was 56,240 KB.
- Time to open: 424 to 566 ms, was 1,245 to 1,564 ms. For automerge-paper 485 to 630 ms, was 915 to 1,138 ms.
- The cut makes a long run 4 to 8 percent slower for the paste and 7 to 22 percent for automerge-paper.

What it does not do: it cuts what the relay reads to about half, not to a few times the size of the document. The plan said so. The rest needs the snapshot rule by bytes (B9), which is built and off until B8, as Cris decided. Disk in total does not shrink: the old edits are in the archive.

Three things to know:

- The backup of a document is now five files, not three. The base cannot be left out.
- A relay from before this change cannot open a log that was cut.
- The limit from B4 is real now: tabs that started over hold the old edits only as one saved copy. If the relay loses all its files, they cannot give the document back. The relay's disk and its backup protect a document.

Checked: `npm run build`, `npm run typecheck`, `npm test`, `npm run fuzz`. The random network test runs its 300 seeds five times now, three of them with cuts: 1,967 cuts and 941 start overs in one run, and all clients ended equal each time. 37 faults were planted in the new code: 33 were caught at once, a test was added or made stricter for three, and one is in a line that cannot be reached.

Not checked here: a real crash or power loss. The tests put back the files a crash would leave, they do not kill a process in the middle of a write. Windows. A start over in a real browser. Any other machine.

## A plan for smaller edits, B8, design only (2026-12-23)

What changes for a person using Dipper: nothing. This is a written plan and no code. It waits for Cris's yes.

What it is for: Dipper writes every typed character as its own record of about 230 bytes, on the wire, on disk and in the memory of a tab. That is the largest gap to Yjs that B28 measured. The plan writes a typed stretch once, as where it begins and its text. That is called a run.

What the plan says (`docs/DESIGN.md`, "Ops as runs"):

- The part that merges edits stays as it is, one character at a time. Runs are made and taken apart where edits are sent, stored and kept.
- One form for a run, read by itself, with short names. The rule for what may be one run is the rule the snapshot and the tree store already use, moved into one place.
- The wire goes to protocol 7 and the log to header 3. Old logs and the archive are still read. A relay that goes back to older code cannot open a new log, the same one way step as B5.
- The code would come as four PRs, each working by itself.

What it is estimated to give, on automerge-paper (`docs/BENCHMARKS.md`, "What the B8 design is estimated to reach"):

- One typed character on the wire: about 94 to 111 bytes, was 279. Yjs sends 24.
- The log on disk: 18 MB as sent, was 60 MB, and at best 1.2 MB once the relay joins runs.
- Memory of a tab: about 10 MB, was 75 MB. Yjs holds about 4 MB.

These are estimates from a script that is not in the repo. Nothing was built, so nothing was measured.

Also in this PR: Cris's Mac numbers for the cut (B5), in `docs/BENCHMARKS.md`, "The cut", "On Cris's Mac". Opening is 2.1 to 2.6 times faster there too. A cut costs about 35 ms on his Mac against 10 to 14 ms on the cloud machine.

Checked: `npm run build`, `npm run typecheck`, `npm test`. No code changed, so the fuzzer was not run again.

Not checked: every number of the plan against real code. A trace with several writers. How close the log gets to its best case when the relay cuts.

## Smaller edits, part 1 of 4: the run in the core, B34 (2026-12-22)

What changes for a person using Dipper: nothing yet. This part adds the new form and its tests. Nothing sends or stores it until part 2.

What it is for: Cris said yes to the plan of B8. A typed stretch is to be written once, as a run. This part is the run itself: how ops become runs, how runs become ops again, and how a run is cut in two.

What was built:

- `packages/core/src/run.ts`: `packOps`, `opsOfRun`, `splitRun`, and `assertRunShape`, the check for a run that comes from outside.
- One rule for what counts as typed in one go, `continuesStretch`. The tree store and the snapshot each had their own copy of it. Both now call the one.
- The code brief B34 in `docs/BRIEFS.md`, written from the plan, with the four parts.

Three things the plan did not spell out are in `docs/DESIGN.md`, "Ops as runs", "Built so far": half of a character pair is never joined into a run, a position is never negative, and a run holds at most 1,048,576 edits.

Checked: `npm run build`, `npm run typecheck`, `npm test` (56 files, 902 tests, 64 of them new), `npm run fuzz` (10,000 seeds for each ordering). 55 faults were planted in the new file one at a time: 50 caught at once, 4 after tests were added, and 1 changes nothing that can be seen. `npm run bench` before and after: no difference this machine can show.

Not checked: nothing uses a run yet, so no byte on the wire or on disk has changed and no target was measured. That starts with part 2.

## Smaller edits, part 2, first step: edits are sent in the new form, B34 (2026-12-22)

What changes for a person using Dipper: nothing to see. Typing sends about a third of the bytes it did. A tab that was opened before the relay was updated is told to reload once.

What it is for: part 1 added the new form. This step puts it on the wire, between the browser and the relay. The files the relay keeps are not changed yet. That is the next step, on its own, so that the wire and the disk do not change in one PR.

What was built:

- The protocol is version 7. A frame with edits carries runs. Only the first two frames of a connection name the ordering.
- The relay reads at most 16,384 edits from one frame, counted before it builds them. Without that, a few bytes could ask it for a million objects.
- Someone who joins later gets a word as one entry, even if it was typed one key at a time.

Measured (`npm run bench:yardstick`): one typed character of the long test document is 93.9 bytes on the wire, was 278.6. Yjs sends 24.3, so Dipper is at 3.9 times Yjs. The target was at most 4. With two writers: 96.1 bytes, was 289.0. The relay's own speed test runs about 1.3 times faster, because the frames it reads are smaller.

Checked: `npm run build`, `npm run typecheck`, `npm test` (56 files, 914 tests), `npm run fuzz` (10,000 seeds for each ordering). 19 faults planted, 18 caught at once, 1 after a test was added.

Not checked: a real browser against the new relay, which only the browser tests on GitHub do. Memory of a tab, which part 3 changes. Cris's Mac.

## Smaller edits, part 2, second step: the log on disk holds runs, B34 (2026-12-22)

What changes for a person using Dipper: nothing to see. The relay's files are smaller, and it opens a long document faster.

What it is for: the first step put the new form on the wire. This step puts it in the log, the file where the relay keeps every edit. It is the step that changes files in the data folder.

What was built:

- A line of the log holds a run: a typed or pasted stretch is one line, where each character was a line of its own.
- Files from before still open. The relay reads old lines for good. The first time it adds to an old log, it writes that log again once under a new header (version 3), with the old lines copied as they are. Opening alone changes no file.
- A relay that goes back to older code cannot open a log the new code has added to. It refuses it by the header, with a clear message. So: copy the data folder before the update.
- A cut of the log may fall inside a line. The line is then written as two, one for the archive and one for the log. Nothing is deleted, as before.

Measured (`docs/BENCHMARKS.md`, "Measured: the log on disk"):

- Typing, one edit per frame, the long test document: 89.4 bytes per edit on disk, was 250.2. That is 2.8 times smaller. The plan said about 3 times.
- A paste of 320,000 characters: the log is 361 KB, was 66,540 KB. A new relay opens it in 239 ms, was 1,173.

Checked: `npm run build`, `npm run typecheck`, `npm test`, `npm run fuzz`. 43 faults planted in the store: 33 caught at once, 7 after tests were added, 3 change nothing that can be seen. Three sets of files written by the code before this change are kept as test files, and the tests open them.

Not checked: Cris's own `./data` folder. A real crash while an old log is written again: the tests stage what a crash leaves. The memory of the relay, which part 3 changes. Windows.

Changed from the plan: the relay still checks one edit at a time. The check per run moves to part 3. And a cut inside a line is handled by the store, where the plan said it would never happen.

## Smaller edits, part 3, first step: a document keeps its history as runs, B34 (2026-12-23)

What changes for a person using Dipper: nothing to see. A tab with a long document uses far less memory.

What it is for: the two steps before made edits small on the wire and on disk. This one makes them small in memory. A document kept one object for every character ever typed or deleted. Now a stretch typed in one go is one entry.

What was built:

- `RunList` in the core: runs that grow one op at a time. The history of a document is one.
- `runsSince`, which gives what the other side lacks as runs, and `opCount`.
- `opsSince` and `allOps` still give ops. They make them from the runs each time they are called.

Measured (`docs/BENCHMARKS.md`, "Measured: the history as runs"):

- The long test document after all its edits: 5.92 MB of heap, was 75.02. Yjs takes 3.69 to 4.00, so Dipper is at 1.5 to 1.6 times Yjs. The target was at most 3. The plan estimated about 10 MB.
- Taking in the edits of others is 3 to 7 percent slower on the fastest runs with one writer, 5 to 14 percent with two. On the medians this is inside the machine's own spread.

Two faults were found by measuring and fixed:

- The first build kept the text of a run as a chain of small pieces. It took 10.1 MB. The text is now joined once.
- One line from part 1 made the engine store numbers in a slow, larger form, each time a Backspace run was unpacked. No value was wrong, so no test saw it. It made the text structure measure 1 MB larger and the merge slower. A page reaches that line since PR 43. Fixed here, with a test that asks the engine.

Checked: `npm run build`, `npm run typecheck`, `npm test`, `npm run fuzz`. 30 faults planted in the new code: 26 caught at once, 2 after tests were added, 2 change nothing that can be seen.

Not checked: a browser tab (the numbers are from Node). Cris's Mac. Many writers typing at the same moment, where runs stay short.

Changed from the plan: part 3 is two PRs, this one and the relay's store. Four small points of the plan were not built because nothing needs them since the wire step hands ops, not runs, to the code behind it: the waiting buffer as runs, `startOver` and `applyAll` taking runs, the sync client sending from `runsSince`, and the relay's check per run. The reasons are in `docs/DESIGN.md`, "Built so far".

## Smaller edits, part 3, second step: the relay keeps its copy as runs, B34 (2026-12-23)

What changes for a person using Dipper: nothing to see. The relay needs far less memory for a long document, and opens it faster.

What it is for: the relay keeps the log of every open document in memory. It kept one object per edit there. Now it keeps runs, like the document does since the step before.

What was built:

- `HeldOps`: what a store holds in memory, as runs of at most 4,096 edits each.
- `runsFrom` on the store, next to `readFrom`. The relay uses it to pick what a client lacks, to build snapshots and to check a log when it opens it, without one object per edit.
- No file on disk changes in this step.

Measured (`docs/BENCHMARKS.md`, "Measured: the relay's copy as runs"):

- An open log of the long test document: 2.68 MB of memory, was 90.19.
- A new relay opens a long document in about half the time.
- The long test document through the relay: about 1.4 times faster.
- A paste of 320,000 characters: about 17 percent slower in one table of the benchmark, the same in the other. Why the two differ was not found.

Checked: `npm run build`, `npm run typecheck`, `npm test`, `npm run fuzz`. 39 faults planted: 34 caught at once, 1 after a test was added, 4 change nothing that can be seen.

Not checked: many documents open at once. Cris's Mac. Windows.

Changed from the plan: the relay still checks one edit at a time. The check per run is not built, because a frame reaches the relay as edits, not as runs, and the check is cheap next to the write to disk.

## Smaller edits, part 4: the cut packs the log, B34 (2026-12-23)

What changes for a person using Dipper: nothing to see. A document that was typed takes far less room on disk.

What it is for: a key press that reaches the relay alone is written as one line of the log, about 89 bytes. Since the step before, the relay already holds those key presses joined into runs in memory. When it cuts the log it now writes those runs, so a typed word becomes one line.

What was built:

- The cut writes the log again from the runs in memory. Appending is unchanged.
- No line of the log crosses the newest snapshot, so the next cut can move whole lines to the archive.
- The same in the store that keeps everything in memory, so both count the same bytes.
- No file format changes: old files open, and code from part 2 on opens the new files.

Measured (`docs/BENCHMARKS.md`, "Measured: the cut packs the log"):

- The long test document typed one key press per frame: 6.2 bytes per edit on disk, was 89.4, and 250.2 before this brief. The design estimated 4.7 as the least possible.
- 500 edits per frame: nearly the same size as before, since a frame was already one run.
- Time: no difference that could be measured here.

The snapshot rule by bytes (B9), measured again as planned: it is no longer slower. But the rule in use today now keeps the log small by itself, which is what the new rule was for. Recommendation: leave it off. It is still off. Cris decides.

Checked: `npm run build`, `npm run typecheck`, `npm test`, `npm run fuzz`. 22 faults planted, all caught. Three of them were missed by the first tests, and tests were added.

Not checked: Cris's Mac. Cris's own `./data`. A real crash in the middle of a cut (the steps of a cut are the ones B5 tested, with other lines written). How long one cut takes by itself. Many writers.

Changed from the plan: a first build unpacked every edit and packed it again at a cut. It was slower with the same size on disk, so it was replaced by writing the runs the relay already holds. A line of the log holds at most 4,096 edits for that reason.

B34 is complete with this part: six PRs where the plan said four.

## A large document in parts, step 1: the core, B29 (2026-12-23)

What changes for a person using Dipper: nothing yet. This step is the part of the core that the next step needs.

What it is for: a new client gets a document as one large message and loads it in one go. For a large document the page can draw nothing while that happens. The plan is to send and load it in parts. This step lets a document load a snapshot a part at a time.

What was built:

- `Doc.beginLoad`: a snapshot goes in some runs at a time. Until the last part is in, the document takes no edit. A wrong part ends the load and leaves the document empty.
- The check of a snapshot works a part at a time too, and is about three times faster.
- `Doc.startOverFrom`: the page will fill a new document in parts and then let the shown one take it over, so a half loaded text is never on screen.
- Reading the text of a document is about ten times faster (one string per run, not one object per character).
- A script that makes a large document from a fixed seed, for the measurements of this brief.

A correction to an earlier number: the 5.92 MB of tab memory reported for smaller edits was true only after the text had been read once. A document that nobody had read held 7.10 MB. The cause is how the engine keeps a text that grows one character at a time. Fixed in the store in this step: 5.99 MB now, read or not. The target of at most 3 times Yjs (3.67 MB) is met either way.

Measured (`docs/BENCHMARKS.md`, "Measured: a snapshot in parts, step 1"): on a made up document of 200,000 characters, the check takes 15 to 23 ms (was 49 to 73), the load 317 to 419 ms (was 450 to 593), reading the text 3 to 9 ms (was 67 to 79).

Checked: `npm run build`, `npm run typecheck`, `npm test`, `npm run fuzz`. 42 faults planted: 39 caught at once, 2 after tests were added, 1 changes nothing that can be seen.

Not checked: a browser tab. Cris's Mac. No test checks the memory fix itself: `npm run bench:yardstick` shows it.

Changed from the plan: B29 is three PRs (the core, then the wire with the relay and the page, then the measurement with 1,000,000 characters).

## A large document in parts, step 2: the relay and the page, B29 (2026-12-23)

What changes for a person using Dipper: a large document no longer freezes the page while it opens. The status line says "Syncing, loading 3 of 12" and counts up. A small document opens as before.

What was built:

- Protocol version 8. A join message (`welcome`) for a large snapshot says how many parts follow. Each part is a message of its own (`welcome-part`) of about 256 KiB.
- The relay sends one part per step, so other clients are served in between. Edits of others that come during the parts wait and go out after the last part.
- The page loads the parts into a new document. The one on screen takes it over at the end, so a half loaded text is never shown. What is typed during the load is kept and sent afterwards.
- If the connection drops between two parts, or a part is wrong, the page asks again from the start.

After merging: restart `npm run dev` and reload open tabs, because the protocol version changed. No file in `./data` changes.

Measured (`docs/BENCHMARKS.md`, "Measured: a snapshot in parts, step 2"), on the made up document of 200,000 characters, relay and client in one Node process: 44 parts of at most 239 KB. The longest pause in the client is 29 to 44 ms, was 655 to 733 ms. The total work is the same, about 0.7 s. On the relay a join to an open document is one step of 5 to 6 ms and 43 steps of about 1 ms, was one step of 66 to 71 ms.

Found while testing: the page counted edits of others that came during the parts as its own unsent edits, and sent them back. Fixed before the PR. A new test over a real socket had a race of its own (it did not wait for the snapshot file). Fixed too.

Checked: `npm run build`, `npm run typecheck`, `npm test`, `npm run fuzz`. 57 faults planted: 55 caught, 2 change nothing that can be seen (both only free memory or skip work sooner).

Not checked: a browser tab (only GitHub runs the browser tests). 1,000,000 characters, which is step 3. Cris's Mac. A slow network.

Known limits: one paste of 1,000,000 characters is one run and still comes in one message. The first client to open a closed large document still waits for the relay to read the log (365 to 475 ms here), with or without parts.

Not as the brief says: the tests for this step were written after its code, not before. The `welcome` keeps the head of the snapshot and the ops after it. Why is in `docs/DESIGN.md`, "Part 2 of 3".

## A large document in parts, step 3: the measurement with 1,000,000 characters, B29 (2026-12-23)

What changes for a person using Dipper: nothing. This step measures steps 1 and 2.

What was built: `npm run bench:join`. It opens a made up document through a real relay and a real sync client in one program, with an editor state bound to the client, and prints the longest pause on each side. 200,000 characters by default, `-- --chars 1000000` for the large case.

Measured for 1,000,000 characters and 5,206,066 ops, two runs (`docs/BENCHMARKS.md`, "Measured: a snapshot in parts, step 3"):

- The join message is 51.9 MB. It was one frame. It is now 215 frames of at most 245 KB.
- The longest pause of the page: 42 to 58 ms. In one frame it was 2.8 to 3.7 s.
- The loading work of the page is the same as before: 2.6 to 3.4 s. Parts cut it into steps. They do not shorten it.
- The relay answers the join in 12 to 20 ms when the document is open, was 189 to 278 ms. When it has to open the document first: 1.1 to 1.5 s, with or without parts.

Against the targets:

- NFR24, usable in under 2 s: not met on this machine. The page stays usable while the document loads, but all of the text is there only after about 3 s, or 4 to 5 s when the relay has to open the document first.
- The brief's 50 ms for a single step: met on most joins, missed on some (the worst was 66 ms). The longest step is the last one, where the editor gets the whole text.

What would help next, in the order the numbers give: let the store take a loaded snapshot a run at a time (about 3 s of the page's work today), then a smaller snapshot form (51.9 bytes per character today), then a faster open at the relay.

Checked: `npm run build`, `npm run typecheck`, `npm test`. The script ran twice with 1,000,000 characters and once with 200,000, and it stops with an error if a client does not end with the text of the document.

Not checked: a browser tab, a real network, Cris's Mac. A document made by many writers.

## A load by runs (2026-12-23)

Not a brief. It follows from the measurement of B29, step 3: most of the time of opening a large document went into putting its characters into the store one at a time.

What changes for a person using Dipper: a large document opens about three times faster. A small one opens faster too, though nobody will notice the difference there.

What was built:

- The store takes a run of characters whole (`ItemStore.append`). A load hands it the runs of the snapshot, cut where deleted and live text meet.
- The tree store puts such a run straight at its end. It no longer walks down the tree and makes an object for every character.
- The text of a loaded document is built only when something listens for it.

Measured (`docs/BENCHMARKS.md`, "Measured: a load by runs"):

- Loading the made up document of 1,000,000 characters: 483 to 518 ms, was 2,655 to 3,017 ms.
- The comparison document (automerge-paper): loads in 24 to 29 ms, was 99 to 108 ms. Yjs needs 13 ms. Memory after load 4.7 MB, was 5.1 MB.
- A join to 1,000,000 characters, all work of the page: 0.9 to 1.1 s, was 2.6 to 3.0 s.

Against NFR24 (usable in under 2 s) on this machine: met when the document is open at the relay (1.1 to 1.3 s). Not met when the relay has to open it first (2.2 to 2.5 s), because the relay then reads 104 MB of JSON.

Checked: `npm run build`, `npm run typecheck`, `npm test` (66 files, 1,050 tests), `npm run fuzz`. 58 faults planted: 57 caught, 1 changes nothing that can be seen (a fast path that gives the same answer as the slow one).

Not checked: a browser tab, Cris's Mac. The fuzzer does not load snapshots, so it does not run the new path. The tests that compare a loaded document with one that replayed every op do.

What is left for a very large document: a smaller snapshot form (52 MB for 1,000,000 characters today), and a relay that opens a document without reading all of it.

## B13: one port for the page, the relay and a health check (2026-12-23)

The first brief of phase 3, online for friends.

What changes for a person using Dipper: nothing yet. `npm run dev` works as before. What is new is the shape Dipper needs to go online: one program on one address.

What was built:

- The relay runs on one HTTP server. It takes sockets on `/ws`, answers `/healthz`, and serves the built page when `STATIC_DIR` names its folder.
- The built page finds the relay on its own address at `/ws`. Nothing has to be set.
- `/healthz` answers 200 while the data folder can be written, and 503 when it cannot.
- A path that tries to leave the page's folder gets 404: plain, encoded, or through a link.

How to try it:

```bash
npm run build:client
STATIC_DIR=packages/client/dist npm run dev:server
```

Then open http://localhost:8787/?doc=demo in two tabs, and http://localhost:8787/healthz.

Checked: `npm run build`, `npm run typecheck`, `npm test` (67 files), `npm run fuzz`. The relay was started here with the built page: the page, a script, the health check and a socket on `/ws` answered, and `/../../package.json` got 404, plain and encoded. The read only case of `/healthz` was run by hand as a user that is not the administrator: 200, then 503, then 200 again. 48 faults planted, 48 caught, after tests were added for 9 that the first run missed.

Two checks were taken out after a planted fault showed they could never fire: a test for a zero byte in the path and a test that the path is a file. The file system refuses both by itself, and the tests for those two paths still pass.

Not checked here: a browser. `e2e/one-port.e2e.ts` builds the page, serves it from the relay and edits in two tabs, and only GitHub runs it. Not checked anywhere: Cris's Mac, an `https` address, a phone.

What this leaves: the relay still listens on this machine only, and it must stay that way until links carry a key (B6). No compression: the page's script is 279 kB as sent.

## B6, part 1: the token, the roles and the relay's check (2026-12-23)

The first of three parts of "links that carry a key". On top of B13.

What changes for a person using Dipper: nothing yet. The check exists and nothing switches it on. The protocol version goes from 8 to 9, so after this merge restart `npm run dev` and reload open tabs.

What was built:

- A token: which document, which role, until when, signed with a key (`packages/server/src/auth.ts`). No database, no new dependency.
- Three roles. A reader sees everything and changes nothing. A writer edits and renames. Only an owner deletes.
- The relay can be handed a check (`access`). It then judges every hello before it touches the document, refuses with the new error `forbidden`, and says the role in the welcome.
- With no check, the relay behaves exactly as before.

Checked: `npm run build`, `npm run typecheck`, `npm test` (69 files, 1,102 tests passed, 1 skipped as in B13), `npm run fuzz`. 50 faults planted, 50 caught, after two rounds: the first run missed 5, and one fault of mine changed nothing and was replaced.

What the missed faults led to:

- New tests: the second written form of a signature, a token that is too long though all of it is signed, a payload with letters Node skips.
- Three checks taken out because they could never fire: the letters of the signature (the check for one written form covers it), the document name inside a token (it is compared with the name of the hello, which is already checked), and the type of the payload.

Not checked: anything in a browser, because the page does not send a token yet (part 3). No real key was used anywhere: the tests use made up keys, and none is in the repository.

What comes next: part 2 gives the relay its key from the environment and refuses to listen beyond this machine without one, and adds the command that prints a link. Part 3 teaches the page.

## B6, part 2: the key, the pages that may connect, and the command that makes a link (2026-12-23)

The second of three parts. On top of part 1.

What changes for a person using Dipper: nothing, as long as no key is set. `npm run dev` works as before. With `DIPPER_KEY` set, the relay opens a document only for a link made with that key. The page cannot use such a link yet (part 3), so do not set a key on a relay you edit through until part 3 is merged.

What was built:

- `DIPPER_KEY`: the relay reads the key from the environment and checks every hello with it.
- A relay with no key starts only on this machine's own address. On any other address it stops and says why.
- `DIPPER_ORIGINS`: a list of sites whose pages may open a socket. A page of any other site is refused.
- `npm run link -- <id> --role read --days 7`: prints a link for one document and one role. `--new` makes one for a new document.

Checked: `npm run build`, `npm run typecheck`, `npm test` (71 files, 1,122 tests passed, 1 skipped as before), `npm run fuzz`. 43 faults planted: 42 caught, and the last one showed a check that could never fire, which was taken out.

By hand, with a key made up for the run: the relay refuses to start on `0.0.0.0` without a key, with a key that is too short, and with a list entry that is not a site. Started with a key, it refuses a hello with no token, welcomes the token of a printed link as `read`, and refuses the same token from a page of a site that is not on the list. The key is not in the relay's output.

Not checked: a browser, your Mac, a real `https` address.

One thing found on the way, not new: with no key and no list of sites, a page of any site that is open in a browser on the same machine can open a socket to a relay on `localhost`. Setting `DIPPER_ORIGINS` closes it.

## B6, part 3: the page uses the key of its link (2026-12-23)

The last of three parts. On top of part 2. With it, a relay with a key can be used from the page.

What changes for a person using Dipper: nothing, as long as no key is set. With a key:

- A link from `npm run link` opens its document in the page.
- A `read` link shows the text and says that it cannot change it. Typing, paste, cut, undo, the title and Delete are off.
- A `write` link edits and renames. It has no Delete button.
- An `owner` link is the page as it always was.
- An address with no key, an old key or a key for another document says so in plain words.

What was built:

- The page reads the key from the part of the address after `#t=` and sends it in every hello.
- The sync client keeps the role of the relay's answer and sends nothing the role does not allow.
- `pageRights`: one function that says what the page offers. A page with a key takes no edits until the relay has answered once.
- A read only switch for both editors, and a lock for undo and redo.
- "Delete for everyone" on the start page sends the key of the row's link.

Checked: `npm run build`, `npm run typecheck`, `npm test` (73 files, 1,147 tests passed, 1 skipped as before), `npm run fuzz`. 60 faults planted in the new page code: 58 caught. One miss led to a new test (a writer sends the edits kept from an earlier visit). The other showed a check that could never fire, which was taken out.

Not checked here: anything in a browser. This machine has none, so the new browser test in `e2e/one-port.e2e.ts` runs on GitHub only. Not checked anywhere: a phone, where a reader's tap on the text may still bring up the keyboard, and a real `https` address.

What comes next: limits on connections and messages (B14), then dropping connections that went silent (B15).

## B14: limits on sockets and messages (2026-12-23)

On top of B6 part 3.

What changes for a person using Dipper: nothing they would see while they type. The relay started by `npm run dev` or `npm run dev:server` now has limits. A very large paste reaches the others later than before: up to 100,000 characters at once nothing changes, 320,000 characters took 8.3 s here where they took 2.1 s, and 1,000,000 took 38 s where they took 6.8 s.

What was built:

- At most 200 connections in all and 20 from one address. One more is refused, and the page tries again by itself.
- At most 50 messages a second from one connection, after a burst of 200. A connection over that is slowed down. It is not closed.
- A client that stops reading is cut off once 128 MB wait for it. The load test had found that the relay kept such data without limit.
- Each limit is a setting (`DIPPER_MAX_SOCKETS`, `DIPPER_MAX_SOCKETS_PER_ADDRESS`, `DIPPER_MESSAGES_PER_SECOND`, `DIPPER_MESSAGE_BURST`, `DIPPER_MAX_WAITING_MB`), and 0 switches it off. `DIPPER_TRUST_PROXY` names the header of a proxy in front of the relay.

One change against the brief: the brief said to close a connection that sends too fast. Measured first: one paste of 130,000 characters is 260 messages at once. A closed page connects again and sends the same again, so the paste would never arrive. Slowing down keeps it whole.

Checked: `npm run build`, `npm run typecheck`, `npm test` (75 files, 1,187 tests passed, 1 skipped as before). 74 faults planted: 71 caught, and three new tests for the other three. By hand with the real relay process: the paste times above, and a socket that sent 1,500,000 pings and read nothing was cut off at a limit of 8 MB (with no limit the relay held it all).

Not checked: the benchmarks were not run again. They start the relay without limits, where this change adds one comparison per message. A browser. Your Mac. A relay behind a real proxy.

What comes next: dropping connections that went silent (B15).

## B15: drop sockets that went silent (2026-12-23)

On top of B14.

What changes for a person using Dipper: when someone's phone falls asleep or loses its signal, their caret leaves everyone else's screen within about a minute. Before, it stayed until the relay was restarted.

What was built: every 30 seconds the relay asks each connection for a sign of life. One that showed none since the last round is cut off. A browser answers by itself, so the page did not change. Anything a client sends counts as a sign of life, so a page in the middle of a large paste is not cut off.

Checked: `npm run build`, `npm run typecheck`, `npm test` (76 files, 1,195 tests passed, 1 skipped as before). 14 faults planted: 12 caught, and the other two led to a truer test (a socket that reads nothing at all) and one new test.

Not checked: a real phone, a browser, your Mac. The tests use rounds of 25 to 300 ms. The real 30 seconds were not waited for.

What comes next: B16, sharing from your Mac. It installs and sets things up on your Mac, so it starts only with your yes.

## B16: share from your Mac, the part in the repo (2026-12-23)

On top of B15, which is merged.

What changes for a person using Dipper: nothing yet. This is everything that can be built and tried without your Mac. The steps on your Mac are written down in `docs/DEPLOY-MAC.md` and are yours to do.

What was built:

- `npm run share`: builds the editor and starts the relay with it on this machine, port 8787, ready for a tunnel. Documents go to `dipper-data` in the home folder, never inside the repo.
- A rule for a relay behind a tunnel (`DIPPER_PUBLIC=1`, set by `npm run share`): it does not start without a key and without the address people open. It ends with one sentence that names what is missing, and opens no port.
- A log: one line of JSON when the relay starts and stops, when someone opens or leaves a document, when a document is deleted, when someone is turned away, and when something breaks. A line holds the name of the document, counts and codes. It never holds text, a title, a link or the key.
- `npm run smoke:share`: tries the whole start by itself in a few seconds, and reads the log for the typed text, the link and the key. GitHub runs it with the tests.
- `docs/DEPLOY-MAC.md`: the steps for your Mac, from installing Tailscale to the restore drill.

`npm run dev` prints the relay's lines in the new form now, for example `{"time":"...","event":"join","doc":"demo","room":1,"role":null}`.

Three things the brief did not list: a `delete` line, a `leave` line for everyone when the relay stops, and the limit of 20 connections per address is off under `npm run share` (behind a tunnel all friends would share that 20).

One limit: when something breaks, the log says what and for which document, and the system's code (like `ENOSPC` for a full disk), but not the full message of the error. A message about a broken file can quote the file. Under `npm run dev` the full error is still printed.

Checked: `npm run build`, `npm run typecheck`, `npm test` (81 files, 1,280 tests passed, 1 skipped as before). `npm run smoke:share` passed three times in a row. 106 faults planted: 104 caught, one new test for the 105th, and the 106th showed a check that could never fire, now removed. By hand, on Linux, with sockets: the commands of the runbook that are not Tailscale's (the key file, the start, a link, the log kept in a file, the backup, the restore drill).

Not checked: anything on a Mac. Any `tailscale` command: each was read on Tailscale's pages on 2026-12-23, none was run. A browser, a phone. Tailscale's pages do not say whether WebSockets pass through Funnel, and they do not agree on whether the Standalone Mac app can run Funnel. The first run of the runbook settles both.

Tests for the log's form and for the settings were written together with their code. The tests for the relay, the server and the start file were written before the code.

What comes next: the steps on your Mac, whenever you want to try it. After that, phase 3 has step 2 (Cloudflare, B22 and B23), and phase 4 is phones (B17 onward).

## B17: a page that fits a phone (2026-12-23)

The first step of phase 4. Cut from `qa` after B16.

What changes for a person using Dipper: on a phone, an open document fills the screen. The title, the status and a Menu button are on one line, and the text has the rest. Buttons are large enough for a finger. The line being typed stays above the keyboard. On a laptop nothing changes.

What was built: the phone layout in the stylesheet, the menu, and a small part that follows the space a keyboard leaves free. `npm run e2e` and GitHub now also run the phone tests, in Chromium as a Pixel 7 and in WebKit as an iPhone 15.

Checked: `npm run build`, `npm run typecheck`, `npm test` (82 files, 1,284 tests passed), `npm run e2e` (35 passed: the 19 desktop tests as before, and 8 on each phone profile). The phone tests were written first and all 8 failed on both profiles.

Not checked: a real phone and a real on-screen keyboard. `docs/PHONE-CHECKS.md` has the list. Not run yet.

What comes next: B18, back from sleep at once, and undo buttons.

## B18: back from sleep at once, and undo buttons (2026-12-23)

On top of B17.

What changes for a person using Dipper: a phone that wakes up connects at once. Before, it could wait up to 5 seconds for the next try. Undo and Redo are now buttons in the toolbar, on every screen. They are grey when there is nothing to undo or redo.

What was built: one call, `resume`, for the three moments a page comes back: it is shown again, it comes out of the browser's cache, or the network is back. Several of them in a row open one connection. A page that was switched off stays off. The buttons do what the keys do, keep the phone's keyboard open, and also work in the middle of a word.

Checked: `npm run build`, `npm run typecheck`, `npm test` (82 files, 1,299 tests passed), `npm run fuzz` (10,000 seeds for each ordering), `npm run e2e` (42 passed). Nine faults planted by hand, all caught.

Not checked: a real phone that sleeps. The tests send the browser's events by hand. `docs/PHONE-CHECKS.md` has the list. Not run yet.

What comes next: B19, keyboards that compose.

## B19: keyboards that compose (2026-12-23)

On top of B18.

What changes for a person using Dipper: in the plain text editor (`?editor=textarea`), a word typed with a keyboard that composes, such as Vietnamese Telex, is no longer doubled when a friend types at the same moment. The friend's text shows when the word is finished. The normal editor was already right and did not change.

What was measured first: "Việt" was composed in one page while a second page typed "B: " at the start. The normal editor gave "B: one Việt two" in both pages. The plain editor gave "B: one ViViệt two" in both pages.

What was built: while a word is composed, the plain editor holds changes from others and writes them once at the end. The person's own letters still go out at once. An undo in the middle of a word ends the composition first.

Checked: `npm run build`, `npm run typecheck`, `npm test` (82 files, 1,312 tests passed), `npm run fuzz` (10,000 seeds for each ordering), `npm run e2e` (46 passed). Seven faults planted by hand, all caught.

Not checked: a real phone keyboard. The tests drive the composition through the browser's developer tools. `docs/PHONE-CHECKS.md` has the line to run by hand. Not run yet.

What comes next: B20, a local copy of the document.

## B20: the last text with no connection (2026-12-23)

What changes for a person using Dipper: a document opened before shows its text and its title when there is no connection, and can be edited. The edits are sent when the connection is back. A line above the text says that this is the text from the last visit. A link that can only read still can only read. The page itself still needs the network to load: that is B21.

What was built: the page saves a copy of the document in the browser, 2 seconds after the last change and at most every 30 seconds, and at once when it is hidden or loses the connection. The copy holds only what the relay confirmed. It opens only with the link it was saved with, and it goes when the document is deleted, taken off the list, or refused by the relay.

Also changed: when the relay has lost text that a page shows, the page now says so and tells the person to copy what they want to keep before a reload. A reader's page used to go live in that state.

Checked: `npm run build`, `npm run typecheck`, `npm test` (83 files, 1,326 tests passed), `npm run fuzz` (10,000 seeds for each ordering), `npm run e2e` (53 passed), `npm run walkthrough`. Eleven faults planted by hand. Ten were caught at once, and a new test catches the last. Saving a document of 104,852 characters holds up the page for 13 ms in its longest step on a fast laptop (`docs/BENCHMARKS.md`).

Not checked: a real phone. `docs/PHONE-CHECKS.md` has the list. Not run yet.

What comes next: B21, Dipper on the home screen.

## B21: Dipper on the home screen (2026-12-23)

What changes for a person using Dipper: it can be added to the home screen, with its own icon and with no browser bars, and it opens with no connection. On an iPhone the icon opens the document it was added from. On Android and on a computer it opens the list of documents. Safari on an iPhone shows once how to add it. If the browser may clear what Dipper keeps, a line says so.

What was built: a manifest, icons, a service worker that keeps the built page, and a build step that gives each build its own cache. No new dependency.

Checked: `npm run build`, `npm run typecheck`, `npm test` (88 files, 1,361 tests passed), `npm run fuzz` (10,000 seeds for each ordering), `npm run e2e` (62 passed), `npm run walkthrough`. In the iOS 17.2 simulator the built page was added to the home screen, closed, opened with the server stopped, edited, and a second page got the edit when the server was back.

Not checked: a real phone, and an iOS newer than 17.2. `docs/PHONE-CHECKS.md` has the list. Not run yet.

What comes next: the next briefs of `docs/DEPLOYMENT.md`, in the order given there.
