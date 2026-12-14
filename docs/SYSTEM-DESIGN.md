# Dipper system design

This is the plan for the next work, written the way a system design interview goes: requirements first, then the
high level design, storage and protocol, then deep dives, then a ranked build plan. It builds on the other docs and
does not repeat them. The reasons behind each choice already built are in `docs/DESIGN.md`, the numbers in
`docs/BENCHMARKS.md`, and the research in `docs/research/`.

State read on `qa` at `0492666` (PRs 2 to 18 merged). Every "today" below describes that commit.

The briefs for the build plan, one per PR, are in `docs/BRIEFS.md`.

## 1. MVP and scope

**MVP in one sentence.** Two people edit the same document in the browser at the same time, even offline, and always
end up with the same text, using a CRDT written from scratch.

The MVP is built (M1 to M6). The next work makes it safe to leave running and to put on the network.

| In scope for the next work | Out of scope, and why |
| --- | --- |
| Bounded storage per document (cut the op log) | Rich text, images, comments: a different data model |
| A way for very old clients to start over | Accounts and a user database: signed links are enough to control access |
| Access control with signed links, read or write | Version history and time travel: it needs the full log, which section 6.2 cuts |
| Failure handling: snapshot save retries, silent links | Undo: a feature with its own design (`docs/DESIGN.md`, M5) |
| A written plan for many relays | Building many relays: one relay is enough for the load in section 3.3 |
| A measured answer on tombstones | eg-walker stretch: not started unless Cris asks |

## 2. Functional requirements

Built today:

| ID | Requirement | Where it is checked |
| --- | --- | --- |
| FR1 | Open a document by name (`?doc=`). A name is 1 to 64 letters, digits, `_` or `-`. | `isValidDocName`, `protocol.test.ts` |
| FR2 | Insert and delete text at any position, counted in code points, so an emoji is one character. | `doc.test.ts`, `codepoints.test.ts` |
| FR3 | See the edits of others in the same document as they happen. | `integration.test.ts`, `editor.e2e.ts` |
| FR4 | Keep editing with no connection. Edits survive a reload and are sent on reconnect. | `offline.test.ts`, `network.e2e.ts` |
| FR5 | See the carets and selections of others, anchored to characters. | `presence.test.ts`, `cursors.test.ts` |
| FR6 | Each document has one ordering, RGA or FugueMax. A client with the other one is refused. | `relay.test.ts` (`algorithm-mismatch`) |
| FR7 | See the connection state and how many local edits the relay has not confirmed. | `status.test.ts` |
| FR8 | Compare the two orderings and step through a fuzz run in the browser. | `compare-steps.test.ts`, `lab-steps.test.ts` |

To build next:

| ID | Requirement | Build plan |
| --- | --- | --- |
| FR9 | Open a document only with a link that grants it. A link grants read or write. | B6 |
| FR10 | A client that was away for a long time still syncs, keeping its own unsent edits. | B4 |

## 3. Non-functional requirements

### 3.1 Targets and where each stands

"Measured" means a number in `docs/BENCHMARKS.md` or a test that runs in CI. "Target" means nobody measured it yet.

