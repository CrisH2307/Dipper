# Build briefs

One brief per PR from the build plan in `docs/SYSTEM-DESIGN.md`, section 8. Each brief is meant to be picked up on
its own by one agent in one session: read it, read the sections it links, write the test first, build it, check the
done list, open the PR. Every PR must leave the app working.

The briefs are numbered in the order they were written, not the order to build them. Build order, by phase:

- **Phase 1, finish the MVP:** B10, B11, B12, B2, B1.
- **Phase 2, harden storage:** B7, B3, B9, B4, B5.
- **Future, kept and not scheduled:** B6, B8. Start one only when Cris asks.

Start no brief before Cris approves it.

## Rules for every brief

- Read `AGENTS.md` and `.github/pull_request_template.md` first. They win over anything here.
- One branch per brief, cut from the newest `origin/qa`. One PR into `qa`. Only Cris merges.
- Small commits, each authored and committed as Cris (`AGENTS.md`, Commits). No mention of assistants or tools in
  code, docs or commit messages. No em or en dashes.
- Test first where the brief names a failing test: commit the test, see it fail, then the fix.
- Every brief ends with `npm run build`, `npm run typecheck`, `npm test` passing. Briefs that touch ordering, the
  relay's causal check, snapshots or undo also need `npm run fuzz`.
- Record each choice with a short "why" in `docs/DESIGN.md` and each number in `docs/BENCHMARKS.md`. Add a line to
  `docs/PROGRESS.md`.
- No new dependency without Cris's yes.
- B2, B4 and B6 each raise the protocol version. Raise it by one from what is on `qa` when the branch is cut, and
  again on rebase if another of them merged first. A number is never reused.
- Order and dependencies are in `docs/SYSTEM-DESIGN.md`, sections 8.1 to 8.4. Each brief also says what it needs
  first.

## B1. Wait before retrying a snapshot that failed to save

- **Branch:** `fix/snapshot-retry-wait`
- **Goal:** today a snapshot that fails to save (full disk) is built again with every batch of ops, and a build
  costs time in proportion to the document. After a failure, wait before the next try.
- **Design:** the relay has no clock and its tests feed frames, so count ops, not seconds. After a failure, the next
  try comes only once `snapshotEvery` more ops are logged, then 2 times that, then 4 times, up to a cap of 64 times.
  A success resets the wait. During a wait no path tries a snapshot: a join with nothing gets the log as today, and
  the last leave does not try either. One rule is easier to test than three.
- **Files likely touched:** `packages/server/src/relay.ts` (`takeSnapshot`, the `Room` type), maybe
  `packages/server/src/snapshot.ts`, `packages/server/test/snapshot.test.ts`.
- **Test that proves it:** a memory store whose `saveSnapshot` throws. Send 20 batches that would each make a
  snapshot due. Count the build attempts: today one per batch, after the fix at most 5. Then let `saveSnapshot`
  succeed and check that the next due snapshot is saved and the wait is reset. A second test: during a wait, a join
  with nothing and the last leave make no build attempt, and the joining client still gets every op.
- **Done when:** both tests fail before and pass after. `npm run bench:relay` numbers unchanged within noise,
  recorded in the PR. `docs/DESIGN.md`, M6 "When one is taken", says how a failure waits.
- **Depends on:** nothing.
- **Risk:** B9 changes the same code (`takeSnapshot`, `snapshotDue`). Whichever merges second rebases and keeps both
  tests. A wait that is too long leaves a welcome carrying many loose ops, which is slow but still correct.
- **What could break:** the wait counter is kept per room in memory, so a relay restart forgets it and tries at once.
  That is fine; say so in a comment. A thrown error inside the wait logic must not end the room: the test store
  throws on every save, and the room must keep taking ops.
- **Out of scope:** retrying a failed log append. That one already ends the room on purpose.

## B2. Notice a link that goes silent

