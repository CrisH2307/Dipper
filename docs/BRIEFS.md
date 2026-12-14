# Build briefs

One brief per PR from the build plan in `docs/SYSTEM-DESIGN.md`, section 8. Each brief is meant to be picked up on
its own: read it, read the sections it links, build it, check the done list, open the PR.

Start no brief before Cris approves it.

## Rules for every brief

- Read `AGENTS.md` and `.github/pull_request_template.md` first. They win over anything here.
- One branch per brief, cut from the newest `origin/qa`. One PR into `qa`. Only Cris merges.
- Small commits, each authored and committed as Cris (`AGENTS.md`, Commits). No mention of assistants or tools in
  code, docs or commit messages. No em or en dashes.
- Test first where the brief names a failing test: commit the test, see it fail, then the fix.
- Every brief ends with `npm run build`, `npm run typecheck`, `npm test` passing. Briefs that touch ordering, the
  relay's causal check or snapshots also need `npm run fuzz`.
- Record each choice with a short "why" in `docs/DESIGN.md` and each number in `docs/BENCHMARKS.md`. Add a line to
  `docs/PROGRESS.md`.
- No new dependency without Cris's yes.

## B1. Wait before retrying a snapshot that failed to save

- **Branch:** `fix/snapshot-retry-wait`
- **Goal:** today a snapshot that fails to save (full disk) is built again with every batch of ops, and a build
  costs time in proportion to the document. After a failure, wait before the next try.
- **Design:** the relay has no clock and its tests feed frames, so count ops, not seconds. After a failure, the next
  try comes only once `snapshotEvery` more ops are logged, then 2 times that, then 4 times, up to a cap of 64 times.
  A success resets the wait. The last leave and a join with nothing still try at once, since someone waits on them.
- **Files likely touched:** `packages/server/src/relay.ts` (`takeSnapshot`, the `Room` type), maybe
  `packages/server/src/snapshot.ts`, `packages/server/test/snapshot.test.ts`.
- **Test that proves it:** a memory store whose `saveSnapshot` throws. Send 20 batches that would each make a
  snapshot due. Count the build attempts: today one per batch, after the fix at most 5. Then let `saveSnapshot`
  succeed and check that the next due snapshot is saved and the wait is reset.
- **Done when:** the test fails before and passes after. `npm run bench:relay` numbers unchanged within noise,
  recorded in the PR. `docs/DESIGN.md`, M6 "When one is taken", says how a failure waits.
- **Out of scope:** retrying a failed log append. That one already ends the room on purpose.

## B2. Notice a link that goes silent

- **Branch:** `fix/silent-link`
- **Goal:** a link can go silent without closing (sleeping laptop, dropped Wi-Fi with no reset). The client keeps
  showing itself as live and its edits pile up unsent. Notice within 30 s and reconnect.
- **Design:** new messages `ping` (client to relay) and `pong` (relay to that client only). The client sends `ping`
  every 15 s while live. If nothing at all arrives for 30 s, it closes the socket and the existing retry takes over.
  The relay only answers, so it stays clockless. Protocol version goes from 2 to 3. A version 2 peer is refused with
  `unsupported-version`, as before.
- **Files likely touched:** `packages/core/src/protocol.ts` (types, checks, `PROTOCOL_VERSION`),
  `packages/core/test/protocol.test.ts`, `packages/server/src/relay.ts`, `packages/client/src/sync.ts` (timers are
  already injected through `setTimer` and `clearTimer`), `packages/client/test/sync.test.ts`.
- **Test that proves it:** in `sync.test.ts` with fake timers, a socket that accepts sends and never answers. After
  30 s the client closes it and goes back to `connecting`. A second test: a socket that answers `pong` stays live
  for 10 minutes of fake time. A relay test: `ping` gets `pong` to the sender only, and the other clients of the
  room get nothing.
- **Done when:** both client tests and the relay test pass. `npm run e2e` still passes, since the pages use the new
  version. The protocol table in `docs/SYSTEM-DESIGN.md`, section 5.3, lists `ping` and `pong`.