| ID | Requirement | Target or check | Today |
| --- | --- | --- | --- |
| NFR1 | Convergence: after all messages arrive, every replica holds the same items in the same order. | `npm run fuzz`, 10,000 seeds per ordering, on every PR | Met, checked in CI |
| NFR2 | A keystroke shows in the local editor with no network wait. | Under 16 ms (one frame) per keystroke | Core apply is about 1.4 microseconds per op (357 ms for 259,778 ops, automerge-paper). Browser frame time not measured (B10) |
| NFR3 | An edit shows in another tab soon. | Under 200 ms at p95 on one network region | Not measured end to end (B10). A 130,000 character paste reaches the other tab's editor about 56 ms after the relay sends it (PR 16) |
| NFR4 | No edit is lost by a reload or a dropped link. | Every unacked op is in IndexedDB and is resent | Met, except a tab killed within milliseconds of a keystroke (`docs/DESIGN.md`, M6 limits) |
| NFR5 | An acked op survives a relay crash. | The relay acks only after the batch is synced to disk | Met (`file-store.test.ts`, torn last line tests) |
| NFR6 | A new client opens a large document fast. | Under 1 s to parse and load a 100,000 character document | 255 ms for automerge-paper from its snapshot (one run) |
| NFR7 | Storage per document grows with the document, not with its history. | Disk for one document at most about 6 times its snapshot | Not met. The log is never cut: 53.2 MB of log for a 1.92 MB snapshot. Needs B9, then B5 |
| NFR8 | The relay holds only open documents in memory. | A document with no client is unloaded | Met (`unloadIfEmpty` in `relay.ts`) |
| NFR9 | Nobody without a link can read or write a document. | Every `hello` carries a valid token | Not met. No auth. The relay binds `127.0.0.1` so it is safe only on one machine |
| NFR10 | A relay restart or a silent link heals by itself. | Client notices a silent link within 30 s and reconnects | Partly met: a closed socket is retried (250 ms to 5 s). A silent link is not noticed |
| NFR11 | The core stays deterministic. | No clock, no randomness, no network in `packages/core` | Met, by the `AGENTS.md` rule and the fuzzer |

### 3.2 Why these numbers

- 16 ms is one frame at 60 Hz. Local apply is the reason to use a CRDT at all, so it must never wait on the network.
- 200 ms is about where people notice that a shared cursor lags. One relay hop on one region is far below that, so the
  budget is mostly for the browser.
- 6 times the snapshot allows the base snapshot, the newest snapshot and a log of at most 4 snapshots' worth of bytes
  (section 6.2, with k = 2). With today's snapshot rule the kept log alone would be 9 to 15 times the snapshot, which
  is why B9 comes before the cut (section 6.2, "Why the snapshot rule changes first").

### 3.3 Load estimate for one relay

Back of the envelope, to show why one relay is enough for now. These are estimates, not measurements, except where
a number is cited.

- One op in the log or on the wire is about 205 bytes of JSON (53.2 MB / 259,778 ops on automerge-paper).
- A fast typist makes about 5 ops per second, so about 1 KB/s up. With 10 people typing in one document the relay
  takes in about 10 KB/s and sends about 90 KB/s (each op goes to the 9 others).
- The relay with no snapshots handles about 250,000 ops per second on one core (`docs/HANDOVER.md`, not profiled). That
  is about 50,000 typists at once before fan out, so CPU is not the first limit. The first limits are open sockets
  and the synchronous disk sync on each batch.
- Disk is the real problem today. A document typed to 100,000 characters keeps about 53 MB of log forever. Section 6.2
  fixes this first.

## 4. High level design

```mermaid
flowchart LR
  subgraph Tab["Browser tab (packages/client)"]
    Editor["CodeMirror or textarea"] <--> Binding["Editor binding"]
    Binding <--> Doc["Doc: CRDT core (packages/core)"]
    Doc --> Queue["Offline queue"]
    Queue <--> IDB[("IndexedDB: unacked ops")]
    Doc <--> Sync["Sync client"]
  end
  Sync <-->|"WebSocket: hello, welcome, ops, ack, presence"| Relay
  subgraph Server["Relay process (packages/server)"]
    Relay["Relay: rooms by document name"] --> Log[("Op log: doc.jsonl")]
    Relay --> Snap[("Snapshot: doc.snapshot.json")]
  end
```