- **Branch:** `fix/silent-link`
- **Goal:** a link can go silent without closing (sleeping laptop, dropped Wi-Fi with no reset). The client keeps
  showing itself as live and its edits pile up unsent. Notice within 30 s and reconnect.
- **Design:** new messages `ping` (client to relay) and `pong` (relay to that client only). The client sends `ping`
  every 15 s while live. If nothing at all arrives for 30 s, it closes the socket and the existing retry takes over.
  The relay only answers, so it stays clockless. It answers `ping` at any time, even before `hello`, so a slow
  handshake never looks like a dead link. Protocol version goes from 2 to 3. A version 2 peer is refused with
  `unsupported-version`, as before.
- **Files likely touched:** `packages/core/src/protocol.ts` (types, checks, `PROTOCOL_VERSION`),
  `packages/core/test/protocol.test.ts`, `packages/server/src/relay.ts`, `packages/client/src/sync.ts` (timers are
  already injected through `setTimer` and `clearTimer`), `packages/client/test/sync.test.ts`.
- **Test that proves it:** in `sync.test.ts` with fake timers, a socket that accepts sends and never answers. After
  30 s the client closes it and goes back to `connecting`. A second test: a socket that answers `pong` stays live
  for 10 minutes of fake time. A relay test: `ping` gets `pong` to the sender only, and the other clients of the
  room get nothing. A fourth test: after `stop()`, no timer is left (the fake timer queue is empty).
- **Done when:** all four tests pass. `npm run e2e` still passes, since the pages use the new
  version. The protocol table in `docs/SYSTEM-DESIGN.md`, section 5.3, lists `ping` and `pong`.
- **Depends on:** nothing.
- **Risk:** a busy main thread (a huge paste) can delay timers. Count any message as a sign of life, not only `pong`,
  so a long welcome does not trip the 30 s limit. Raises the protocol version (see the rules above).
- **What could break:** a tab left open on the old page talks version 2 and is refused after the relay updates; the
  page must show "reload" and not loop on retries (check what it does today and keep it). Chrome can slow the timers
  of a tab hidden for a few minutes to about once a minute, which would close a healthy link: use the 30 s limit
  only while the page is visible, and on `visibilitychange` back to visible, send a `ping` at once.
- **Out of scope:** the relay dropping dead sockets with `ws` pings. Worth a later small PR in `server.ts`.

## B3. Rebuild the relay's flags from a snapshot

- **Branch:** `chore/relay-flags-from-snapshot`
- **Goal:** the first step to cutting the log (`docs/SYSTEM-DESIGN.md`, section 6.2). Today `Relay.load` replays the
  whole log to rebuild one flag per op (insert or not). Add a way to build the same flags from a snapshot plus the
  log after it. Nothing is cut yet, so nothing changes for a user.
- **Design:** for each agent, every seq below the snapshot's version is logged. It is an insert if its ID is in one
  of the snapshot's runs, and a delete otherwise. Then replay the log from `snapshot.seq` as today.
- **Files likely touched:** `packages/server/src/relay.ts` (`load`), maybe a helper in
  `packages/core/src/snapshot.ts`, `packages/server/test/relay.test.ts`.
- **Test that proves it:** a property test over 40 fuzz seeds: build a log, take a snapshot partway, then compare
  the flags from a full replay with the flags from snapshot plus tail. They must be equal for every agent and seq.
  Then feed both rooms the same next batches and check they give the same verdicts (`new`, `duplicate`, `gap`,
  `invalid`).
- **Done when:** the property test passes. `npm run fuzz` passes. Open still uses the full replay when there is no
  snapshot.
- **Depends on:** nothing.
- **Risk:** a wrong flag lets a bad op past the causal check, or refuses a good one. The property test and the fuzzer
  are the guard, so do not cut the seed count.
- **Out of scope:** using it on open by default. B5 switches it on, together with the cut.

## B4. Let a client that was away too long start over

