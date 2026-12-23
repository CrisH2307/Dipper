# Build briefs

One brief per PR from the build plan in `docs/SYSTEM-DESIGN.md`, section 8. Each brief is meant to be picked up on
its own by one agent in one session: read it, read the sections it links, write the test first, build it, check the
done list, open the PR. Every PR must leave the app working.

The briefs are numbered in the order they were written, not the order to build them. Build order, by phase:

- **Phase 1, finish the MVP:** B10, B27, B11, B12, B24, B25, B26, B2, B1, B33.
- **Phase 2, harden storage:** B7, B28, B3, B9, B4, B5, B8, B34, B29.
- **Held, built only when their brief says so:** B30, B31, B32. B27 decides for all three, and B32 is also needed
  before B22.
- **Phase 3, online for friends, free (Cris's answers, 2026-12-21):** step 1 on Cris's Mac: B13, B6, B14, B15, B16.
  Step 2 on Cloudflare's free plan: B22, B23. Plan in `docs/DEPLOYMENT.md`.
- **Phase 4, phones, web app with no store (Cris's answers, 2026-12-21):** B17, B18, B19, B20, B21.
- **Future, kept and not scheduled:** designs only, in `docs/SYSTEM-DESIGN.md`, section 8.3. No brief yet.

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
- What ships is the text editor alone (Cris, 2026-12-22). The comparison page, the fault lab and any other page
  that simulates or explains Dipper are for study under `npm run dev`. They never enter the product build
  (`npm run build:client`), and no product feature is built on them or links to them.
- B2, B4, B6, B24, B26, B29 and the code part of B8 each raise the protocol version. Raise it by one from what is
  on `qa` when the branch is cut, and again on rebase if another of them merged first. A number is never reused.
- A brief that adds or changes an algorithm in the core adds or updates its note in `docs/DESIGN.md`: what it
  guarantees, its cost in time and memory, and the test that proves it (NFR27).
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

## B6. Signed links for read or write access (phase 3)

Moved into phase 3 (`docs/DEPLOYMENT.md`, section 7, decided 2026-12-21): Dipper goes on the internet, and the relay
must not listen on a public address without it. Build it after B13.

- **Branch:** `feat/join-token`. Built in three parts, each on the one before. Part 1, `feat/join-token`: the
  token, the roles and the relay's check, with nothing switched on yet. The design as built is `docs/DESIGN.md`,
  "Links that carry a key (B6)". As built, the end of a token (`exp`) is in seconds, and a token that ran out is
  reported as such (its signature was right, so that gives nothing away).
  Part 2, `feat/join-token-relay`: `DIPPER_KEY`, `DIPPER_ORIGINS`, the rule that a relay without a key starts only
  on this machine's own address, and `scripts/make-link.mjs` (`npm run link`). As built, a socket that names no
  `Origin` is taken (it is a program, which can name any), and the start rule is inside `startServer`.
  Part 3, `feat/join-token-page`: the page reads the key from `#t=`, sends it in every hello, and offers only what
  the welcome's role allows (`client/src/rights.ts`). As built, a page with a key in its link takes no edits until
  the relay has answered once, and the start page's delete sends the key of the row's own link.
- **Goal:** nobody without a link can read or write a document (NFR9). Needed before the relay listens on anything
  but `127.0.0.1`.
- **Design:** `docs/SYSTEM-DESIGN.md`, section 6.5. Token is `payload.signature`, both base64url, payload
  `{doc, role, exp}`, signature HMAC-SHA256 with the key from `DIPPER_KEY`, checked with `node:crypto`
  (`timingSafeEqual`). Sent in `hello`. The page reads it from the URL fragment `#t=`. New error code `forbidden`.
  Readers may not send `ops`, and once B24 and B26 exist, not `meta` or `delete` either. A third role, `owner`, may
  do everything a writer may and is the only one that may send `delete` (`docs/SYSTEM-DESIGN.md`, section 6.11).
  The upgrade checks `Origin` against `DIPPER_ORIGINS`. No key set: today's behaviour,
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
- **Depends on:** B13, so the `Origin` check and the links use the one deployed address (`https://<host>/?doc=...#t=...`).
  Must merge before the relay listens on any address but `127.0.0.1`.
- **Risk:** a key or token leaking into the repo, a log line or test output. A token in the URL fragment is never
  sent to a server, but it is kept in the browser history. Raises the protocol version (see the rules above).
- **Out of scope:** revoking single links, accounts, rate limits.

## B7. Measure what tombstones cost

- **Branch:** `chore/bench-tombstones`
- **Goal:** decide with numbers whether dropping the text of deleted characters is worth it
  (`docs/SYSTEM-DESIGN.md`, section 6.4, option B).
- **Design:** a benchmark only. On automerge-paper and friendsforever, report: share of items that are tombstones,
  share of runs that are all deleted, snapshot bytes with and without the deleted characters' text, store heap with
  and without it. Also search the code for any read of a deleted item's `content` and list each place. Also record
  how many agents the version vector of each trace holds and the bytes of a `hello` that carries it
  (`docs/SYSTEM-DESIGN.md`, section 6.10, row 6). Yjs can drop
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

## B8. Compact ops on the wire, in the log and in memory (phase 2, design first)

Moved from future into phase 2 (Cris, 2026-12-21). It is the largest measured gap between Dipper and the libraries
(`docs/SYSTEM-DESIGN.md`, sections 6.10 and 6.13). Two PRs: the design, then the code after Cris's yes.

- **Branch:** `docs/compact-ops-design` for the design, then `feat/compact-ops` for the code.
- **Goal:** one op per character costs about 205 bytes in the log and on the wire, and about 300 bytes in the memory
  of a tab. Decide how to send, store and keep a typed run as one op, the way the snapshot stores runs, and reach
  the two targets B28 proposes (bytes per op on the wire, heap for automerge-paper).
- **Design:** the first PR writes the design, not the code. A new section in `docs/DESIGN.md` that answers: the run
  rule (it must be the same `canJoin` rule the tree store uses), how a run of deletes is written, how the relay's
  causal check accepts a run, how `Doc` keeps its log as runs so that a tab holds no object per character, how an
  old log and an old archive still load, what the protocol version change is, how the undo list (B11) and the
  start over path (B4) see runs, how an object ID and a kind would later fit into an op and a snapshot without
  building them (`docs/SYSTEM-DESIGN.md`, section 6.15), and the test plan for the code PR. JSON stays the format
  in this brief; a binary form is a later question that the numbers decide.
- **Files likely touched:** `docs/DESIGN.md` only, in the first PR.
- **Test that proves it:** none for the design. The test plan it writes must include: the fuzzer runs with runs on,
  a log written before the change loads to the same document after it, and the B28 script shows the two targets
  are met.
- **Done when:** the section answers every point and Cris says yes to it. Then a code brief is written from it and
  takes the number B34.
- **Depends on:** B28, for the targets. Best after B5, so the log format changes once at a time.
- **Risk:** it touches the core, the protocol, the relay and the log format at once. It is the largest win for disk,
  bandwidth and memory, and also the largest change. That is why the design is its own PR.
- **Out of scope:** a binary format, compression of the archive, keeping no CRDT structure between merges
  (`docs/SYSTEM-DESIGN.md`, section 6.13, a design note only if Cris asks).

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


## Phase 3 and 4: online for friends, then phones

The plan, the hosting choice and the requirements (FR14 to FR20, NFR13 to NFR22) are in `docs/DEPLOYMENT.md`. B6
above moves from future into phase 3, after B13. The relay must never listen on a public address without it.

## B13. One port for the page, the relay and a health check

- **Branch:** `feat/one-port`. Built. The design as built is `docs/DESIGN.md`, "One port (B13)".
  Three things differ from the text below. `ws` gets `noServer` and this file decides which paths may become
  sockets, because the `path` option takes one path and dev needs two. The bare path is taken only while
  `STATIC_DIR` is unset. And the 503 of `/healthz` is tested with the data folder removed as well as read only,
  because a test that runs as the administrator can write to a read only folder.
- **Goal:** a deployed Dipper is one address. The relay process also serves the built web app and `GET /healthz`,
  and takes WebSockets only on `/ws`. The page finds the relay on its own origin with no setting.
- **Design:** `server.ts` makes a `node:http` server and hands it to `new WebSocketServer({ server, path: '/ws',
  maxPayload })`. New option `staticDir` (from `STATIC_DIR`, unset in dev): when set, `GET` and `HEAD` serve files
  from it, `/` is `index.html`, unknown paths are 404, and a path that resolves outside `staticDir` is 404. A small
  table of content types (html, js, css, svg, png, webmanifest, json). Files under `assets/` get a one year cache
  header, `index.html` gets `no-cache`. `/healthz` answers 200 `{"ok":true}` when a probe file in `DATA_DIR` can be
  written, else 503. In `config.ts`, the default relay is `${wss or ws}://${page.host}/ws` when the page is not the
  Vite dev server, and `ws://<hostname>:8787` as today when it is (`import.meta.env.DEV`). `?relay=` still wins.
  The relay keeps accepting the bare path in dev, so `npm run dev` and every e2e test are unchanged. No new
  dependency.
- **Files likely touched:** `packages/server/src/server.ts`, new `packages/server/src/static.ts`,
  `packages/server/src/main.ts` (`STATIC_DIR`), new `packages/server/test/static.test.ts`,
  `packages/client/src/config.ts`, `packages/client/test/config.test.ts`, `docs/DESIGN.md`.
- **Test that proves it:** `static.test.ts` against a temp folder: `/` gives `index.html` with `text/html`, an asset
  gives its type and the long cache header, `/../package.json`, `/%2e%2e/package.json` and `/assets/../../x` all give
  404, `/healthz` gives 200, and 503 once `DATA_DIR` is made read only. A socket on `/ws` gets a `welcome`; a socket
  on `/other` is refused. `config.test.ts`: an `https:` page on `dipper.example.com` gives `wss://dipper.example.com/ws`, a
  dev page gives today's address, `?relay=` still wins.
- **Done when:** the tests pass, `npm run e2e` passes unchanged, and `npm run build:client` then `STATIC_DIR=...
  npm run dev:server` serves a page that edits with a second tab (steps in the PR).
- **Depends on:** nothing.
- **Risk:** path traversal in hand-written file serving. Resolve the path, then check it starts with the resolved
  `staticDir` plus a separator, and test the encoded forms.
- **What could break:** the walkthrough and e2e projects start the relay on a bare port. Keep that path working in
  dev, or change the helpers in the same PR.
- **Out of scope:** compression, a CDN, HTTP/2.

## B14. Limits on sockets and messages

- **Branch:** `feat/relay-limits`
- **Built (2026-12-23).** As planned, with one change that the measurement asked for: a socket over its message
  rate is not closed with 1008. The relay stops reading from it until its debt is earned back. One paste of
  130,000 characters is 260 messages at once, so closing would cut off a real page, which then sends the same
  again. The numbers and the options are in `docs/DESIGN.md`, "Limits (B14)". The limit on waiting bytes
  (below, "Open") is built too: `DIPPER_MAX_WAITING_MB`, 128 by default.
- **Goal:** on the internet, one person or a broken page must not exhaust the relay (NFR21).
- **Design:** in `server.ts`, not in `Relay`, so the relay stays clockless. Limits, each overridable by an
  environment variable: 200 sockets in all, 20 per client address, 50 messages a second per socket with a burst of
  200 (token bucket, clock injected for tests). Over a limit at upgrade: refuse with HTTP 503 (all) or 429 (per
  address). Over the message rate: close with 1008 and a reason. The client address is the socket's remote address,
  or a header named in `DIPPER_TRUST_PROXY` only when that is set, because anyone can send such a header to a relay
  that is not behind that proxy. Behind Funnel all sockets may come from the Mac itself, so the per-address limit
  can be turned off there and the totals still apply. The client already retries with backoff, so a closed socket comes back slowly.
- **Files likely touched:** `packages/server/src/server.ts`, new `packages/server/src/limits.ts`, new
  `packages/server/test/limits.test.ts`, `packages/server/src/main.ts`, `docs/DESIGN.md`.
- **Test that proves it:** with a limit of 2 per address, the third socket is refused and the first two still work.
  The header is ignored unless trust is set. A socket that sends 300 messages in one fake second is closed; one that
  sends 40 a second for a minute is not. A large paste from the e2e suite (one batch frame) is under the limits.
- **Done when:** tests pass, `npm run e2e` passes, `npm run bench:relay` unchanged within noise.
- **Depends on:** B13 (same file).
- **Risk:** a limit too low cuts off a real burst, for example the offline queue sending many batches on reconnect.
  Count frames, and check what `sync.ts` sends after a long offline session before picking the numbers.
- **Out of scope:** limits on document size or count, per account limits.
- **Open, found by B27 on 2026-12-22, not decided:** the relay keeps without limit what a client has not read
  (`docs/BENCHMARKS.md`, "Load", "A client that stops reading"). A limit on waiting bytes per socket would fit in
  this brief: close the socket over the limit, and the client connects again and asks for what it lacks.

## B15. Drop sockets that went silent

- **Branch:** `fix/drop-dead-sockets`
- **Built (2026-12-23).** As planned, with one addition: any message from a socket counts as a sign of life, not
  only the answer to a ping. With the pace of B14 that answer can wait half a minute behind the frames of a large
  paste. `docs/DESIGN.md`, "Sockets that went silent (B15)".
- **Goal:** a phone that sleeps or loses signal can leave its socket open on the relay, and its caret stays on
  everyone's screen. The relay finds such sockets and drops them within about a minute (B2 left this out).
- **Design:** `ws` pings: every 30 s, terminate each socket that did not answer the last ping, then ping the rest.
  Browsers answer protocol pings by themselves, so the client does not change. Terminate fires `close`, which
  already calls `relay.disconnect`, which removes the presence. The interval is a server option so tests can use a
  short one.
- **Files likely touched:** `packages/server/src/server.ts`, `packages/server/test/presence.test.ts` or a new
  `server.test.ts`.
- **Test that proves it:** a raw `ws` client with auto pong off joins a document and sets a caret. With a 50 ms
  interval, within 150 ms the other client of the room sees the caret removed and the socket is gone. A normal
  client stays connected for 20 intervals.
- **Done when:** the tests pass, the timer is cleared on `close()` (no open handle after the test), `npm run e2e`
  passes.
- **Depends on:** B13.
- **Risk:** a client whose main thread is blocked still answers pings (the browser does it), so this does not
  replace B2, which catches the other direction.
- **Out of scope:** any change to the client.

## B16. Share from Cris's Mac, with logs and a runbook

- **Branch:** `chore/share-from-mac`
- **Built (2026-12-23), the part in the repo.** `npm run share`, the `DIPPER_PUBLIC` rule, the log, the smoke script
  (also in CI) and the runbook. Three additions: a `delete` line in the log, a `leave` line for every session the
  relay ends when it stops, and the limit per address off under `npm run share`. One limit: a failure is logged
  without its message, because a message can quote a file. Still open, and Cris's to do: every step on the Mac, and
  the phone check. `docs/DESIGN.md`, "Logs and the share start (B16)".
- **Goal:** step 1 of the free plan (`docs/DEPLOYMENT.md`, 3.5). One command builds the page and starts the relay on
  Cris's Mac, Tailscale Funnel puts it at a fixed `https://` name, and Cris sees what it does in its logs (FR14,
  NFR19, NFR22). The agent writes the files and checks them locally; Cris turns Funnel on with his own account.
- **Design:** `docs/DEPLOYMENT.md`, sections 3.5 and 5. A script `npm run share` runs `build:client`, then starts the
  server with `STATIC_DIR` set to the build, `HOST=127.0.0.1`, `PORT=8787`, `DATA_DIR` from the environment (default
  a folder in the home directory, never inside the repo) and `DIPPER_PUBLIC=1`. With `DIPPER_PUBLIC=1` the server
  refuses to start without `DIPPER_KEY` and `DIPPER_ORIGINS`, because behind Funnel it listens on `127.0.0.1` yet is
  public, so B6's address check alone would not catch it. Logs: one JSON line per event from `main.ts` and
  `server.ts` (start, socket open and close with document name and room size, refusals with code, store and snapshot
  failures). Never document text, ops, tokens or keys. `docs/DEPLOY-MAC.md` is the runbook: install Tailscale, turn on
  MagicDNS and HTTPS, make `DIPPER_KEY` once and keep it in a file outside the repo, set `DIPPER_ORIGINS` to the
  `ts.net` name, start `npm run share`, turn Funnel on for port 8787, make a link with `scripts/make-link.mjs`, turn
  Funnel off, copy `DATA_DIR` to a backup folder, and the restore drill. Each `tailscale` command is checked against
  Tailscale's docs on the day it is written.
- **Files likely touched:** `package.json` (script), `packages/server/src/main.ts`, `packages/server/src/server.ts`,
  new `packages/server/src/log.ts`, new `packages/server/test/log.test.ts`, new `scripts/smoke-share.mjs`,
  `docs/DEPLOY-MAC.md`, `README.md`.
- **Test that proves it:** `scripts/smoke-share.mjs` runs the share start with a temp `DATA_DIR` and a throwaway key,
  waits for `/healthz`, opens `/` and checks it is the editor page, opens a socket on `/ws` with a token from
  `make-link.mjs`, sends ops, restarts the server, and checks the ops are still there. Then it greps the log for the
  typed text and the token and fails if either is found (NFR22). A test that `DIPPER_PUBLIC=1` with no key exits with
  a clear message and opens no port.
- **Done when:** the smoke script passes locally and in CI. `docs/DEPLOY-MAC.md` is complete enough that Cris can
  follow it without asking. Then, with Cris, one check by hand: a phone on mobile data opens the `ts.net` link and
  edits with a laptop. That check settles whether WebSockets pass through Funnel, which Tailscale's page does not
  state. If they do not, stop and report; option C in `docs/DEPLOYMENT.md` 3.3 is the fallback for a test evening.
- **Depends on:** B6, B13, B14, B15.
- **Risk:** the agent never runs `tailscale funnel` or signs in to Cris's account. No key or token in the repo, logs
  or test output. Funnel is in beta, with bandwidth limits it does not publish.
- **Out of scope:** Cloudflare (B22, B23), a custom domain, starting at login, an uptime monitor.

## B17. A page that fits a phone

- **Branch:** `feat/mobile-layout`
- **Goal:** FR16 and NFR18: the editor page works from 360 px wide, by touch, and the on-screen keyboard never hides
  the caret.
- **Design:** CSS only where it can be. The editor fills the screen below a one line toolbar. The demo controls
  (second tab link, go offline, ordering) move into a menu on narrow screens. Status stays visible. Tap targets at
  least 44 by 44 px. Viewport tag adds `interactive-widget=resizes-content`. On iOS, keep the caret in view when
  `visualViewport` resizes. Respect `env(safe-area-inset-*)`. Playwright gets two new projects, `mobile-chrome`
  (Pixel 7) and `mobile-webkit` (iPhone 15), that run a new `e2e/mobile.e2e.ts` only.
- **Files likely touched:** `packages/client/index.html`, `packages/client/src/style.css`,
  `packages/client/src/main.ts`, `playwright.config.ts`, new `e2e/mobile.e2e.ts`, new `docs/PHONE-CHECKS.md`.
- **Test that proves it:** `mobile.e2e.ts` on both projects: at 360 by 740 the page has no sideways scroll
  (`scrollWidth <= innerWidth`), every button is at least 44 px both ways, tapping the editor and typing shows the
  text in a second page, and the status is on screen. Written first, it fails on today's layout.
- **Done when:** the test passes in both mobile projects, `npm run e2e` (desktop) passes unchanged, and
  `docs/PHONE-CHECKS.md` has a by-hand list for a real iPhone and a real Android phone (open a link, type, rotate,
  keyboard up and down, lock and unlock), with the result of one run in the PR.
- **Depends on:** nothing. Better after B13, so the by-hand run can use the deployed address.
- **Risk:** Playwright's WebKit is not iOS Safari. The by-hand list is the real check.
- **Out of scope:** undo buttons (B18), install (B21), a dark theme.

## B18. Back from sleep at once, and undo buttons

- **Branch:** `feat/phone-resume-undo`
- **Goal:** FR18, NFR15: a phone that comes back from sleep or another app is live within 2 s. FR16: undo and redo
  by touch.
- **Design:** in `sync.ts`, on `visibilitychange` to visible, `pageshow` with `persisted` (a page back from the
  back forward cache) and `online`: if the socket is not open, cancel the retry wait and connect now; if it is open,
  send a `ping` (B2), which closes it after the silence limit if it is dead. The events come in through the
  existing injected hooks so tests can fire them. Two toolbar buttons call the same undo and redo that B12 binds to
  the keys, and are disabled when there is nothing to undo or redo.
- **Files likely touched:** `packages/client/src/sync.ts`, `packages/client/test/sync.test.ts`,
  `packages/client/src/main.ts`, `packages/client/index.html`, `packages/client/src/style.css`, `e2e/mobile.e2e.ts`.
- **Test that proves it:** `sync.test.ts` with fake timers: a client in a 5 s retry wait connects at once on a
  visible event; on `online` likewise; a visible event with an open socket sends one `ping`; a hidden event does
  nothing. `mobile.e2e.ts`: type, tap Undo, the text is back in both pages; tap Redo, it returns; Undo is disabled
  on a fresh page.
- **Done when:** the tests pass and the by-hand list in `docs/PHONE-CHECKS.md` has "lock the phone for one minute,
  unlock, type: the other screen shows it within 2 s", run once on each phone.
- **Depends on:** B2, B12, B17.
- **Risk:** two events in a row (`visibilitychange` then `pageshow`) must not open two sockets. Test it.
- **Out of scope:** sending in the background (not possible on iOS).

## B19. Keyboards that compose

- **Branch:** `fix/ime-composition`
- **Goal:** FR17: Vietnamese Telex, Pinyin and Japanese kana keyboards give the right text, also while a friend
  edits the same document.
- **Design:** first measure, then fix. Playwright Chromium can drive a composition through the DevTools protocol
  (`Input.imeSetComposition`, then `Input.insertText`). In the textarea editor, track `compositionstart` and
  `compositionend`. While composing, remote changes are held and written into the textarea after `compositionend`,
  with the caret mapped as today. Local `input` events during the composition still make ops, so the other screen
  sees the letters form. Check CodeMirror with the same tests; change its binding only if a test fails.
- **Files likely touched:** `packages/client/src/editor-textarea.ts`, `packages/client/src/textarea-binding.ts`,
  `packages/client/test/textarea-binding.test.ts`, new `e2e/ime.e2e.ts`, `docs/DESIGN.md`.
- **Test that proves it:** `ime.e2e.ts`, for each editor: compose "Việt" from `V`, `i`, `e`, `e`, `j`, `t` style
  steps in page A while page B inserts text at the start of the document between two composition steps. After
  `compositionend`, both pages show the same text, which holds "Việt" once and B's text once. A binding unit test:
  a remote change during a composition is not written until the end. Written first; record whether it fails today.
- **Done when:** the e2e passes for both editors, and `docs/PHONE-CHECKS.md` gets one by-hand line: type Vietnamese
  with the phone's own keyboard while another device types.
- **Depends on:** B17 (the by-hand line runs on the phone layout).
- **Risk:** the DevTools composition is not a real phone keyboard; Android keyboards also compose plain English
  words. Keep the by-hand line. Do not block local input during a composition: only hold remote writes.
- **Out of scope:** spell check and autocorrect behaviour.

## B20. Keep a local copy of each document

- **Branch:** `feat/local-doc-copy`
- **Goal:** FR19: a document opened before shows its last known text with no signal, and can be edited. Today only
  unsent ops are stored, so an offline open shows nothing until the relay answers (`docs/DESIGN.md`, M6, the
  extension listed there).
- **Design:** after the page is live and idle for 2 s, and at most once every 30 s, save the document as a snapshot
  in the same format the relay writes (`encodeRuns`, `SNAPSHOT_FORMAT`) in a new IndexedDB store keyed by document
  and ordering. On open, load that snapshot first, then the queued ops, then connect; the handshake already sends
  the relay what it lacks and gets what the page lacks, so nothing new is needed on the wire. A saved copy that fails
  `assertSnapshotShape` or has another format is dropped. Writing is off the typing path.
- **Files likely touched:** `packages/client/src/indexeddb-storage.ts`, new `packages/client/src/local-copy.ts`,
  `packages/client/src/main.ts`, new `packages/client/test/local-copy.test.ts`, `e2e/network.e2e.ts`,
  `docs/DESIGN.md`, `docs/BENCHMARKS.md`.
- **Test that proves it:** unit: a document saved and loaded gives the same text and the same version vector; a bad
  saved copy is dropped. e2e: open a document, type, wait for the save, stop the relay, reload: the text shows and
  can be edited; start the relay: a second page sees the new edits. Written first, it fails today on the reload.
- **Done when:** the tests pass, `npm run fuzz` passes, and a measurement in `docs/BENCHMARKS.md` shows the save of
  the automerge-paper document and how long it blocks the main thread.
- **Depends on:** nothing. Before B21.
- **Risk:** the copy is a second store of the document in the browser, the cost the M6 notes named. A copy older
  than the relay's log is fine, because the handshake fills the gap. Saving a large document on the main thread can
  drop frames; measure it and, if over one frame, move the encode to a later idle callback.
- **Out of scope:** sharing a copy between tabs, clearing copies of documents not opened in months.

## B21. Add to Home Screen

- **Branch:** `feat/installable-app`
- **Goal:** FR20: Dipper installs to the home screen, opens full screen with its own icon, and opens offline.
- **Design:** `manifest.webmanifest` (name, short name, icons 192 and 512 px plus a maskable one, `display:
  standalone`, start URL keeps the query). A hand-written service worker, no library: on install it caches the
  built app shell (the file list comes from the Vite build manifest), serves it cache first, and drops old caches on
  activate. It never caches `/ws` or `/healthz`. The cache name holds the build hash, so a new deploy replaces it on
  the next visit. The page asks `navigator.storage.persist()` once and shows a line in the status if storage is not
  persisted. On iOS Safari, a one time hint says to use Share, then Add to Home Screen.
- **Files likely touched:** new `packages/client/public/manifest.webmanifest`, icons, new `packages/client/src/sw.ts`,
  `packages/client/vite.config.ts`, `packages/client/index.html`, `packages/client/src/main.ts`, new
  `e2e/install.e2e.ts`, `docs/DESIGN.md`.
- **Test that proves it:** `install.e2e.ts` against the built page served by the relay (B13): the manifest parses
  with the right fields; after a first load the service worker is active; with the context offline, a reload shows
  the editor and the last text (B20); after a new build with a changed file, the next visit serves the new file.
- **Done when:** the test passes, Lighthouse's installability check passes (result in the PR), and the by-hand list
  gets "add to home screen on iPhone and Android, open with flight mode on, type, turn flight mode off, the other
  screen shows it".
- **Depends on:** B13, B17, B20.
- **Risk:** a service worker that serves an old app shell forever is the classic mistake. The cache name per build
  and the test for a new build are the guard. A service worker only runs on `https` or `localhost`.
- **Out of scope:** push notifications, background sync, a store app.

## B22. The relay in a Durable Object (phase 3, step 2)

- **Branch:** `feat/edge-relay`
- **Goal:** prove that today's `Relay` runs for free on Cloudflare: one Durable Object per document, storage in its
  SQLite, sockets through the hibernation API, all run locally with `wrangler dev`. No account and no deploy in this
  brief (`docs/DEPLOYMENT.md`, 3.4 and 3.5).
- **Design:** new workspace `packages/edge`. A Worker serves the built client as static assets and sends `GET /ws`
  upgrades to the Durable Object named after the document. The object holds one `Relay` with a new
  `SqlOpLogStores`: an `OpLogStore` on the object's SQL storage, one row per `append` batch, snapshots split into
  rows small enough for the row size limit (read the limit on Cloudflare's page first). `Connection` wraps a
  hibernatable WebSocket. After hibernation the object is rebuilt with no sessions in memory, so each socket keeps
  its agent in its attachment, and `Relay` gets a small `resume(conn, agent)` that restores a session without a
  second `hello`; tests for `Relay` cover it. The token check and limits come from B6 and B14, moved into shared code
  where needed. Protocol pings use the runtime's automatic responses so they do not wake the object. Check against
  Cloudflare's docs, before coding, that the SQL API is synchronous; if it is not, stop and report, because `Relay`
  expects a synchronous store.
- **Files likely touched:** new `packages/edge/` (`worker.ts`, `room-object.ts`, `sql-store.ts`, `wrangler.toml`,
  tests), `packages/server/src/relay.ts` (`resume`), `packages/server/test/relay.test.ts`, root `package.json`,
  `docs/DESIGN.md`.
- **Test that proves it:** the existing store contract tests run against `SqlOpLogStores` too. Under `wrangler dev`,
  two clients edit one document, the object is evicted, a third client joins and gets the same text, and the first
  two keep editing without a new `hello`. A load script types for 10 minutes at the pace in `docs/DEPLOYMENT.md`
  2.3 and prints rows written per frame and requests used, which go into `docs/BENCHMARKS.md`.
- **Done when:** the tests pass, `npm run e2e` passes against `wrangler dev` with `?relay=`, and the measured numbers
  show a three person, two hour session stays under the free daily limits, or the report says by how much it does
  not.
- **Depends on:** B6, B14, B32. Also carries `meta`, `delete` and the document record from B24 and B26 into the
  object, with the record in the same SQLite.
- **Risk:** sessions after hibernation (the `resume` design). Rows written is the tightest free limit. B32 already
  writes one batch per window and acks only after the write, so NFR5 holds; the open question for this brief is
  which window keeps a busy evening under 100,000 rows (`docs/DEPLOYMENT.md`, 3.4), and whether an index entry
  counts as a second row.
- **Out of scope:** deploying (B23), a custom domain, many documents per object.

## B23. Deploy to Cloudflare for free, with backups

- **Branch:** `chore/edge-deploy`
- **Goal:** Dipper always on at a free `workers.dev` name, with a weekly backup Cris runs and a warning before a free
  limit is reached (FR14, NFR19, NFR20). The agent writes the files; Cris signs up and runs the first deploy.
- **Design:** `docs/DEPLOYMENT.md`, section 5, step 2. `wrangler.toml` for the free plan only (SQLite-backed objects,
  no paid feature). `DIPPER_KEY` set with `wrangler secret`, `DIPPER_ORIGINS` the `workers.dev` name. A `GET
  /backup/<doc>` route guarded by the key returns the newest snapshot and the log after it; `GET /backup` lists the
  documents. `scripts/backup-edge.mjs` saves every document into a dated folder on the Mac, in the file store's own
  format, so the Mac relay can open it. The object counts rows written per UTC day and logs a warning line at 80%
  of 100,000. Client address for B14 from `CF-Connecting-IP`, checked in Cloudflare's docs. `docs/DEPLOY-CLOUDFLARE.md`
  is the runbook: sign up (if the free signup asks for a card, stop), log in with `wrangler`, set the secret, deploy,
  make a link, `wrangler tail`, the weekly backup, the restore drill onto the Mac relay, and what happens past a
  daily limit. Each `wrangler` command is checked against Cloudflare's docs on the day it is written.
- **Files likely touched:** `packages/edge/`, new `scripts/backup-edge.mjs`, new `docs/DEPLOY-CLOUDFLARE.md`,
  `README.md`.
- **Test that proves it:** under `wrangler dev`, the backup route refuses a request with no key or a wrong key, and
  with the key the script saves documents that the Mac relay then opens with the same text. The rows counter logs the
  warning in a test with a small limit. Logs hold no text or token (same grep as B16).
- **Done when:** the tests pass and the runbook is complete enough for Cris to follow without asking.
- **Depends on:** B22, B16.
- **Risk:** the agent never runs `wrangler deploy` or logs in to Cris's account. The backup route is the one way to
  read every document, so it must refuse anything but the key, compared in constant time.
- **Out of scope:** Workers Paid, a custom domain, backups by schedule in the cloud.

## Documents, load and large documents (Cris's requirements, 2026-12-21)

The requirements (FR21 to FR23, NFR23 to NFR27) and the designs are in `docs/SYSTEM-DESIGN.md`, sections 6.10 to
6.15. The research behind them is `docs/research/bottlenecks.md`. B24 to B26 and B33 join phase 1, B27 runs right
after B10, B28 and B29 join phase 2, and B30 to B32 are held until B27 says they are needed.

## B24. A title for each document

- **Branch:** `feat/doc-title`
- **Goal:** FR21. A document has a title in any language, apart from its ID. Anyone who may write can rename it,
  everyone in the document sees the new title at once, and no link changes.
- **Design:** `docs/SYSTEM-DESIGN.md`, section 6.11. The ID is what `?doc=` carries today and never changes. The
  relay keeps one record per document next to the log: `<data>/<doc>.meta.json` with `{format, id, title, createdAt,
  updatedAt, deletedAt}`, written as a temp file, synced and renamed, like a snapshot. The time comes in as an
  argument from `main.ts`, so `Relay` itself has no clock. The stores get two methods for the record (read, write)
  on the `OpLogStore` side, with the memory store keeping it in a map. `welcome` gains `meta: {title}`. A new message
  `meta` goes both ways: a client sends `{t: 'meta', title}`, the relay checks it (1 to 200 characters after
  trimming, no line breaks), saves it and sends `meta` to everyone in the room, the sender included. The last rename
  to reach the relay wins: the relay is the one authority (NFR26), so there is no merge rule. A document with no
  record shows "Untitled". The page shows the title above the editor as a field that can be edited, sends `meta` on
  Enter or blur, shows the title in the tab, and disables the field while not live. Protocol version goes up by one.
- **Files likely touched:** `packages/core/src/protocol.ts`, `packages/server/src/store/types.ts`,
  `packages/server/src/store/file.ts`, `packages/server/src/store/memory.ts`, `packages/server/src/relay.ts`,
  `packages/server/src/main.ts`, `packages/client/src/sync.ts`, `packages/client/src/main.ts`,
  `packages/client/index.html`, tests beside each, `e2e/editor.e2e.ts`, `docs/DESIGN.md`.
- **Test that proves it:** written first. Store contract: a record saved is read back the same after a reopen, and
  a torn temp file leaves the old record. Relay: a `meta` from one client reaches the other and the sender; a title
  of 0 or 201 characters, or with a line break, is refused with `bad-message` and nothing is saved; a client that
  joins later gets the title in `welcome`; two renames in a row leave the second. e2e: tab A renames, tab B shows
  the new title, a reload of both still shows it, and the address of neither tab changed.
- **Done when:** the tests pass with `npm run build`, `npm run typecheck`, `npm test` and `npm run e2e`. A relay
  started on an old data folder opens every document as "Untitled" with no error.
- **Depends on:** nothing. Before B25 and B26.
- **Risk:** the first stored file that is not the log or a snapshot. A crash between the temp file and the rename
  must leave the old title, which the store test covers. Raises the protocol version (see the rules above).
- **What could break:** a title is text typed by a person and shown to others. Set it with `textContent`, never as
  HTML.
- **Out of scope:** renaming while offline, titles inside the CRDT document, a title in the link.

## B25. A start page with the documents on this device

- **Branch:** `feat/doc-list`
- **Goal:** FR22. Opening Dipper with no `?doc=` shows the documents opened on this device, newest first, and a New
  document button.
- **Design:** `docs/SYSTEM-DESIGN.md`, section 6.11. A new IndexedDB store keeps one row per document: `{id, title,
  lastOpened, link}`, where `link` is the address the document was opened with, so a signed link still opens it
  later (B6). The row is written when a document goes live and on every `meta`. With no `?doc=` the page shows the
  list in place of the editor: title, ID in small print, last opened, and a way to remove a row from the list
  (that is not a delete). New document makes a random ID of 16 characters from `a` to `z` and `2` to `7` with
  `crypto.getRandomValues`, in the client and not in the core, and opens `?doc=<id>`. Today a missing `?doc=` opens
  the document `demo` (`config.ts`). After this brief it opens the start page, and the README and the dev script
  point at `?doc=demo` where they relied on the default.
- **Files likely touched:** `packages/client/src/config.ts`, `packages/client/src/indexeddb-storage.ts`, new
  `packages/client/src/doc-list.ts`, `packages/client/src/main.ts`, `packages/client/index.html`,
  `packages/client/src/style.css`, new `packages/client/test/doc-list.test.ts`, `e2e/pages.e2e.ts`, `e2e/helpers.ts`,
  `README.md`, `scripts/dev.mjs`.
- **Test that proves it:** written first. Unit: opening three documents gives three rows, newest first; opening one
  again moves it to the top and makes no second row; a `meta` updates the row's title; a new ID passes
  `isValidDocName` and 1,000 new IDs are all different. e2e: the start page lists a document opened before with its
  title, a click opens it, New document opens an empty document whose ID is not `demo`.
- **Done when:** the tests pass, every existing e2e test still passes (those that relied on the default name now
  pass `?doc=`), and the start page works with the relay stopped, since the list is local.
- **Depends on:** B24, for the titles.
- **Risk:** a signed link kept in IndexedDB is a secret at rest on the device. It is already in the browser history
  (B6, Risk). Say so in `docs/DESIGN.md`. Removing a row removes the stored link.
- **Out of scope:** a list from the relay, search, folders, a list per person (needs accounts, FR13).

## B26. Delete a document

- **Branch:** `feat/doc-delete`
- **Goal:** FR23. The owner deletes a document. Nobody can open it after that. Nothing is removed from disk, so a
  mistake can be undone on the relay's machine.
- **Design:** `docs/SYSTEM-DESIGN.md`, section 6.11. A new message `{t: 'delete'}` from a client. The relay sets
  `deletedAt` in the record (B24), sends every session in the room the error `gone`, closes them and unloads the
  room. Every later `hello` for that ID gets `gone`. A new script `scripts/restore-doc.mjs <id>` clears `deletedAt`
  in the data folder and prints what it did; it refuses to run on an ID with no record. With no key set the relay
  listens only on `127.0.0.1`, so whoever can send `delete` is Cris. The page puts Delete on the start page row and
  in the document, behind a confirm that names the title. A tab that gets `gone` stops retrying, says the document
  was deleted, and keeps its unsent ops in the queue. Protocol version goes up by one (a new message and a new error
  code).
- **Files likely touched:** `packages/core/src/protocol.ts`, `packages/server/src/relay.ts`,
  `packages/server/src/store/file.ts`, `packages/server/src/store/memory.ts`, new `scripts/restore-doc.mjs`,
  `packages/client/src/sync.ts`, `packages/client/src/status.ts`, `packages/client/src/doc-list.ts`,
  `packages/client/src/main.ts`, tests beside each, `e2e/pages.e2e.ts`, `README.md`.
- **Test that proves it:** written first. Relay: after `delete`, both sessions get `gone` and are closed, a new
  `hello` gets `gone`, the log, snapshot and record files are still on disk, and `ops` sent after the delete are not
  logged. After the restore script, a `hello` gets a `welcome` with the same text and title. Client: on `gone` the
  sync client does not schedule a retry and the queue still holds the unsent ops. e2e: tab A deletes, tab B shows
  the deleted notice, the start page of tab A no longer lists the document.
- **Done when:** the tests pass, and the README says how to delete and how to restore.
- **Depends on:** B24. B6 (phase 3) guards the two new messages: with a key set, only a link with the role `owner`
  may send `delete`, and a reader may send neither `delete` nor `meta`.
- **Risk:** a delete is the one message that takes a document away from everyone. It must be refused from a reader
  once B6 exists; until then the relay is local only. The confirm must name the title, so a person does not delete
  the wrong row.
- **Out of scope:** removing files, a trash view, restoring from the page, delete on the Cloudflare relay (B22 adds
  the same message there).

## B27. Load test: 10, 50 and 100 people in one document

- **Branch:** `chore/load-test`
- **Goal:** NFR23 is a target with no measurement. Measure how long an edit takes to reach the others, and what the
  relay spends, with 10, 50 and 100 clients in one document, so that B30 to B32 are built only if the numbers ask
  for them.
- **Design:** `docs/SYSTEM-DESIGN.md`, section 6.12. A Node script starts the real relay process on a temp data
  folder and N clients in one second process, each a real `SyncClient` with the platform WebSocket and the
  memory queue storage, the way `packages/server/test/integration.test.ts` wires them. All clocks are on one
  machine. Each run lasts 60 s after a 10 s warm up. Cases: N of 10, 50 and 100, each with one tenth of the clients
  typing 5 characters a second at their own caret and every client moving its caret once a second; then the worst
  case, N of 100 with all 100 typing at one position. Each op carries nothing extra: the sender notes the send time
  by op ID, each receiver notes when `Doc` applied it, and the script joins the two. Report per case: delay p50, p95
  and max from send to applied at another client, ops per second in, frames per second out, relay CPU time from
  `process.cpuUsage()` of the relay process, event loop delay from `perf_hooks.monitorEventLoopDelay`, log bytes
  written, and whether all clients ended with the same text. The relay is not changed.
- **Files likely touched:** new `packages/server/bench/load.ts`, a `bench:load` entry in `package.json`,
  `docs/BENCHMARKS.md`, the NFR23 row in `docs/SYSTEM-DESIGN.md`.
- **Test that proves it:** the script exits 0 only if every client in every case ends with the same text, so it is
  also a convergence test under load. It asserts no delay limit, because the limit depends on the machine.
- **Done when:** `npm run bench:load` runs to the end twice. `docs/BENCHMARKS.md` has the table with the machine and
  the Node version, and one line per case that says whether NFR23 holds (p95 under 200 ms with 100 present and 10
  typing). If it does not hold, the PR says which of B30, B31 and B32 the numbers point at, and why.
- **Depends on:** nothing. Right after B10.
- **Risk:** 100 clients in the load script share CPU with the relay on one machine, so the numbers are a floor for
  the relay, not a promise for the internet. Say so next to the table. It changes no shipped code.
- **What could break:** a client that types at a caret another client just moved makes the same edits collide in
  one spot. That is the worst case on purpose. If it is slow in the core, not in the relay, record it against
  `docs/SYSTEM-DESIGN.md`, 6.10, row 5 and do not fix it here.
- **Out of scope:** browsers, a real network, more than one document, any change to the relay.

## B28. Yardstick: Dipper next to Yjs and Loro on one machine

- **Branch:** `chore/bench-yardstick`
- **Goal:** every comparison with a library in `docs/` uses numbers from other people's machines
  (`docs/research/bottlenecks.md`). Measure Dipper, Yjs and Loro on the same machine and the same traces, so that
  B8 has a target and "better" is a number.
- **Design:** a new private workspace `packages/yardstick` that nothing else imports and the client build never
  bundles. It depends on `yjs` and `loro-crdt` as development dependencies. This needs two things from Cris before
  any code: his yes to the two dependencies, and one changed line in `AGENTS.md`: "No CRDT, OT or sync library in
  shipped code. `packages/yardstick` may use them to compare." The script replays automerge-paper and
  friendsforever from `packages/core/bench/traces` into each of the three, one edit per transaction, with the
  repeat counts and warm up of `packages/core/bench/replay.ts`. Report per library and trace: time to apply all
  edits, time to load from its own saved form, heap after GC, process resident memory (Loro keeps its data outside
  the JavaScript heap), saved size, saved size after gzip, and average bytes per edit of the update sent to a peer.
  Record the exact versions. Check that all three end with the same text as the trace.
- **Files likely touched:** new `packages/yardstick/` (`package.json`, `run.ts`, `README.md`), a `bench:yardstick`
  entry in the root `package.json`, `package-lock.json`, `AGENTS.md` (the one line), `docs/BENCHMARKS.md`.
- **Test that proves it:** the script exits 0 only when the three final texts are equal for each trace. A test in
  `packages/client` or the build check shows that no file under `packages/client/dist` contains the string `yjs` or
  `loro`.
- **Done when:** the table is in `docs/BENCHMARKS.md` with machine, Node version and library versions, next to the
  "Yardsticks" section it replaces. The PR proposes the two numbers B8 must reach: bytes per op on the wire and
  heap for automerge-paper, each as a multiple of the best library here.
- **Depends on:** Cris's yes to the dependencies and the `AGENTS.md` line. Nothing in the code.
- **Risk:** an unfair race. Use each library the way its own documentation says, apply edits one at a time for all
  three, and write down every setting. Do not tune Dipper for the benchmark.
- **Out of scope:** Automerge and Diamond Types (a later row if wanted), any use of a library outside this package.

## B29. Send the join message in parts

- **Branch:** `feat/welcome-parts`. Built as three PRs, each on the one before: `feat/welcome-parts` (the core
  loads a snapshot in parts), `feat/welcome-parts-wire` (protocol, relay and page), `feat/welcome-parts-bench`
  (the measurement). The design is `docs/DESIGN.md`, "A snapshot in parts (B29)".
  As built, the `welcome` keeps the head of the snapshot (everything but the runs) and the ops after it, and each
  part is one WebSocket message, which is the turn the page gives the browser. Why: DESIGN, "Part 2 of 3".
  Built after it, outside the brief: the store takes a loaded snapshot a run at a time (`feat/load-by-runs`,
  DESIGN, "A load by runs"), which is what brings a join to 1,000,000 characters under 2 s.
- **Goal:** NFR24. A very large document must not arrive as one frame that the page parses in one go
  (`docs/SYSTEM-DESIGN.md`, 6.13 and 6.7).
- **Design:** the relay sends a `welcome` whose snapshot is larger than a limit (start with 256 KiB, set with
  `bench:relay`) as a `welcome` without the snapshot but with `parts: n`, followed by `n` messages
  `{t: 'welcome-part', index, runs}` that each carry whole runs, then the ops after the snapshot as today. The
  client collects the parts, loads each into the new `Doc` as it arrives, and gives the browser a turn between
  parts, so the status line can show "loading 3 of 12" and the page stays responsive. It becomes live only after the
  last part and the ops. A socket that closes between parts starts over from `hello`. Ops that arrive for the room
  while parts are being sent are held for that session and go out after the last part, in order.
  Protocol version goes up by one.
- **Files likely touched:** `packages/core/src/protocol.ts`, `packages/core/src/snapshot.ts` (load runs in steps),
  `packages/server/src/relay.ts`, `packages/client/src/sync.ts`, `packages/client/src/status.ts`, tests beside each,
  `packages/server/bench/bulk.ts`, `docs/DESIGN.md`, `docs/BENCHMARKS.md`.
- **Test that proves it:** written first. Core: a snapshot loaded in k parts gives the same document as loaded
  whole, for k from 1 to the number of runs, checked on fuzz generated documents. Relay: a join to a large document
  gets `parts` and exactly that many parts, and an op sent by another client during the parts arrives after them
  and is applied once. Client: a socket closed after part 2 of 5 ends in a full document after the retry, with no
  op twice. Bench: a generated document of 1,000,000 characters (a script that types and deletes at random
  positions from a fixed seed until the text is that long) loads with no single step longer than 50 ms in the client
  benchmark.
- **Done when:** the tests and `npm run fuzz` pass, and `docs/BENCHMARKS.md` has the open time for the 1,000,000
  character document, before and after, with the size of the join message.
- **Depends on:** B8, so the snapshot format changes once and the parts carry the compact form. B4 if it merged
  first: `startOver` uses the same path.
- **Risk:** a half loaded document must never be shown as live or accept local edits. Ordering between the last
  part and live ops is the sharp edge; the relay test above is the guard. Raises the protocol version.
- **Out of scope:** loading only the visible part of a document, compression of frames.

## B30. Batch the fan out (held until B27 asks for it)

- **Branch:** `feat/fanout-batch`
- **Goal:** with many people typing, frames sent grow with people times people (`docs/SYSTEM-DESIGN.md`, 6.12).
  Make frames out depend on the number of people and a fixed rate, not on the number of typists.
- **Design:** per room, the relay collects the ops accepted within a window and sends one `ops` frame per session
  with everything that session did not send itself, in log order. The window is 25 ms to start and is set from the
  B27 numbers. The timer is injected, as in the client, so tests control time and `Relay` keeps no clock of its own.
  An empty window sends nothing. Acks are not delayed by this brief. Appending to the log is unchanged. If B32 is
  in, both share one window (see B32).
- **Files likely touched:** `packages/server/src/relay.ts`, `packages/server/src/main.ts`,
  `packages/server/test/relay.test.ts`, `packages/server/test/sync-fuzz.test.ts`, `docs/DESIGN.md`,
  `docs/BENCHMARKS.md`.
- **Test that proves it:** written first. Three clients send one op each inside one window: each receives one frame
  with the two ops it did not send, in log order. With the fake timer never fired, nothing is sent; after it fires,
  everything is. A session that leaves inside a window gets nothing and breaks nothing. The sync fuzz test passes
  with windows on.
- **Done when:** the tests and `npm run fuzz` pass, and `npm run bench:load` shows frames out per second and the
  p95 delay before and after for the 100 client cases.
- **Depends on:** B27, and its numbers saying fan out is the limit.
- **Risk:** adds up to one window to every remote edit. With 25 ms that leaves NFR3 intact. Order inside a frame
  must stay log order, or the client's causal buffer does extra work.
- **Out of scope:** presence (B31), disk (B32).

## B31. Limit caret updates (held until B27 asks for it)

- **Branch:** `feat/caret-rate`
- **Goal:** a tab sends its caret every time it changes, and the relay passes each one to everyone
  (`docs/SYSTEM-DESIGN.md`, 6.12). With 100 people that is the larger stream.
- **Design:** client side: at most one presence message per 100 ms, always sending the newest state, and a final
  one when the caret rests. Relay side: keep only the newest presence per session inside a window and send it with
  the B30 batch if B30 is in, or alone if it is not. The heartbeat and the timeout are unchanged.
- **Files likely touched:** `packages/client/src/sync.ts`, `packages/client/test/sync.test.ts`,
  `packages/server/src/relay.ts`, `packages/server/test/presence.test.ts`, `docs/DESIGN.md`.
- **Test that proves it:** written first, with fake timers. Twenty caret moves in 100 ms send one message, and it
  holds the last position. A caret that stops is sent within 100 ms. A person who leaves still clears their caret
  for the others at once.
- **Done when:** the tests pass and `npm run bench:load` shows presence frames per second before and after.
- **Depends on:** B27. Works with or without B30.
- **Risk:** a caret that trails by up to 100 ms. The last position must never be dropped, or a caret stays in the
  wrong place until the next heartbeat.
- **Out of scope:** showing 100 carets well in the editor (a design question for the page, not for the relay).

## B32. Group the disk sync (held until B27 or B22 asks for it)

- **Branch:** `feat/group-sync`
- **Goal:** the relay syncs the log once per `ops` message (NFR5). With many typists that is many syncs per second,
  and on Cloudflare's free plan each one is a row written against a daily limit (`docs/DEPLOYMENT.md`, 3.4).
- **Design:** per room, appends that arrive within a window go to the store as one batch, with one sync. Only
  after that sync returns are the acks sent and the ops passed on to the others, in that order, as today. So an op
  is never acked and never shown to anyone before it is on disk, and NFR5 holds as written. The relay's causal check
  still runs when each message arrives, so later messages in the window may build on earlier ones. The window is
  25 ms on the Node relay and uses the injected timer. If B30 is in, both share one window: sync, then acks, then
  one frame per session. The store interface gains nothing: a batch is already what `append` takes.
- **Files likely touched:** `packages/server/src/relay.ts`, `packages/server/test/relay.test.ts`,
  `packages/server/test/file-store.test.ts`, `packages/server/test/sync-fuzz.test.ts`, `docs/DESIGN.md`,
  `docs/BENCHMARKS.md`.
- **Test that proves it:** written first. Five messages inside one window cause one `append` and one sync, and five
  acks after it, none before, and no other session receives any of the five before the sync. A store that throws
  on that append sends no ack for any of the five and drops the room, as today. A crash test: ops that were in an
  open window when the relay stopped are resent by their senders after it restarts and end up in the log once.
- **Done when:** the tests and `npm run fuzz` pass, and `npm run bench:load` shows syncs per second and the p95
  delay before and after.
- **Depends on:** B27. Needed before B22 whatever B27 says.
- **Risk:** this touches the one promise the relay makes about data, so the crash test is the guard. Every edit
  reaches the others up to one window later.
- **Out of scope:** writing less per op (B8).

## B33. A code map and a one way dependency check

- **Branch:** `docs/code-map`
- **Goal:** NFR27. A person new to the code finds in one page which package owns what, and the rule that keeps the
  core independent is checked by a test instead of by habit.
- **Design:** new `docs/CODE-MAP.md`, one page: the three packages, what each owns, the public interfaces between
  them (`Doc`, `ItemStore`, `Integrate`, `OpLogStore`, the wire messages), where each requirement's code lives, and
  the path of one keystroke through the files. No design reasons there: those stay in `docs/DESIGN.md`, and the page
  links to them. A test reads the import lines of every file under `packages/core/src` and fails on any import that
  is not a relative path. A second test fails on any import of `@dipper/client` under `packages/server/src`. First
  find out whether `tsc -b` already makes such an import fail, and say so in the PR. The page also lists, per core
  algorithm, where its note in `docs/DESIGN.md` is (what it guarantees, its cost, its test), and names the ones
  that have no such note yet.
- **Files likely touched:** new `docs/CODE-MAP.md`, new `packages/core/test/imports.test.ts`, a second small test
  in `packages/server/test`, `README.md` (a link).
- **Test that proves it:** the import tests pass today, and fail when a line `import '@dipper/server'` is added to
  a core file in a throwaway commit that is not pushed.
- **Done when:** the tests pass and the page fits on one screen of a reviewer who knows TypeScript and not Dipper.
- **Depends on:** nothing. Last in phase 1, so the map shows the title, the list and the delete.
- **Risk:** a map that goes stale. Keep it to names and paths, which a renamed file breaks loudly in review, and
  keep reasons out of it.
- **Out of scope:** an audit of code quality, new lint rules, refactoring.

## B34. Compact ops, the code (phase 2, after B8's design)

Written from the design of B8 after Cris's yes (2026-12-22, his word: "Yes"). The design is `docs/DESIGN.md`,
"Ops as runs". It wins over this brief where the two differ.

- **Branches:** planned as four PRs, built as six, each leaves the app working: `feat/compact-ops-core`,
  `feat/compact-ops-wire`, `feat/compact-ops-log`, `feat/compact-ops-history`, `feat/compact-ops-store`,
  `feat/compact-ops-cut`. From the third on, each is built on the one before without waiting for a merge
  (Cris, 2026-12-22: build the parts and bring them together).
- **Goal:** the two targets of B28 on automerge-paper in `npm run bench:yardstick`: at most 4 times Yjs per edit
  sent, at most 3 times Yjs in heap after all edits. And the log as small as packing at the cut makes it, reported
  and not set as a target.
- **Design:** as the section says. In short: the merge stays per character. One form, a run, for what is sent,
  logged and kept. A log sequence number keeps counting ops.
- **The four parts:**
  1. **The run in the core.** `packages/core/src/run.ts`: the form, `packOps`, `opsOfRun`, `splitRun`,
     `assertRunShape`, and the one run rule that the tree store and the snapshot also call. Nothing uses it yet. No
     version changes.
  2. **The wire and the log as sent.** Built as two PRs, the wire first (`feat/compact-ops-wire`), then the log
     (`feat/compact-ops-log`), so that the format on the wire and the format on disk change one at a time.
     The relay's `judge` per run moved to part 3, with the store's memory: until the store hands out runs, a check
     per run has nothing to check.
     Protocol 7: `ops` and the `ops` of a `welcome` carry runs, `algorithm` only
     in `hello` and `welcome`. The relay's `judge` per run. Log header 3, a line is a run, old lines are read. The
     sync client sends runs.
  3. **The history as runs.** Built as two PRs, the document first (`feat/compact-ops-history`), then the
     relay's store (`feat/compact-ops-store`). `Doc.log` as runs, `runsSince`, `opCount`. The file store keeps
     runs in memory.
     Not built, with the reasons in the design ("Built so far", part 3): the waiting buffer holding runs,
     `startOver` and `applyAll` taking runs, the sync client sending from `runsSince`, and the relay's `judge`
     per run. Since part 2, `decode` hands ops to everything behind it, so nothing has runs to pass in, and
     neither target needs them.
  4. **The cut packs.** The rewrite of the log at a cut joins runs, never across the base or the newest snapshot.
     Then B9's rule by bytes is measured again and the result goes to Cris.
     Built (`feat/compact-ops-cut`): the cut writes the runs the store holds in memory, which are joined across
     batches since part 3. Measured: 6.2 bytes per op for one edit per frame, was 89.4. B9's rule measured
     again: no longer slower, and no longer needed for its purpose; the recommendation is to leave it off.
- **Test that proves it:** the test plan of the design, points 1 to 8. Each part brings the points it touches.
- **Done when:** `npm run bench:yardstick` prints both targets as met, or the measured number is back with Cris.
  `npm run bench:relay` prints bytes per op of the log and the archive for one edit per frame, before and after a
  cut. `npm run fuzz` runs with runs on.
- **Depends on:** B8's design (PR 41). B5, merged.
- **Risk:** part 2 changes the format on the wire and on disk in one step. A relay that goes back to older code
  cannot open a log with header 3. The PR says so first, as B5 did.
- **Out of scope:** a binary format, runs inside the merge, the snapshot format (B29), unsent edits in IndexedDB,
  the undo list.