| Part | Job | Holds state? |
| --- | --- | --- |
| Editor binding | Turns local edits into ops and remote ops into editor changes, one change per message | Pair positions for emoji only |
| `Doc` | Orders items (FugueMax by default), buffers ops whose causes are missing | Yes: the document |
| Offline queue | Writes local ops to IndexedDB, drops them when the relay acks | Yes: unacked ops |
| Sync client | Handshake, sending, acks, retry with backoff, presence heartbeat | Version vectors only |
| Relay | Checks each op, appends it, fans it out to the room, takes snapshots | Per open document: one flag per op and the sessions |
| Op log | Append only, one line per op, synced before ack | The truth |
| Snapshot | The document as runs, to shorten a join | A cache today, rebuilt from the log |

The relay never orders text. Convergence is a property of the core, proven by the fuzzer, and a relay bug cannot
reorder text for a client that receives ops. A client that joins empty trusts the snapshot, which is built by the same
core code (`docs/DESIGN.md`, M6).

### Join and edit, step by step

```mermaid
sequenceDiagram
  participant A as Tab A
  participant R as Relay
  participant B as Tab B
  A->>R: hello(doc, agent, version)
  R->>A: welcome(relay version, missing ops or snapshot plus tail)
  A->>R: ops the relay lacks
  R->>A: ack(version)
  Note over A: types "x": applied locally first
  A->>R: ops([ins x])
  R->>R: check causal order, append, sync to disk
  R->>A: ack(version)
  R->>B: ops([ins x])
  Note over B: applies, editor changes once per message
```

## 5. Storage, data model and protocol

### 5.1 What is stored where

| Store | Key | Value | Written | Read |
| --- | --- | --- | --- | --- |
| Op log | `<data>/<doc>.jsonl` | Header line, then `{seq, op}` per line | Every batch, synced before ack | On open, and for each welcome |
| Snapshot | `<data>/<doc>.snapshot.json` | `{format, version, doc, seq, snapshot}` | Growth rule, join with nothing, last leave | On open, for a join with nothing |
| Browser queue | IndexedDB, per document | Local ops not yet acked | Each local op, batched per microtask | On page load |

Why a file per document and not a database: one writer per document, and all access is "append at the end" or "read
from position n". A file does both with no new dependency. `OpLogStore` is an interface, so SQLite or an object store
can replace it later without touching the relay (`docs/PLAN.md`, section 2).

### 5.2 Data model

- `Id` is `(agent, seq)`. `seq` counts one agent's ops from 0 with no gaps.
- `Op` is an insert `{id, lamport, parents, pos, content, originLeft, originRight}` or a delete
  `{id, lamport, parents, pos, target}`. One op per code point.
- `Version` maps agent to the next seq expected. It is the version vector of the handshake.
- `Snapshot` is `{algorithm, version, heads, maxLamport, runs}`. A run packs typed text of one agent, with a list of
  visible and deleted lengths. Tombstones stay in runs because later ops may name them.

### 5.3 Wire protocol (version 2)

| Message | From | Fields | Meaning |
| --- | --- | --- | --- |
| `hello` | client | `doc, agent, version` | What I have |
| `welcome` | relay | `doc, version, ops, snapshot?` | What you lack, and what I have |
| `ops` | both | `ops` | New ops |
| `ack` | relay | `version` | These are in my log |
| `presence` | both | `agent, state` | Caret and selection as anchors, or null when gone |
| `error` | relay | `code, message` | `bad-message`, `unsupported-version`, `algorithm-mismatch`, `agent-in-use`, `not-ready`, `gap` |

Every message carries `v` (protocol version) and `algorithm`. A peer on another version is refused, not half
understood. The build plan adds `ping` and `pong` (B2), `start-over` in `welcome` (B4) and `token` in `hello` (B6).
Each one bumps the version.

## 6. Deep dives

### 6.1 CRDT and not OT