- **Branch:** `feat/start-over`
- **Goal:** after the log is cut (B5), a client whose version is older than the base cannot get the ops it lacks.
  It must start over from the snapshot and keep its own unacked edits (`docs/SYSTEM-DESIGN.md`, section 6.3).
- **Design:** the relay knows its base version (none today, so this path is never taken until B5). A `hello` whose
  version is below the base for any agent gets a `welcome` with `startOver: true`, the newest snapshot and the ops
  after it. The client then: makes a new `Doc` from the snapshot, applies the ops, applies its own unacked ops from
  the offline queue, rebinds the editor, and sends what the relay lacks. Protocol version goes up by one.
- **Files likely touched:** `packages/core/src/protocol.ts`, `packages/server/src/relay.ts`,
  `packages/client/src/sync.ts`, `packages/client/src/main.ts` (rebind), `packages/client/src/offline-queue.ts`
  (read the stored ops again), `packages/server/test/offline.test.ts`.
- **Test that proves it:** in `offline.test.ts` with the real relay, sync client and an in memory queue: client A
  goes offline and types. Client B types enough for the relay to set a base past A's version (use a test hook to set
  the base, since B5 is not in yet). A reconnects. A's text must equal B's, include A's offline edits, and A's queue
  must be empty after the ack. A second test: a client with nothing unacked starts over and ends equal.
- **Done when:** both tests pass. `sync-fuzz.test.ts` passes with the test hook moving the base at random points.
  `docs/DESIGN.md` has a "Start over" section with the edge case of ops of other agents being dropped.
- **Depends on:** nothing to build. Only useful once B5 sets a real base.
- **Risk:** the hardest brief. A client that starts over drops ops of other agents that it held but the relay no
  longer has, and then must not resend them. Get this wrong and text is lost or duplicated. The fuzz test with a
  moving base is the guard. Raises the protocol version (see the rules above).
- **Out of scope:** keeping the local caret exactly. Put it on the same character if it still exists, else at the
  start.

## B5. Cut the op log at the older snapshot

- **Branch:** `feat/log-cut`
- **Goal:** what the relay reads to open a document grows with the document, not its history (NFR7). Old history
  moves to an archive and is never deleted, so version history stays possible later (FR12).
- **Design:** `docs/SYSTEM-DESIGN.md`, section 6.2, option C. When a new snapshot is taken and an older one exists,
  write the older one as `<doc>.base.json`, append the log entries below the base to `<doc>.archive.jsonl`
  (skipping any seq the archive already has), then rewrite the log from the base's seq with `base` in the header. Each
  file is written as a temp file, synced and renamed. On open, load the base, build the flags with B3, replay the
  log. The file format version goes up by one, and a log with no `base` in its header reads as base 0.
- **Files likely touched:** `packages/server/src/store/types.ts` (`OpLogStore`: `cutBelow(seq)`, `loadBase()`),
  `packages/server/src/store/file.ts`, `packages/server/src/store/memory.ts`, `packages/server/src/relay.ts`,
  `packages/server/test/store-contract.ts`, `packages/server/test/file-store.test.ts`,
  `packages/server/test/sync-fuzz.test.ts`.
- **Test that proves it:**
  1. Store contract: after `cutBelow`, `readFrom(base)` returns the same entries as before, `readFrom` below the base
     throws, and appends keep their absolute seq. The archive followed by the hot log equals the full log from
     before the cut, entry for entry.
  2. File store: a crash between writing the base and rewriting the log (simulate by stopping after the first
     rename), and a crash after the archive append, each open cleanly. The next cut runs again and the archive has
     no entry twice.
  3. Sync fuzz with cuts on at random points: every client converges, and clients behind the base start over.
  4. Size: after a long run, the files read on open (base, snapshot, hot log) are at most about `2 + 2k` times the
     snapshot, with `k` from B9 (6 times when `k` is 2). Check it after every cut, not only at the end.