- **Out of scope:** the relay dropping dead sockets with `ws` pings. Worth a later small PR in `server.ts`.

## B3. Rebuild the relay's flags from a snapshot

- **Branch:** `refactor/relay-flags-from-snapshot`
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
- **Out of scope:** keeping the local caret exactly. Put it on the same character if it still exists, else at the
  start.

## B5. Cut the op log at the older snapshot

- **Branch:** `feat/log-cut`
- **Goal:** storage per document grows with the document, not its history (NFR7). Needs B3 and B4 merged.
- **Design:** `docs/SYSTEM-DESIGN.md`, section 6.2, option C. When a new snapshot is taken and an older one exists,
  write the older one as `<doc>.base.json`, then rewrite the log from the base's seq with `base` in the header. Each
  file is written as a temp file, synced and renamed. On open, load the base, build the flags with B3, replay the
  log. The file format version goes up by one, and a log with no `base` in its header reads as base 0.
- **Files likely touched:** `packages/server/src/store/types.ts` (`OpLogStore`: `cutBelow(seq)`, `loadBase()`),
  `packages/server/src/store/file.ts`, `packages/server/src/store/memory.ts`, `packages/server/src/relay.ts`,
  `packages/server/test/store-contract.ts`, `packages/server/test/file-store.test.ts`,
  `packages/server/test/sync-fuzz.test.ts`.
- **Test that proves it:**
  1. Store contract: after `cutBelow`, `readFrom(base)` returns the same entries as before, `readFrom` below the base
     throws, and appends keep their absolute seq.
  2. File store: a crash between writing the base and rewriting the log (simulate by stopping after the first
     rename) opens cleanly, and the next snapshot cuts again.
  3. Sync fuzz with cuts on at random points: every client converges, and clients behind the base start over.
  4. Size: after a long run, disk for the document is at most about 3 times its snapshot.
- **Done when:** all four pass. `npm run bench:relay` shows disk size before and after for the 320,000 op run,
  recorded in `docs/BENCHMARKS.md`. `docs/DESIGN.md`, M6 limits, no longer says the log is not truncated, and says
  the base file is now data that must be backed up.
- **Out of scope:** tombstone removal. The base keeps tombstones.

## B6. Signed links for read or write access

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
- **Out of scope:** revoking single links, accounts, rate limits.

## B7. Measure what tombstones cost

- **Branch:** `bench/tombstones`
- **Goal:** decide with numbers whether dropping the text of deleted characters is worth it
  (`docs/SYSTEM-DESIGN.md`, section 6.4, option B).
- **Design:** a benchmark only. On automerge-paper and friendsforever, report: share of items that are tombstones,
  share of runs that are all deleted, snapshot bytes with and without the deleted characters' text, store heap with
  and without it. Also search the code for any read of a deleted item's `content` and list each place.
- **Files likely touched:** a new script under `packages/core/bench/`, a `bench:tombstones` entry in `package.json`,
  `docs/BENCHMARKS.md`.
- **Test that proves it:** none beyond the numbers. The script must run in under a minute.
- **Done when:** the numbers and the list of reads are in `docs/BENCHMARKS.md`, with one line of recommendation:
  build option B or not. Cris decides.
- **Out of scope:** changing the snapshot format.

## B8. Compact ops on the wire and in the log (ask Cris first)

- **Branch:** `feat/compact-ops`
- **Goal:** one op per character costs about 205 bytes each in the log and on the wire. Send and store typed runs as
  one op, the way the snapshot stores runs.
- **Design:** to be written as its own section in `docs/DESIGN.md` before any code. Open questions: the run rule
  must be the same `canJoin` rule the tree store uses, the relay's causal check must accept a run, and old logs must
  still load.
- **Why last:** it touches the core, the protocol, the relay and the log format at once. It is the largest win for
  disk and bandwidth, and also the largest change.