| | OT (Google Docs, the NeetCode design) | CRDT (Dipper) |
| --- | --- | --- |
| Who decides order | One server per document transforms each change against what came before | Every replica, from IDs and origins in the op. Same result in any order |
| Offline | Possible, but long offline needs a rebase of pending changes on the server | Free: ops merge whenever they arrive |
| Server | Must be in the path, must be one per document, and must transform correctly | A mailbox that persists. Can be swapped or doubled without breaking text |
| Cost | Small ops, no per character metadata | Per character IDs and tombstones. Runs cut this (`docs/DESIGN.md`, M4) |
| Proof of correctness | Transform functions are known to be hard to get right | The fuzzer checks convergence on 10,000 seeds, plus a tree oracle for FugueMax |

The interview point: in the OT design, consistent hashing on the document ID is required for correctness, because
exactly one server must order every edit. In Dipper it is only for efficiency. Two relays that both accept edits for
one document still converge once they exchange ops, because the merge does not depend on order.

### 6.2 Cut the op log after a snapshot

**Problem.** The log only grows. The snapshot is only a cache, so nothing below it is ever dropped. On
automerge-paper that is 53.2 MB of log next to a 1.92 MB snapshot (NFR7).

**Why it is not one line of code.** Three things read the old part of the log today:

1. Opening a document replays the whole log to rebuild the relay's flags (one per op: insert or not). The causal check
   needs them.
2. A client whose version is older than the snapshot needs the ops it lacks. A snapshot cannot be merged into a
   document that already has items, so it cannot be sent instead.
3. If the relay loses its log, a client with the full history fills it in again on its next handshake.

**Options.**

| Option | For | Against |
| --- | --- | --- |
| A. Never cut | Nothing to build | NFR7 never met |
| B. Cut at the newest snapshot | Smallest disk | Every client behind the newest snapshot must start over, which is most clients after a long burst |
| C. Keep two snapshots, cut at the older one (chosen) | Clients behind by less than one snapshot interval get plain ops as today. Disk is about base + snapshot + log between | The base snapshot stops being a cache. It becomes the truth for everything before it |
| D. Keep the last N ops before the cut | Simple rule | N has no natural value, and a client behind by N + 1 still needs to start over |

**Choice: C.** Only clients away for a long time pay. It needs one change to the snapshot rule first.

**Why the snapshot rule changes first (B9).** Today a snapshot is due when the ops since the last one reach
`max(1000, half the ops it covers)` (`snapshotDue` in `packages/server/src/snapshot.ts`). That rule counts ops, but a
logged op costs about 205 bytes while the snapshot costs about 7.4 bytes per op it covers (1.92 MB / 259,778 ops on
automerge-paper), about 28 times less. With option C and today's rule, the kept log swings between a third and about
half of all ops, so it is still about 9 to 15 times the snapshot. Cutting alone only halves the disk.

The fix is to count bytes: a snapshot is due when the log bytes since the last snapshot reach `k` times the bytes of
that snapshot, and at least `snapshotEvery` ops. Then the kept log (base to newest snapshot, plus newest snapshot to
now) is at most about `2k` snapshots of bytes, and disk is at most about `(2 + 2k)` times the snapshot: 6 times with
`k = 2`. A build still costs time in proportion to the document, and the bytes between builds also grow with the
document, so the cost per op stays constant. `k` is picked with `npm run bench:relay` (B9).

How it works, in order:

1. When a new snapshot S2 is taken and an older snapshot S1 exists, S1 is written as the base file
   `<doc>.base.json` (temp file, sync, rename).
2. The log is rewritten with only the entries from `S1.seq` on. The header gets `base: S1.seq`. Entries keep their
   absolute `seq`, so the welcome logic does not change. Temp file, sync, rename.
3. On open, the relay loads the base, rebuilds its flags from the base runs (an ID in a run is an insert, any other ID
   below the base version is a delete), then replays only the log.
4. A `hello` whose version is below the base for some agent gets a welcome with `startOver: true`, the newest
   snapshot and the ops after it (B4).

Crash safety: a crash between steps 1 and 2 leaves the old full log and a base file. On open, a base whose seq is at
or below the first log entry is fine, and the cut simply runs again next time.