- **Done when:** all four pass. `npm run bench:relay` shows disk size before and after for the 320,000 op run,
  recorded in `docs/BENCHMARKS.md`, with open time before and after. `docs/DESIGN.md`, M6 limits, no longer says
  the log is not truncated, and says the base and archive files are now data that must be backed up.
- **Depends on:** B3, B4 and B9 merged.
- **Risk:** this is the first change that moves stored data. A bug here can lose history, and the base and archive
  files become data that must be backed up. Keep the crash test and run `npm run fuzz` with cuts on before asking for
  review.
- **Out of scope:** tombstone removal (the base keeps tombstones), reading the archive, compressing or deleting it.

## B6. Signed links for read or write access (future)

Not scheduled (Cris, 2026-12-14): the MVP runs on one machine. Build this when Dipper goes on a network.

- **Branch:** `feat/join-token`
- **Goal:** nobody without a link can read or write a document (NFR9). Needed before the relay listens on anything
  but `127.0.0.1`.
- **Design:** `docs/SYSTEM-DESIGN.md`, section 6.5. Token is `payload.signature`, both base64url, payload
  `{doc, role, exp}`, signature HMAC-SHA256 with the key from `DIPPER_KEY`, checked with `node:crypto`
  (`timingSafeEqual`). Sent in `hello`. The page reads it from the URL fragment `#t=`. New error code `forbidden`.
  Readers may not send `ops`. The upgrade checks `Origin` against `DIPPER_ORIGINS`. No key set: today's behaviour,
  and starting on an address other than `127.0.0.1` without a key is refused. Protocol version goes up by one.
- **Files likely touched:** new `packages/server/src/auth.ts`, `packages/server/src/server.ts`,
  `packages/server/src/main.ts`, `packages/server/src/relay.ts`, `packages/core/src/protocol.ts`,
  `packages/client/src/config.ts`, `packages/client/src/sync.ts`, a small script `scripts/make-link.mjs` that prints a
  link for a document and role.
- **Test that proves it:** `auth.test.ts`: a good token passes. A token for another document, an expired one, one
  with a changed payload and one with a changed signature are each refused. Relay tests: a reader's `ops` gets
  `forbidden` and is not logged. A reader still receives ops and presence. A `hello` without a token is refused when
  a key is set. A server test: a disallowed `Origin` cannot upgrade.
- **Done when:** the tests pass. `npm run dev` still works with no key. The README says how to make a link. No key or
  token is in the repo or in test output.
- **Depends on:** nothing. Should merge before the relay listens on any address but `127.0.0.1`.
- **Risk:** a key or token leaking into the repo, a log line or test output. A token in the URL fragment is never
  sent to a server, but it is kept in the browser history. Raises the protocol version (see the rules above).
- **Out of scope:** revoking single links, accounts, rate limits.

## B7. Measure what tombstones cost

- **Branch:** `chore/bench-tombstones`
- **Goal:** decide with numbers whether dropping the text of deleted characters is worth it
  (`docs/SYSTEM-DESIGN.md`, section 6.4, option B).
- **Design:** a benchmark only. On automerge-paper and friendsforever, report: share of items that are tombstones,
  share of runs that are all deleted, snapshot bytes with and without the deleted characters' text, store heap with
  and without it. Also search the code for any read of a deleted item's `content` and list each place. Yjs can drop
  old content of deleted items and says to turn that off to restore old versions (`docs/SYSTEM-DESIGN.md`, section
  6.9), so option B is a known choice; the open question is what it saves here.
- **Files likely touched:** a new script under `packages/core/bench/`, a `bench:tombstones` entry in `package.json`,
  `docs/BENCHMARKS.md`.
- **Test that proves it:** the script exits with 0 on both traces in under a minute, and two runs give the same
  item counts and the same byte sizes (they do not depend on timing).