What is lost: the history before the base. Version history and time travel would need it (out of scope, section 1).
The base file must now be backed up like the log.

### 6.3 Clients that were away too long (start over)

A client with unsent offline edits and a version older than the base cannot get the ops it lacks. It must start over
and keep its own work:

1. Throw away the in memory `Doc`.
2. Load the snapshot from the welcome into a new `Doc`, then the ops after it.
3. Apply the client's own unacked ops from IndexedDB. They are still there, because the queue drops an op only on ack.
   Their causes are either in the snapshot (acked earlier) or in the queue itself, so `Doc.apply` and its causal
   buffer handle them with no new logic.
4. Rebind the editor to the new `Doc`. The local caret moves to the same character if it still exists.
5. Send the relay what it lacks, as in any handshake.

Edge case: the client holds ops of other agents that the relay lacks. That happens only when the relay lost its log.
Those ops are dropped with the old `Doc`, and the page says so. Today the same client would refill the log. After the
cut it cannot, because the relay already moved past those ops.

### 6.4 Tombstones

**What they cost.** On automerge-paper, 182,315 items hold 104,852 visible characters, so 77,463 items (42 percent)
are tombstones. But they sit in runs: the snapshot has 10,824 runs, and a run stores a deleted stretch as one number
in its `deleted` list plus its characters in `text`.

**Why they cannot just be removed.** An insert names its neighbours (`originLeft`, `originRight`). Any replica that
saw a character before it was deleted may still send an insert next to it, from offline edits made days ago. Remove
the character and that insert has nothing to attach to. Removal is safe only when every replica that will ever send
an op has seen the delete. Dipper cannot know that: a page load makes a new replica ID, and an offline tab can come
back at any time.

**Options.**

| Option | Gain | Cost |
| --- | --- | --- |
| A. Keep them (today) | Nothing to build. Correct for every client | Memory and disk grow with deletes |
| B. Drop the text of deleted characters, keep their IDs | The deleted characters leave the snapshot and the store | Small: the IDs and origins stay. Needs a check that nothing reads deleted content |
| C. Collect at the base (section 6.2) | Removes deleted items from the base snapshot | Any op naming a removed item must be refused and its client must start over and rebase its edits by position, not by ID. That is the OT style rebase this design avoids |
| D. Wait for every known replica to ack | Exact | Not possible with fresh replica IDs and open membership |

**Plan: measure first (B7), then B if the numbers say it pays.** C stays a design note: it trades a correctness
guarantee for memory that runs already compress. This is the answer to give in an interview: tombstone removal needs
causal stability, which needs to know who all the replicas are.

### 6.5 Auth and document access

Today the relay has no auth and binds `127.0.0.1`, so it is only safe on one machine (NFR9).

**Options.**

| Option | For | Against |
| --- | --- | --- |
| A. Accounts and an access list in a database | Full control, revoking per person | A user store, sign in, a database: a project of its own |
| B. Signed capability links (chosen) | No database. A link says which document, read or write, and until when. The relay checks an HMAC with `node:crypto`, no new dependency | Revoking one link means rotating the key for all links |
| C. One shared password | Simple | All or nothing, no read only |

Token: `base64url(JSON {doc, role, exp})` + `.` + `base64url(HMAC-SHA256(key, payload))`. The key comes from the
`DIPPER_KEY` environment variable and never enters the repo.

Rules:

- The token goes in `hello`, not in the URL query sent to the relay, so it is not written to proxy logs. The page
  reads it from the URL fragment (`#t=...`), which browsers never send to a server.
- A token for another document, a bad signature or a past `exp` is refused with a new error code `forbidden`.
- `role: read` may send `hello` and `presence`, never `ops`. An `ops` message from a reader is refused.
- The relay checks the `Origin` header on the WebSocket upgrade against an allow list from `DIPPER_ORIGINS`.
- With no `DIPPER_KEY` set, the relay keeps today's behaviour and still binds only `127.0.0.1`. Binding to any other
  address without a key is refused at start.

TLS is left to a reverse proxy in front of the relay. Rate limits per connection and a cap on open documents are a
later PR, after auth.

### 6.6 Many relays (written plan only, not built)

Build this only when one relay is not enough (section 3.3 says that is far away).

1. **Route by document.** A small router, or the page itself, picks the relay for a document with rendezvous hashing
   over the list of relays: `relay = argmax over r of hash(doc + r)`. Adding or removing a relay moves only the
   documents of that relay. Every client of one document lands on one relay, so fan out stays one hop.
2. **Shared storage.** Base and snapshots move to an object store. The log of a document stays on the disk of its
   owner relay, and the owner uploads it on unload. The `OpLogStore` interface already allows this.
3. **One owner at a time.** A relay takes a lease on a document with a counter (a fencing token) in a small
   coordination store. Every write carries the token, and a write with an old token is refused. With a CRDT, two
   owners at once would not break the text, since ops merge in any order. The lease protects the log: one causal
   order and one seq numbering per document.
4. **Hot documents.** One relay per document caps a document at what one relay can fan out. If a document ever has
   thousands of readers, readers move to a pub/sub tier and only writers talk to the owner.

What this does not need: an API gateway, a document metadata database, Cassandra or a CDN. They answer traffic and
features Dipper does not have.

### 6.7 Failure cases

| Failure | What happens today | Gap and fix |
| --- | --- | --- |
| Relay crashes mid batch | The half written last line is dropped on open. Clients resend what was not acked | None |
| Relay restarts | Snapshot may be up to a third of the log behind. First empty join waits one build | None needed. After B9 the gap is at most `k` snapshots of bytes |
| Disk full when saving a snapshot | Retried with every batch of ops, which is slow on a large document | B1: wait before the next try |
| Link goes silent without closing | The client does not notice and shows itself as live | B2: ping and pong |
| Tab killed right after a keystroke | That keystroke may be lost (IndexedDB write is async) | Accepted limit |
| Relay loses its log | A client with full history refills it. A client that began from a snapshot waits for one | After B5, only clients holding history past the base help (section 6.3) |
| Client away longer than the base | Today the full log covers it | B4 and B5 |
| Snapshot file corrupt or mismatched | Treated as no snapshot and rebuilt from the log | After B5, a corrupt base is data loss: back it up |
| Frame over 1 MiB | The relay closes the socket | Clients batch far below this |
| Welcome for a huge document | Sent as one frame | Later: split the welcome. Not urgent: 1.92 MB for automerge-paper |
| Two tabs as one agent | Refused with `agent-in-use`. Each page load makes a new agent | None |

## 7. Comparison with the Google Docs design Cris shared

The NeetCode design Cris shared on 2026-12-14 is a good reference. Where Dipper differs and why:

| Their piece | Dipper | Why |
| --- | --- | --- |
| WebSocket service, rooms in a hash map | Same: `rooms` map in `relay.ts`, fan out to one room only | Same problem, same answer |
| OT for conflicts | CRDT (FugueMax) | Merges in any order, offline for free, the server never transforms (6.1) |
| NoSQL (Cassandra) for edit transactions | Append only file per document, synced before ack | One writer per document, sequential access. A database later only if many relays share storage |
| Object storage and CDN for the full document | Snapshot file next to the log | Same idea on one machine. Object storage in the many relays plan (6.6) |
| Compaction worker through a queue when the room empties | Snapshot on last leave, plus a growth rule while ops arrive, in process | One process needs no queue. The log cut is the missing half (6.2) |
| Consistent hashing on document ID | One relay, plan only | Needed for correctness in OT, only for efficiency here (6.1) |
| API gateway, document service | None | One service with one job. No metadata to serve yet |
| Not in their design | Offline queue, presence anchored to characters, causal buffer, convergence fuzzer | These are the parts that show the CRDT works |