- **Done when:** the numbers and the list of reads are in `docs/BENCHMARKS.md`, with one line of recommendation:
  build option B or not. Cris decides.
- **Depends on:** nothing.
- **Risk:** low. It changes no shipped code.
- **Out of scope:** changing the snapshot format.

## B8. Compact ops on the wire and in the log (future, design only)

Not scheduled (Cris, 2026-12-14): design it later, after phase 2.

- **Branch:** `feat/compact-ops`
- **Goal:** one op per character costs about 205 bytes each in the log and on the wire. Decide how to send and store
  typed runs as one op, the way the snapshot stores runs.
- **Design:** this brief writes the design, not the code. A new section in `docs/DESIGN.md` that answers: the run
  rule (it must be the same `canJoin` rule the tree store uses), how the relay's causal check accepts a run, how an
  old log still loads, what the protocol version change is, and the test plan for the code PR that follows.
- **Files likely touched:** `docs/DESIGN.md` only.
- **Test that proves it:** none. It is a design.
- **Done when:** the section answers all five points and Cris says yes to it. Then a new code brief is written from
  it.
- **Depends on:** Cris's yes to designing it at all (`docs/SYSTEM-DESIGN.md`, section 9). Best after B5, so the log
  format changes once at a time.
- **Risk:** it touches the core, the protocol, the relay and the log format at once. It is the largest win for disk
  and bandwidth, and also the largest change.

## B9. Take a snapshot by log bytes, not op count

- **Branch:** `feat/snapshot-by-size`
- **Goal:** make the log cut in B5 pay off. With today's rule the kept log would still be 9 to 15 times the snapshot
  (`docs/SYSTEM-DESIGN.md`, section 6.2, "Why the snapshot rule changes first").
- **Design:** a snapshot is due when the log bytes since the last snapshot reach `k` times that snapshot's bytes, and
  at least `snapshotEvery` ops. With no snapshot yet, today's rule stands. The relay keeps a running count of tail
  bytes (the length of each logged line), reset when a snapshot is saved, and rebuilt during the replay on open. It
  keeps the byte length of the snapshot it last saved or loaded. `k` is a named constant next to `SNAPSHOT_EVERY`,
  picked from 2, 4 and 8 with `npm run bench:relay`.
- **Files likely touched:** `packages/server/src/snapshot.ts` (`snapshotDue`), `packages/server/src/relay.ts`,
  `packages/server/test/snapshot.test.ts`, `packages/server/bench/bulk.ts`.
- **Test that proves it:**
  1. A table test for `snapshotDue` with bytes: below `snapshotEvery` ops never due, at `k` times the bytes due, just
     under not due.
  2. A relay test with a memory store: one agent types 50,000 ops. After every batch, the tail bytes are at most `k`
     times the last snapshot's bytes plus one batch.
  3. A restart test: close and open the relay partway. The tail byte count after open equals the count before.
- **Done when:** the three tests pass. `docs/BENCHMARKS.md` has, for `k` = 2, 4 and 8, the number of snapshot builds
  and the ops per second on the 320,000 op run, next to today's. `docs/DESIGN.md` says which `k` and why.
- **Depends on:** nothing. Must merge before B5.
- **Risk:** more snapshot builds than today on a document with a long edit history. The cost per op stays constant,
  but check that throughput does not drop more than about 10 percent. B1 changes the same code (see B1).
- **Out of scope:** the cut itself (B5).

## B10. Measure keystroke to screen

- **Branch:** `chore/latency-e2e`
- **Goal:** NFR2 (local frame under 16 ms) and NFR3 (other tab under 200 ms at p95) are targets with no measurement.
  Measure them so later PRs can be checked against them.