## 8. Build plan

Ranked by value for effort. Each is one small PR into `qa`, with its test, for Cris to approve before work starts.
The full brief for each (goal, design, files, test, done check, depends on, risk) is in `docs/BRIEFS.md`.

| Rank | Branch | What | Size |
| --- | --- | --- | --- |
| B1 | `fix/snapshot-retry-wait` | Wait before retrying a snapshot that failed to save | Small |
| B2 | `fix/silent-link` | Ping and pong so a client notices a silent link | Small |
| B3 | `refactor/relay-flags-from-snapshot` | Rebuild relay flags from a snapshot plus the log after it. No change in behaviour | Small |
| B4 | `feat/start-over` | A client older than the base starts over and keeps its own unacked edits | Medium |
| B5 | `feat/log-cut` | Base file and the log cut at the older snapshot | Medium |
| B6 | `feat/join-token` | Signed links with read or write, origin check | Medium |
| B7 | `bench/tombstones` | Measure what tombstones and their text cost. Decide on option B in 6.4 | Small |
| B8 | `feat/compact-ops` | Design only: runs on the wire and in the log instead of one op per character | Large |
| B9 | `feat/snapshot-by-size` | Take a snapshot when the log since the last one reaches `k` times its bytes | Small |
| B10 | `test/latency-e2e` | Measure keystroke to screen, locally and in another tab (NFR2, NFR3) | Small |

### 8.1 Order and dependencies

- B5 needs B3, B4 and B9 merged first. Without B4, a client behind the base cannot sync. Without B9, the cut saves
  only about half the disk (section 6.2).
- B1 and B9 both change when a snapshot is taken (`takeSnapshot`, `snapshotDue`). Whichever merges second rebases on
  the first and keeps both tests.
- B2, B4 and B6 each raise the protocol version. Whichever merges later raises it again from what is on `qa` at the
  time. A number is never reused.
- B7 and B10 only measure. B8 is a design section and a yes from Cris before any code.
- Suggested order: B1, B2, B10, then B3, B9, B4, B5, then B6, B7, B8.

### 8.2 Requirements and the brief behind each

| Requirement | Covered by | Gap |
| --- | --- | --- |
| FR1 to FR8 | Built (M1 to M6) | None |
| FR9 signed links | B6 | None |
| FR10 start over | B4 | None |
| NFR1, NFR5, NFR8, NFR11 | Met today | None |
| NFR2 local frame time | B10 | None after B10 |
| NFR3 other tab latency | B10 | None after B10 |
| NFR4 no lost edits | Met | A tab killed within milliseconds of a keystroke. Accepted limit |
| NFR6 fast open | Met (one run) | Measured once. B10 can add a large document case |
| NFR7 disk per document | B9, then B5 | None after both |
| NFR9 access | B6 | No rate limits and no cap on sockets or open documents. No brief. Needed before a public deploy |
| NFR10 heal by itself | B2 (client side) | The relay never drops a socket that went silent. No brief: small later PR in `server.ts` with `ws` pings |
| Section 6.7 | B1, B2, B4, B5 | Splitting a welcome above 1 MiB. No brief. Not urgent at 1.92 MB for automerge-paper |

Design only, not in the plan: collecting tombstones (6.4 option C) and many relays (6.6).

## 9. Open questions for Cris

Only Cris can answer these. Each changes what gets built.

1. **History:** is it fine that the cut (B5) drops all history before the base? Version history or "see who wrote
   this" later would then need a new design.
2. **Public deploy:** is putting the relay on the internet a goal? If not, B6 can wait. If yes, are signed links
   enough, or do you want accounts?
3. **Scale:** are the targets right: about 10 people in one document, one relay process?
4. **Compact ops (B8):** do you want it designed at all? It is the biggest win for disk and bandwidth, and also the
   biggest change.
5. **Undo:** does undo stay out of scope?
6. **Order:** do you agree with the order in 8.1?