- **Design:** a Playwright test with two pages on the local relay, like `e2e/network.e2e.ts`. Page A types 200
  characters 50 ms apart. Page A records when each key's input event fires and the next animation frame after it.
  Page B records when each character appears in its editor with a `MutationObserver`, not by polling. Both pages run
  in one browser on one machine, so their clocks agree. Open each page in its own browser context, so neither is a
  hidden tab, since a hidden tab gets its frames and timers slowed. Report p50 and p95 for both. A second case does
  the same on a document loaded from a large snapshot.
- **Files likely touched:** new `e2e/editor.latency.ts`, a `latency` project in `playwright.config.ts` (the same way
  the `walkthrough` project is kept apart), an `e2e:latency` entry in `package.json`, `e2e/helpers.ts`,
  `docs/BENCHMARKS.md`.
- **Test that proves it:** the test asserts loose limits that catch a large regression without failing on a slow CI
  machine: local p95 under 50 ms and other tab p95 under 500 ms. The real numbers go into `docs/BENCHMARKS.md`.
- **Done when:** `npm run e2e:latency` passes twice in a row locally. `npx playwright test --list` does not list the
  new file, so `npm run e2e` and CI are unchanged. The numbers are recorded with sample size, p50, p95, max, the
  machine and the browser version, and the NFR2 and NFR3 rows in `docs/SYSTEM-DESIGN.md` show them.
- **Depends on:** nothing.
- **Risk:** timing tests are noisy. The file name keeps it out of `npm run e2e`, so it never blocks a merge. Run it
  by hand.
- **What could break:** a frame time measured from the input event misses work the browser does after it, so the
  local number can read low. Record it as "input to next frame" and do not call it the full time to screen.
- **Out of scope:** latency over a real network. One machine is the baseline.

## B11. Undo and redo in the core

- **Branch:** `feat/undo-core`
- **Goal:** the logic for FR11 with no UI. After this PR nothing changes for a person; the next brief wires the keys.
- **Design:** `docs/SYSTEM-DESIGN.md`, section 6.8. A new `UndoManager` in `packages/core/src/undo.ts` that wraps one
  `Doc`. It records only local actions: `record(ops)` takes the ops of one local action (the return of `Doc.insert` or
  `Doc.delete`) as one entry. For a delete it also keeps the deleted text and the left anchor (`Doc.anchorAt` before
  the delete). `undo()` makes and applies the inverse as new local ops and returns them; `redo()` does the same for
  the last undo. A new local action clears the redo list. Remote ops are never recorded. The list keeps at most 500
  entries and drops the oldest (section 6.9 says why). No clock, no randomness (NFR11). If `Doc` has no way to tell
  whether an ID is still visible, add a small `Doc.isVisible(id)` with its own test.
- **Files likely touched:** new `packages/core/src/undo.ts`, `packages/core/src/index.ts` (export),
  `packages/core/src/doc.ts` (only if `isVisible` is needed), new `packages/core/test/undo.test.ts`.
- **Test that proves it (write these first):**
  1. Type "hello", undo: text is "". Redo: "hello".
  2. Delete "ell" from "hello", undo: "hello" again. Redo: "ho".
  3. Two replicas: A types "abc", B types "X" between "a" and "b", A undoes. Both replicas end at "X" after sync: A's
     text is gone, B's stays.
  4. A deletes "b" from "abc", B deletes "a" and "c", A undoes. Both end at "b".
  5. A property test over fuzz seeds, built like `packages/core/test/fuzz.test.ts` (`generate`, `SimNetwork`,
     `check`): random local and remote edits with random undo and redo. All replicas
     converge, and undo never removes a character that another agent inserted.
  6. A types "ab", undoes, B types "X" where "ab" was, A redoes. Both replicas show "ab" and "X", in the same order.
  7. Type an emoji with a skin tone (several code points), undo, redo: the text is whole after each step.
  8. `undo()` with an empty list returns `[]` and changes nothing. After 501 recorded actions, 500 undos work and the
     501st returns `[]`.
- **Done when:** all eight tests pass. `npm run fuzz` passes. `npm run bench` shows no change on the editing traces,
  since nothing records unless asked. The PR records the time to undo a 10,000 character paste, which must be under
  16 ms (NFR12). `docs/DESIGN.md` gets an "Undo" section that points to 6.8.
- **Depends on:** nothing.
- **Risk:** an undo that deletes by position instead of by ID would remove someone else's text. Test 3 and the
  property test are the guard.
- **What could break:** an insert that someone else already partly deleted: undo deletes only the IDs still
  visible, and an undo with nothing left to delete still counts as one step. Undo ops must carry the replica's own
  next seq and clock, or the relay refuses them as out of order. The property test checks that each op from `undo()`
  and `redo()` has `id.seq` equal to `nextSeq` of its replica's version before it, the rule the relay uses. Ops
  made by `undo()` and `redo()` must not clear the redo list.
- **Out of scope:** keys and editors (B12), grouping typed characters, keeping the list across a reload.

## B12. Undo and redo keys in both editors

- **Branch:** `feat/undo-keys`
- **Goal:** a person presses Ctrl+Z (Cmd+Z on a Mac) to take back their own last action, and Ctrl+Shift+Z or Ctrl+Y
  to put it back, in both the CodeMirror editor and the textarea (FR11).
- **Design:** today both editors cancel the browser's undo with `isHistoryInput` in `packages/client/src/editor.ts`.
  Instead of only cancelling it, call `UndoManager.undo()` or `redo()` from B11 and let the binding show the result,
  as it shows any local edit. Each local editor transaction is one undo entry. Then merge runs of typed characters
  into one entry: consecutive single character inserts at adjacent positions, with no other local action between,
  and less than 500 ms apart, the same default as Yjs (section 6.9). A caret move, a paste, a delete or any other
  local action ends the entry. The clock lives in the client, not the core. Ops made by undo go through the same
  offline queue and sync as any local edit, so nothing in the relay or the protocol changes.
- **Files likely touched:** `packages/client/src/editor.ts`, `packages/client/src/editor-cm.ts`,
  `packages/client/src/editor-textarea.ts`, `packages/client/src/binding.ts`,
  `packages/client/src/textarea-binding.ts`, `packages/client/src/main.ts`, `e2e/input.e2e.ts`, the README limits.
- **Test that proves it (write these first):**
  1. Replace the browser test "the undo and redo keys change nothing" in `e2e/input.e2e.ts`: in both editors, type a
     word, press Ctrl+Z, the word is gone in this tab and in a second tab. Press Ctrl+Shift+Z, it is back in both.
  2. A browser test: tab A types "abc", tab B types "X" in the middle, tab A presses Ctrl+Z. Both tabs show "X".
  3. A unit test for the grouping with a fake clock: "hello" typed fast is one undo entry; typed with a 1 s pause
     after "he" is two; "he", a caret move, then "llo" is two.
- **Done when:** the three tests pass with `npm run e2e`, and `npm test` passes. `docs/DESIGN.md`, M5, says the undo
  keys now undo by ID and links the "Undo" section. The README no longer lists "no undo" as a limit.
- **Depends on:** B11.
- **Risk:** the browser may still run its own undo in some path that is not a `beforeinput` event. Keep cancelling
  the native one, and test both editors.
- **What could break:**
  - One key press can reach both the CodeMirror keymap and `beforeinput`, which would undo twice. Handle it in one
    place and test that one press undoes one entry.
  - A Mac uses Cmd, not Ctrl. Press `ControlOrMeta+z` in the Playwright tests so they cover both.
  - Undo from the browser's right click menu arrives as `historyUndo` with no key; it must take the same path.
  - While an input method is composing (Chinese, Japanese, Vietnamese), do not record half finished text as an entry.
  - After undo, put the caret where the change was, not at the end of the text.
  - Undo while offline must queue and sync on reconnect; add that case to test 1 with the network cut.
- **Out of scope:** an undo button in the page, keeping the list across a reload.

