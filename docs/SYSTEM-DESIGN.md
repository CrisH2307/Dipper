# Dipper system design

This is the plan for the next work, written the way a system design interview goes: requirements first, then the
high level design, storage and protocol, then deep dives, then a build plan in phases. It builds on the other docs and
does not repeat them. The reasons behind each choice already built are in `docs/DESIGN.md`, the numbers in
`docs/BENCHMARKS.md`, and the research in `docs/research/`.

State read on `qa` at `0492666` (PRs 2 to 18 merged). Every "today" below describes that commit.

The briefs for the build plan, one per PR, are in `docs/BRIEFS.md`.

## 1. MVP and scope

**MVP in one sentence.** Two people edit the same document in the browser at the same time, even offline, and always
end up with the same text, using a CRDT written from scratch.

Most of the MVP is built (M1 to M6). One part is missing: a person who types something wrong cannot undo it
(Ctrl+Z does nothing today, `docs/DESIGN.md`, M5). Undo is now part of the MVP.

Cris's requirements of 2026-12-21 add document handling to the MVP: a title that can be renamed, a list of
documents, and a delete (FR21 to FR23). They also set two targets that reach past the MVP: up to 100 people in one
document (NFR23) and documents of 1,000,000 characters (NFR24).

The plan is built in phases, so that coding agents build small things that work first and expand after (section 8).
Every PR leaves the app working.

| Phase | What | Why now or later |
| --- | --- | --- |
| 1. Finish the MVP | Measured latency and load, undo and redo of your own edits, a title, a document list and a delete, noticing a silent link, a wait after a failed snapshot save, a code map | The simple functions must work well before anything grows |
| 2. Harden storage | Measure tombstones, a yardstick against the libraries, snapshot by size, start over, cut the log into an archive, compact ops, a join message in parts | Lets a document live for a long time and grow to 1,000,000 characters without slowing down. Keeps history so it can be added later |
| 3. Online for friends, free | One port, signed links (B6, moved from future), limits, dead socket drop, sharing from Cris's Mac, then Cloudflare's free plan | Friends reach it from anywhere. Plan in `docs/DEPLOYMENT.md` |
| 4. Phones, no store app | Phone layout, resume after sleep, undo buttons, composing keyboards, a local copy, Add to Home Screen | The Google Docs phone app use case, in the browser. Plan in `docs/DEPLOYMENT.md` |
| Future | Version history, accounts, comments, a whiteboard, coding sessions, many relays, a store app | Kept as written requirements and designs. Not scheduled until Cris asks |

Out of scope, and why: rich text and images (a different data model), and the eg-walker stretch (not started
unless Cris asks). Comments, a whiteboard and coding sessions are future requirements (FR24 to FR26). Section 6.15
says what they need, so that nothing built now blocks them.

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

| ID | Requirement | Phase | Brief |
| --- | --- | --- | --- |
| FR11 | Undo and redo your own edits with Ctrl+Z and Ctrl+Shift+Z (Cmd on a Mac). Undo never takes back what someone else typed. | 1 | B11, B12 |
| FR21 | A document has a title in any language, apart from its ID. Renaming it changes no link. Everyone in the document sees the new title. | 1 | B24, section 6.11 |
| FR22 | A start page lists the documents opened on this device, newest first, and has a New document button. | 1 | B25, section 6.11 |
| FR23 | The owner can delete a document. Nobody can open it after that. It can be restored on the relay. | 1 | B26, section 6.11 |
| FR10 | A client that was away for a long time still syncs, keeping its own unsent edits. | 2 | B4 |

Future, kept as requirements, not scheduled:

| ID | Requirement | Brief or design |
| --- | --- | --- |
| FR9 | Open a document only with a link that grants it. A link grants read or write. | B6, section 6.5 |
| FR12 | Version history: see the document as it was at an earlier time. | Section 6.2 keeps the old log in an archive so this stays possible |
| FR13 | User accounts: sign in, and give a person access to a document. | Section 6.5, option A |
| FR24 | Comments on a range of text. | Section 6.15 |
| FR25 | A whiteboard: draw boxes and write in them, to brainstorm together. | Section 6.15 |
| FR26 | A coding session: several files, edited together. | Section 6.15 |

"File sharing" in his list of 2026-12-21: Cris answered the same day that it means giving other people access to a
document and editing it together, not attaching files. Editing together is built (FR3). Access by link is FR9 (B6)
and FR15. Attaching files inside a document is not asked for and not planned.

Offline editing was in the same list as a future item. It is already built (FR4), and it stays: with a CRDT it is
the same code path as a slow network (Cris, 2026-12-21).

## 3. Non-functional requirements

### 3.1 Targets and where each stands

"Measured" means a number in `docs/BENCHMARKS.md` or a test that runs in CI. "Target" means nobody measured it yet.

| ID | Requirement | Target or check | Today |
| --- | --- | --- | --- |
| NFR1 | Strong eventual consistency: replicas that received the same ops hold the same items in the same order, with no round of agreement (section 6.1). | `npm run fuzz`, 10,000 seeds per ordering, on every PR | Met, checked in CI |
| NFR2 | A keystroke shows in the local editor with no network wait. | Under 16 ms (one frame) per keystroke | Core apply is about 1.4 microseconds per op (357 ms for 259,778 ops, automerge-paper). In Chromium (B10), on Cris's Mac and on a GitHub runner: the script for one key took at most 1.7 ms at p95 and no key of 1,200 missed its next frame, also on a document of 100,000 characters (`docs/BENCHMARKS.md`, "Typing") |
| NFR3 | An edit shows on another person's screen soon. | Under 200 ms at p95, from the key press on one screen to the character on the other, on one network region (Cris, 2026-12-21) | Measured on one machine, so with no network (B10): from the key in one tab to the character in the editor of the other, p95 was 8.8 and 9.3 ms in two runs of 200 keys in Chromium on Cris's Mac, and between 3.7 and 20.9 ms in four runs on a GitHub runner (`docs/BENCHMARKS.md`, "Typing"). Not measured over a real network. A 130,000 character paste reaches the other tab's editor about 56 ms after the relay sends it (PR 16) |
| NFR4 | No edit is lost by a reload or a dropped link. | Every unacked op is in IndexedDB and is resent | Met, except a tab killed within milliseconds of a keystroke (`docs/DESIGN.md`, M6 limits) |
| NFR5 | An acked op survives a relay crash. | The relay acks only after the batch is synced to disk | Met (`file-store.test.ts`, torn last line tests) |
| NFR6 | A new client opens a large document fast. | Under 1 s to parse and load a 100,000 character document | 255 ms for automerge-paper from its snapshot (one run) |
| NFR7 | What the relay reads to open a document grows with the document, not with its history. | Files read on open at most about 6 times the snapshot. Older history moves to an archive the relay never reads | Half met (B5, 2026-12-22). The log is cut and old history is in an archive the relay never reads. Open reads about half of what it did: 31,073 KB in place of 56,240 KB on automerge-paper. The 6 times needs the snapshot rule by bytes (B9), which is built and off until B8 |
| NFR8 | The relay holds only open documents in memory. | A document with no client is unloaded | Met (`unloadIfEmpty` in `relay.ts`) |
| NFR9 | Nobody without a link can read or write a document. | Every `hello` carries a valid token | Future. For the MVP the relay binds `127.0.0.1`, so it is safe on one machine and needs no auth |
| NFR10 | A relay restart or a silent link heals by itself. | Client notices a silent link within 30 s and reconnects | Met on the client side (B2): a closed socket is retried (250 ms to 5 s), and a link that is silent for 30 s is closed and retried. The relay does not drop dead sockets yet (B15) |
| NFR11 | The core stays deterministic. | No clock, no randomness, no network in `packages/core` | Met, by the `AGENTS.md` rule and the fuzzer |
| NFR12 | Undo is fast and stays local. | Undo of one action under 16 ms, with no network wait | Core built (B11): undo of a 10,000 character paste is under 16 ms in Node (`docs/BENCHMARKS.md`, "Undo and redo"). The keys and the time in a browser come with B12 |
| NFR23 | Many people in one document. | 10 people for the MVP. 100 people is the next target: with 100 present and 10 typing, NFR3 still holds | Measured on one machine (B27): with 100 present and 10 typing, p95 from typed to applied at another client was between 3.0 and 5.5 ms in seven runs on two virtual machines and 11.1 ms in one run on Cris's Mac, and the relay used between a tenth and a sixth of one core. With 10 and 50 people it was lower. Not measured over a real network or in a browser (`docs/BENCHMARKS.md`, "Load") |
| NFR24 | A very large document opens fast. | 1,000,000 characters with a history of about 5,000,000 ops: usable in under 2 s | Not met by design: the join message is one frame of about 18 bytes per character. B8, then B29 (section 6.13) |
| NFR25 | A tab that stays open does not grow without limit. | Proposed by B28, Cris decides with B8: heap after typing automerge-paper at most 3 times that of Yjs, about 11 to 12 MB (`docs/BENCHMARKS.md`, "Proposed targets for B8"). Measured today: 75.0 MB | Not met: one object per op, about 300 bytes each (`docs/BENCHMARKS.md`). B8 |
| NFR26 | One authority for document records and access. | Title, delete and access are decided by the relay that owns the document, never merged | Not built (B24, B26, B6). The relay already decides what is saved (NFR5) |
| NFR27 | The code stays easy to change. | Dependencies point one way: client and server import the core, the core imports neither. Each core algorithm has a note with what it guarantees, its cost and its test. One page maps the packages | Partly. Checked: `imports.test.ts` in each package fails on an import that breaks the rule. Mapped: `docs/CODE-MAP.md`. Not done: five of the nine core algorithms have a note that lacks its guarantee, its cost or its test. The map lists them |

### 3.2 Why these numbers

- 16 ms is one frame at 60 Hz. Local apply is the reason to use a CRDT at all, so it must never wait on the network.
- 200 ms is about where people notice that a shared cursor lags. One relay hop on one region is far below that, so the
  budget is mostly for the browser. It is also the number Cris set on 2026-12-21.
- 100 people is the ceiling Google sets for one file: "up to 100 people" can work on it at the same time
  ([Google help][gdocs-limit]). It is a stretch target. The MVP promises 10.
- 1,000,000 characters is about ten times the largest document measured so far (104,852 characters). The Fugue
  authors ran 10.5 million characters in TypeScript (`docs/research/bottlenecks.md`), so the target is reachable
  for a CRDT written from scratch.
- 6 times the snapshot allows the base snapshot, the newest snapshot and a hot log of at most 4 snapshots' worth of bytes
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
- With 100 people the sum changes, because frames out grow with people times people. Section 6.12 has it.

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
| Op log | Append only, one line per run of a batch, synced before ack | The truth |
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
| Op log | `<data>/<doc>.jsonl` | Header line, then `{seq, run}` per line: a run is a stretch of ops (B34). Logs from before have `{seq, op}` lines, read for good | Every batch, synced before ack | On open, and for each welcome |
| Snapshot | `<data>/<doc>.snapshot.json` | `{format, version, doc, seq, snapshot}` | Growth rule, join with nothing, last leave | On open, for a join with nothing |
| Base and archive | `<data>/<doc>.base.json`, `<data>/<doc>.archive.jsonl` | Base snapshot, and every log entry below it | At each cut (B5) | Base on open. The archive only by future version history |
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

### 5.3 Wire protocol (version 7)

| Message | From | Fields | Meaning |
| --- | --- | --- | --- |
| `hello` | client | `doc, agent, version` | What I have |
| `welcome` | relay | `doc, version, ops, meta, snapshot?, startOver?` | What you lack, what I have, and the document's title (`meta.title`, null when it has none). With `startOver: true`: you are behind the base, start over from this snapshot and these ops (B4, version 6) |
| `ops` | both | `ops` | New ops, written as runs: a typed stretch is one entry (version 7, `docs/DESIGN.md`, "Ops as runs"). The `ops` of a `welcome` are runs too |
| `ack` | relay | `version` | These are in my log |
| `presence` | both | `agent, state` | Caret and selection as anchors, or null when gone |
| `meta` | both | `title` | From a client: rename the document. From the relay: the title is now this, sent to everyone in the document (B24, version 3) |
| `ping` | client | none | Are you there? Sent every 15 s while the socket is open, also before `hello` (B2, version 5) |
| `pong` | relay | none | The answer to a `ping`, to the client that asked and to nobody else |
| `delete` | client | none | Delete the document this connection has open, for everyone. The relay answers every session in it with the error `gone` (B26, version 4) |
| `error` | relay | `code, message` | `bad-message`, `unsupported-version`, `algorithm-mismatch`, `agent-in-use`, `not-ready`, `gap`, `gone` (the document was deleted) |

Every message carries `v` (protocol version). `hello` and `welcome` also carry `algorithm`, and no other frame
does since version 7: the handshake ties a connection to one document and one ordering. A peer on another version
is refused, not half understood. The build plan adds `token` in `hello` (B6), which bumps the
version. A page that gets an answer in another version stops and says to reload (B2): it does not retry.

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

**Which consistency, in plain words.** Cris asked on 2026-12-21 for availability and strong consistency. The CAP
theorem says a system cannot have strong consistency, availability and tolerance of a broken network all at once
([Shapiro et al.][crdt-paper]). A person typing with no signal is a broken network. Dipper lets that person keep
typing, so the text cannot be strongly consistent in the strict sense. No algorithm gets around this.

What the CRDT gives is strong eventual consistency (NFR1). The same paper defines it: replicas "that have delivered
the same updates have equivalent state". In practice:

- Screens that have received the same edits show the same text, with no round of agreement.
- No accepted edit is lost or overwritten, and nobody sees a "pick a version" dialog.
- Typing never waits for the network.

What it does not give: two screens can differ for as long as the network delay, or until an offline person
reconnects. The order of two pieces typed at the same spot follows a fixed rule and not the wall clock. A rule
about the whole document, such as a size limit or a unique title, cannot be enforced by the merge.

This meets the goal behind the request, which was no conflicts and no lost edits. Google Docs gives its editors
the same kind of promise, with one server choosing the order: each editor applies its own change at once and
transforms the incoming ones, and once all changes have arrived "everyone will be looking at the same version"
([Google, 2010][gdocs-ot]).

Dipper is strongly consistent where one answer is needed and writes are rare. The relay is the single authority
for document records (6.11), for access (6.5) and for "this op is saved" (NFR5). That is NFR26.

The interview sentence: text is available under partition and strongly eventually consistent, with a CRDT.
Document records and permissions go through one authority and are strongly consistent.

### 6.2 Cut the op log after a snapshot

**Problem.** The log only grows. The snapshot is only a cache, so nothing below it is ever dropped. On
automerge-paper that is 53.2 MB of log next to a 1.92 MB snapshot (NFR7).

**Why it is not one line of code.** Three things read the old part of the log today:

1. Opening a document replays the whole log to rebuild the relay's flags (one per op: insert or not). The causal check
   needs them. B3 added the other way, off until the cut exists: the flags from a snapshot plus the ops after it
   (`docs/DESIGN.md`, "The relay's flags from a snapshot").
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

Measured (B9, 2026-12-22): the rule does keep the log after the last snapshot at 0.5 to 2.1 times the snapshot. But
the cost per op, constant as it is, is high: a long run through the relay takes 1.4 to 10 times as long as under
today's rule, for `k` = 8, 4 and 2. The brief allowed about 10 percent, so the rule is built and left off
(`docs/DESIGN.md`, "Snapshot by bytes, measured and left off", numbers in `docs/BENCHMARKS.md`). Until it is on, a cut
with today's rule only halves the disk, as said above. Smaller ops (B8) are what would make the rule cheaper. What
comes next is Cris's decision.

How it works, in order. Built in B5 (2026-12-22), with the first two steps the other way round than first planned
here: the archive is written before the base, so the base on disk never speaks of ops that are not in the archive
yet. The notes are in `docs/DESIGN.md`, "The cut".

1. When a new snapshot S2 is saved and an older snapshot S1 exists, the entries below `S1.seq` are appended to
   `<doc>.archive.jsonl` (synced). An append skips every entry the archive already holds.
2. S1 is written as the base file `<doc>.base.json` (temp file, sync, rename).
3. The log is rewritten with only the entries from `S1.seq` on. The header gets `base: S1.seq`. Entries keep their
   absolute `seq`, so the welcome logic does not change. Temp file, sync, rename.
4. On open, the relay loads the base, rebuilds its flags from the base runs (an ID in a run is an insert, any other ID
   below the base version is a delete), then replays only the log.
5. A `hello` whose version is below the base for some agent gets a welcome with `startOver: true`, the newest
   snapshot and the ops after it (B4).

Crash safety: a crash after step 1 leaves the old base and the old full log, with an archive that is ahead of them.
The cut simply runs again next time and adds nothing twice. A crash after step 2 leaves the new base and the old full
log. On open the entries below the base are left out, and the next cut rewrites the log.

**History is kept, not deleted (Cris, 2026-12-14).** Version history is a future requirement (FR12), so the cut must
not make it impossible. In step 2, the entries below the base are not thrown away: they are appended to an archive
file `<doc>.archive.jsonl` (synced) before the hot log is rewritten. The relay never reads the archive, so opening
stays fast, but every op ever sent is still on disk. Version history later replays the archive, plus the base files
if they are kept too. Disk in total still grows with history, but that part is cold: it can be compressed or moved
to cheaper storage later without touching the relay. Deleting the archive is a separate decision for later.

The base file must now be backed up like the log.

### 6.3 Clients that were away too long (start over)

Built in B4 (2026-12-22), in another way than first planned here. The notes are in `docs/DESIGN.md`, "Start over".

A client whose version is older than the base cannot get the ops it lacks. It starts over and keeps its own work:

1. The welcome carries `startOver: true`, the newest snapshot and every op after it.
2. The document builds a new state from them, and applies on top every op it held that the relay lacks
   (`Doc.startOver`). That is the client's unacked work, and anything else the relay does not have.
3. The document takes the new state as its own. It stays the same object under the same agent, so the editor, the
   carets, the undo list and the offline queue are not rebound. The local caret goes back to its character.
4. The client sends the relay what it lacks, as in any handshake.

The first plan was a new `Doc` filled from the snapshot and from the offline queue in IndexedDB, with the editor
rebound to it. That drops every op the client holds and the relay lacks unless it is in the queue, and it needs a
read from disk in the middle. The built way loses nothing and has no wait in it.

Edge case: the client holds ops that the relay lacks and cannot hand them over one by one, because it once loaded
them as a snapshot. That happens only when the relay lost part of its log. The client then does not start over. It
waits, as it already does today in that state, and says so.

Limit: a client that started over holds the ops below the snapshot only as a snapshot. It can no longer fill a
relay's log in again if that log is lost whole. The relay's disk and its backup protect a document, not the clients.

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

Option B and the new requirements: undo keeps its own copy of the text it deleted (section 6.8), and version history
would read deleted text from the archive (section 6.2). So dropping deleted text from the snapshot blocks neither.

**Measured (B7, 2026-12-22): option B pays little.** On automerge-paper, where 42.5 percent of the items are deleted,
taking the deleted text out makes the snapshot 4.3 percent smaller as JSON and 14.2 percent after gzip, and the store
1.3 MB smaller, which is under 2 percent of what a tab holds for that document. On friendsforever it saves next to
nothing. It would cost a new snapshot format and changes in both stores, because the snapshot counts the items of a
run by its text (`docs/BENCHMARKS.md`, "What the text of deleted characters costs"). Recommendation: do not build B
now. The memory is in the op log, which B8 goes after. Cris decides. C stays a design note: it trades a correctness
guarantee for memory that runs already compress. This is the answer to give in an interview: tombstone removal needs
causal stability, which needs to know who all the replicas are.

### 6.5 Auth and document access

**Future, not scheduled (Cris, 2026-12-14).** The MVP runs on one machine and needs no auth. This section is the design
to build when Dipper goes on a network. Accounts (option A) are a future requirement too (FR13).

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

What this does not need: an API gateway, a document metadata database (6.11 uses one small file per document),
Cassandra or a CDN. They answer traffic and features Dipper does not have.

### 6.7 Failure cases

| Failure | What happens today | Gap and fix |
| --- | --- | --- |
| Relay crashes mid batch | The half written last line is dropped on open. Clients resend what was not acked | None |
| Relay restarts | Snapshot may be up to a third of the log behind. First empty join waits one build | None needed. After B9 the gap is at most `k` snapshots of bytes |
| Disk full when saving a snapshot | Built (B1): after a failure the next try waits for 1,000 more logged ops, then twice that, up to 64,000 | None |
| Link goes silent without closing | Built (B2): the client pings every 15 s, and closes and retries a socket on which nothing arrived for 30 s | The relay side is B15 |
| Tab killed right after a keystroke | That keystroke may be lost (IndexedDB write is async) | Accepted limit |
| Relay loses all its files | A client with the full history refills it. A client that began from a snapshot, or that started over, waits for one | Back the files up. Since the cut (B5) more clients hold old ops only as a snapshot (section 6.3) |
| Client away longer than the base | It is told to start over and keeps its unsent edits (B4, on since B5) | A browser test of it |
| Snapshot file corrupt or mismatched | Treated as no snapshot. The relay serves the base, or the whole log if it was never cut, and takes a new one | None |
| Base file corrupt, missing or mismatched | The document does not open, and the relay says why. The archive holds every op below the base | A script that builds a base again from the archive |
| Crash in the middle of a cut | Each of the three steps is safe to stop after (`docs/DESIGN.md`, "The cut") | A test that kills a real process, not only the files a crash leaves |
| Frame from a client over 1 MiB | The relay closes the socket | Clients batch far below this. The limit is only on frames the relay reads |
| Welcome for a huge document | Sent as one frame | B29: send it in parts. 1.92 MB for automerge-paper today, about 18 MB at the NFR24 target |
| Two tabs as one agent | Refused with `agent-in-use`. Each page load makes a new agent | None |

### 6.8 Undo and redo

**What a person expects.** Ctrl+Z takes back their own last action. It never takes back what someone else typed, even
if that came later. Ctrl+Shift+Z puts it back.

**Why the editor's own undo cannot do it.** CodeMirror's history and the browser's undo work on positions in one tab.
After a remote edit, those positions point at the wrong characters, and the undo would be sent to others as a normal
edit in the wrong place. That is why both editors cancel undo today (`docs/DESIGN.md`, M5).

**Design: undo as new ops, by ID.** Undo never removes an op from the log. It makes new ops, like any edit.

| Undo of | Makes | Edge case |
| --- | --- | --- |
| An insert | A delete of each inserted character that is still visible, found by its ID | Someone else already deleted some of them: skip those |
| A delete | A new insert of the same text, placed after the nearest character to its left that is still visible | The text that was around it changed: the text comes back at that anchor, which is where a person would look |
| An undo | Redo is the undo of the undo, using the same two rows | Redo after a new local edit: the redo list is cleared, as in every editor |

- The undo list lives in the tab, in memory. It holds IDs and, for a delete, a copy of the deleted text and its left
  anchor ID (`Doc.anchorAt`). It does not depend on tombstone text, so option B in 6.4 stays open.
- One entry is one action: one editor transaction (a paste, a cut, one key). Grouping a run of typed characters into
  one entry is a second step (B12), with a 500 ms window as in Yjs (section 6.9).
- The list holds at most 500 entries. The oldest falls off, so a long session does not grow memory without limit.
- Undo is local by design: the ops it makes are normal ops, so the relay, the protocol and the other tabs need no
  change.
- A reload clears the list, as in most web editors. Keeping it across a reload is future work.
- A character that undo brings back is a new item with a new ID, since a delete is final. The list replaces the old
  ID with the new one wherever it still names it (`docs/DESIGN.md`, "Undo").

Options considered: (A) the editor's own history, rejected above; (B) undo as new ops by ID (chosen); (C) a selective
undo in the CRDT that hides an op from every replica, which changes the merge rules and the log format, far too big
for the MVP.

### 6.9 How other editors do it

Checked on 2026-12-14 against public docs, forum answers and papers. Dipper uses no CRDT library (`AGENTS.md`), so
this is only to test the plan's choices. "Not confirmed" marks a claim no primary source settled.

| Topic | Others | What it changes in this plan |
| --- | --- | --- |
| Undo scope | Yjs's `UndoManager` undoes only changes from origins it tracks (local edits), and merges edits made within `captureTimeout`, 500 ms by default, into one step. `stopCapturing()` starts a new step ([Yjs docs][yjs-undo]) | Same scope as 6.8. B12 uses the same 500 ms and starts a new entry when the caret moves |
| Undo and memory | Yjs keeps deleted items that an undo step may restore out of garbage collection, so a long undo list keeps the document larger until reload ([Yjs forum][yjs-undo-gc]) | Dipper's undo keeps its own copy of deleted text, so the cost is in the undo list. B11 caps the list at 500 entries |
| Undo with others editing | A PaPoC 2024 paper tested Google Sheets, Google Slides, Excel and PowerPoint Online, Figma and Miro. All but Miro undo only the user's own last action. Its rules: undo takes back your own last action, n undos then n redos return to the same state, and a new local action clears the redo list ([Stewen and Kleppmann][undo-paper]) | 6.8 and B11 follow all three rules. The paper's algorithm is for a single value, not text, so Dipper keeps its own design for text |
| Deleted text | Yjs has a garbage collection switch on each document. Its docs say to turn it off "to be able to restore old content" ([Y.Doc docs][yjs-doc]). A team that turned it off to keep version snapshots reported a cost in disk, memory and network ([Yjs forum][yjs-gc]). Whether it is on by default, and exactly what it drops, is not confirmed: the docs do not say, and the forum post only says "I believe" | Supports 6.4: dropping old content and keeping old versions pull against each other. Dipper keeps old text in the archive (6.2), so option B can stay a separate choice that B7 measures |
| Full history | Automerge keeps the whole history in a compressed column format ([format spec][am-format]) | The archive in 6.2 is JSON at about 205 bytes per op. Compressing it belongs with B8 (future) |
| Tombstones in memory | Eg-walker keeps per character state, tombstones included, only while merging concurrent edits, and drops it at a version every replica has seen. Steady state memory is 1 to 2 orders of magnitude below the best CRDT ([Gentle and Kleppmann][egwalker]) | Background only: the eg-walker stretch is not started unless Cris asks. It confirms 6.4: removing tombstones needs a version every replica has seen |

[yjs-undo]: https://docs.yjs.dev/api/undo-manager
[yjs-undo-gc]: https://discuss.yjs.dev/t/undo-manager-disables-gc-makes-doc-size-grow-unbounded/3797
[undo-paper]: https://arxiv.org/abs/2404.11308
[yjs-gc]: https://discuss.yjs.dev/t/garbage-collection-and-version-snapshotting/1839
[yjs-doc]: https://docs.yjs.dev/api/y.doc
[am-format]: https://automerge.org/automerge-binary-format-spec/
[egwalker]: https://arxiv.org/abs/2409.14252
[fugue]: https://arxiv.org/abs/2305.00583
[move-list]: https://www.cl.cam.ac.uk/research/dtg/www/files/publications/public/mk428/list-move-papoc20.pdf
[peritext]: https://inkandswitch.com/peritext/
[crdt-paper]: https://www.cs.tufts.edu/~nr/cs257/archive/marc-shapiro/CRDTs_SSS-2011.pdf
[gdocs-ot]: https://drive.googleblog.com/2010/09/whats-different-about-new-google-docs_22.html
[gdocs-limit]: https://support.google.com/a/users/answer/9305685?hl=en

No brief was weaker than these on log cut and start over. Undo had two gaps, a grouping window and a size cap, both
now in B11 and B12.

### 6.10 Known limits of the merge, and what would fix each

Cris asked on 2026-12-21 where the bottleneck of conflict resolution is. The evidence and the sources are in
`docs/research/bottlenecks.md`. This is the short list for Dipper itself. "Their number" means measured by someone
else on their machine.

What is at the state of the art: the ordering. FugueMax is proven to keep two people's text from mixing letter by
letter, and the rules inside Yjs (YATA) and Automerge (RGA) still mix text in some cases ([Fugue paper][fugue],
Table 1). One of those cases is edits from more than one replica ID per person, which is what Dipper has, since
every page load makes a new ID.

| # | Limit | Dipper today | What would fix it |
| --- | --- | --- | --- |
| 1 | An op is large on the wire and in the log | About 205 bytes per op with replica IDs of 3 characters, about 231 with the 12 characters the pages use. Measured here on one machine (B28): one edit sends 278.6 bytes, Yjs 24.3, Loro 93.9. Since protocol 7 (B34, part 2) one edit sends 93.9 bytes; the log and the memory are as before until the later parts. Their numbers: Yjs 29, the Fugue authors' TypeScript version 46. The log of automerge-paper is 53.2 MB; Automerge stores that document with its full history in 129 KB | B8, compact ops. The largest measured gap |
| 2 | A tab keeps one object per op | About 300 bytes per op. 79.3 MB for automerge-paper, of which the text structure is 5.6 MB. Measured here next to Yjs (B28): heap after all edits 75.0 MB, Yjs 3.66 to 4.00 MB. A tab that joins from a snapshot starts small and then grows | B8, then keep ops as runs (NFR25) |
| 3 | The join message is one frame | About 18 bytes per visible character as JSON. 1,000,000 characters would be about 18 MB, parsed in one go | B29, after B8 shrinks it |
| 4 | Tombstones stay forever | 42 percent of the items in automerge-paper, stored inside runs. Their text is 4.3 percent of the snapshot and 1.3 MB of the store (B7) | Nothing planned: B7 measured that dropping the text pays little. Section 6.4 |
| 5 | Many inserts at the same spot at the same time | Measured by B27 with 100 clients typing at one place: all end with the same text. The ordering was not the cost. The op was: it lists one causal parent per person typing at the same time, so it grows from about 229 bytes with 1 typing to about 2,700 when 100 type at the very same time. In memory the same op takes about 460 bytes in each replica with 1 parent and about 5,100 with 100 (`docs/BENCHMARKS.md`, "Load") | B8, compact ops, should also shrink the parent list. No separate brief yet |
| 6 | The version vector gets one entry per page load that edited | Sent in every `hello`: 20 bytes for each entry (B7). The relay reads frames of at most 1 MiB, so after about 52,000 page loads that edited, a client that holds the version can no longer join. Tried by hand: 49,000 entries pass, 53,000 are refused | No fix planned. Far away for the MVP, a hard stop when it comes. Yjs has the same shape: a random client ID for each open copy of a document |
| 7 | No move. Cut and paste is delete plus insert | Two people moving the same text at once duplicate it | Nothing. For a range of text "there is no known algorithm" ([Kleppmann 2020][move-list]). Accepted |
| 8 | Plain text only | No bold, links or blocks | Future. Inline marks can anchor to character IDs. Blocks and tables are open research ([Peritext][peritext]) |
| 9 | Memory between merges | The whole CRDT structure is always in memory | Stretch, only if Cris asks: the eg-walker idea, section 6.13 |

Speed is not on the list. The core applies an op in about 1.4 microseconds, and a person types 5 to 10 characters
a second. That is also why the core stays from scratch (Cris, 2026-12-21): a library would shrink rows 1 and 2 and
fix none of the limits around the merge (fan out, presence, disk, the join message).

### 6.11 Document records: ID, title, list and delete

**Problem.** A document is known only by its name in `?doc=`. The name is also the file name on disk and the room
name, so it cannot hold spaces or most languages, and renaming it would break every link. There is no list of
documents and no delete (FR21 to FR23).

**Options.**

| Option | For | Against |
| --- | --- | --- |
| A. The name stays the ID and the title (today) | Nothing to build | No real titles. A rename breaks links and moves files |
| B. A stable ID plus a small record on the relay. The relay decides (chosen) | Rename is free. One authority, so no merge rule and no clock in the core (NFR26) | The first metadata in Dipper. A rename needs a connection |
| C. The title lives inside the CRDT document as a second object | A rename works offline | Needs a document that holds several objects (6.15), which is not built |

**Choice: B.** A title changes rarely and needs one answer, which is the case for a single authority (6.1).

- **ID.** What `?doc=` carries today, under the same rule (`isValidDocName`). It never changes. New document makes a
  random ID in the page: 16 characters from `crypto.getRandomValues`. The core is not involved, so it stays free
  of randomness (NFR11). Names typed by hand keep working as IDs.
- **Record.** One file per document, `<data>/<doc>.meta.json`: `{format, id, title, createdAt, updatedAt,
  deletedAt}`. Written as a temp file, synced, renamed. The server passes the time in as an argument, as it does
  for everything else. A document with no record yet has the title "Untitled". As built (B24): the file also
  carries `version: 1`, the times are milliseconds since 1970, and a record file that cannot be read is an error,
  not "no record" (`docs/DESIGN.md`, "Document titles").
- **Title.** 1 to 200 characters after trimming, no line breaks, any language.
- **Protocol.** `welcome` carries `meta: {title}`. A new message `meta` goes both ways: a client sends
  `{t: 'meta', title}`, the relay saves it and sends `meta` to everyone in the room, the sender included. The last
  rename to reach the relay wins. With signed links (B6), a reader may not rename.
- **List.** The relay cannot answer "which documents exist": a link is the only proof of access, and a list would
  give away IDs (FR9). So the list is "documents opened on this device", kept in the browser: `{id, title,
  lastOpened, link}`, updated on every open and every `meta`. The page with no `?doc=` shows it, newest first, with
  New document. A list per person comes with accounts (FR13).
- **Delete.** A new message `delete`. The relay sets `deletedAt`, sends everyone in the room the error `gone`,
  closes the room, and answers every later `hello` for that ID with `gone`. The files stay on disk, so a mistake
  can be undone: `scripts/restore-doc.mjs <id>` clears `deletedAt` on the relay's machine. Removing the files is
  done by hand. On one machine with no key, anyone who can reach the relay may delete, which is only Cris. With
  signed links, only a link with the role `owner` may delete (B6 gains that role).
- **A tab that was offline** and comes back to a deleted document gets `gone`. The page says so and keeps its
  unsent edits in the queue, so a restore does not lose them.
- **As built (B26):** `delete` carries no field and is taken only after the handshake, like `meta`. The restore
  also sets `updatedAt`, and the relay need not stop for it. The start page deletes a row over one short
  connection of its own (hello, `delete`, wait for `gone`). Details in `docs/DESIGN.md`, "Deleting a document".

### 6.12 Up to 100 people in one document

**Where the design stands** (read in `relay.ts` and `sync.ts` at `0492666`):

- The relay sends each `ops` message to every other person in the room the moment it arrives. The frame is encoded
  once. Messages from different senders are not merged into one frame.
- A tab sends its typed ops once per microtask, so about one message per keystroke. It sends its caret the same
  way whenever the caret changes, with no limit per second.
- The relay writes each message to disk and syncs before it acks (NFR5).

So frames out grow with people times people. Worst case, as arithmetic and not as a measurement:

| People typing at once | Messages in per second | Frames out per second, ops only | With caret updates too |
| --- | --- | --- | --- |
| 10 | 50 | 450 | about 900 |
| 100 | 500 | 49,500 | about 99,000 |

The causal check is not the limit: about 250,000 ops per second on one core (3.3). What nobody measured is the
number of socket writes per second in one Node process, and one disk sync per message. B27 measures both with 10,
50 and 100 simulated clients.

**B27's result (2026-12-21).** On one machine, 100 people with 10 typing gave 18,850 frames out per second, which
matches the sum above for that case (4,950 ops frames, about 13,900 caret frames). The relay spent between a
tenth and a sixth of one core on it and p95 was 3 to 6 ms, so NFR23 holds there and none of the three fixes below is
asked for. With all 100 typing, the process that plays the clients was the limit, not the relay
(`docs/BENCHMARKS.md`, "Load").

**On Cris's Mac (2026-12-22)** the same case gave a p95 of 11.1 ms, and with all 100 typing the relay was the slow
part: it passed on about 195 ops a second. A likely reason, not measured: one disk sync per message, which takes
a few ms on that disk. NFR23's case needs 50 ops a second, so B32 is still not asked for, but it is the fix if more
than about 200 ops a second are wanted there.

**Found next to it (2026-12-22): the relay has no limit for a client that reads slowly.** It hands each frame to the
socket and keeps what the client has not read, about one byte per byte, for as long as the connection is open
(measured: 99 MB more for 101 MB unread, 174 MB more for 203 MB). No brief covers it yet. A limit on waiting bytes
per socket fits in B14.

**Three fixes, built only if B27 misses NFR23.** Each is its own small brief.

| Brief | Fix | Cost |
| --- | --- | --- |
| B30 | Batch the fan out: collect what arrives within a short window (20 to 50 ms) and send one frame per person. Frames out stop growing with the number of typists: 100 people at 20 frames a second is 2,000 frames | Up to one window of delay, well inside 200 ms |
| B31 | Limit caret updates to about 10 a second per person, sent in the same batch | A caret can trail by 100 ms |
| B32 | Group the disk sync: one sync for all messages of a window, then ack them all | An ack arrives up to one window later. NFR5 still holds, because the ack still follows the sync |

**Free hosting.** On Cris's Mac there is no daily quota. On Cloudflare's free plan the limit is messages per day,
not people at once (`docs/DEPLOYMENT.md`, 3.4). B32 is what keeps rows written per day low there.

**Why not more relays.** One relay per document is the pattern real products use: Figma's server is the authority
for a file, and tldraw runs one room per document on Cloudflare Durable Objects (`docs/research/bottlenecks.md`).
Section 6.6 stays a written plan.

### 6.13 Very large documents

**Target (NFR24).** 1,000,000 characters with a history of about 5,000,000 ops, usable in under 2 s. The largest
measured document today is automerge-paper: 104,852 characters, 259,778 ops, 255 ms to open from its snapshot.

The merge is not what stands in the way: 2,000 remote edits into a 400,000 character text take 13 ms in the editor
binding (`docs/BENCHMARKS.md`). Three things do, in this order:

1. **The size of everything stored and sent** (6.10, rows 1 and 2). B8 moves from future into phase 2. It is
   designed after B28, the yardstick benchmark, so that it has a target taken from Yjs and Loro on the same
   machine.
2. **The join message** (6.10, row 3). B29 sends the snapshot in parts and lets the page draw between parts.
3. **What the relay reads on open** (NFR7). B5 cut it to about half. The rest needs the rule by bytes (B9, built and off).

**Stretch, a design note only if Cris asks: keep no CRDT structure between merges.** Eg-walker keeps the plain
text and the ops as they were typed, builds the CRDT structure only to merge edits that happened at the same time,
and then drops it. The paper measures 1 to 2 orders of magnitude less memory than the best CRDTs in the steady
state, and a load that reads little more than the text ([Gentle and Kleppmann][egwalker]). Dipper's ops already
record `pos` and `parents` next to the origins (`packages/core/src/types.ts`), so the op format would not change.
It is a large change to the core and is not needed for NFR24.

### 6.14 One language for now

Cris asked on 2026-12-21 whether Rust, Go or Ruby beside TypeScript would give better code and a lighter process.
The decision is TypeScript only, for these reasons. The sources are in `docs/research/bottlenecks.md`, section 3.

| Part | Dipper measures | What is needed |
| --- | --- | --- |
| Apply one op in the core | About 1.4 microseconds | One frame, 16 ms |
| Relay, check and log ops | About 250,000 ops per second on one core, not profiled | 500 per second for 100 fast typists |
| Memory of a loaded document | 79.3 MB for automerge-paper | Too high, but from the data layout: Yjs holds that document in 3.3 MB in plain JavaScript (their number) |

- **Rust compiled to WebAssembly.** Nothing is short of CPU, and what is too large comes from the layout, which
  TypeScript can fix (B8). In two separate benchmarks the Rust and WebAssembly port of Yjs runs about 6 times
  slower than Yjs when edits arrive one at a time, because every keystroke crosses the boundary. The bundle would
  gain 1 to 3 MB (Automerge 1.7 MB and Loro 2.9 MB before compression, against 84 KB for Yjs), which works against
  the phone target (NFR16). The fuzzer and the oracle would need a second home.
- **Go for the relay.** The relay builds snapshots with the same core code as the browser (section 4). A Go relay
  needs a second implementation of the merge that agrees with the first in every case, or a redesign. Step 2 of
  hosting is Cloudflare Workers, where Go runs only through WebAssembly.
- **Ruby.** Nothing in Dipper would get faster or simpler.

**When to look again.** (1) After B8 and B28, a document at the NFR24 target still misses its memory or load
target, and a profile shows the time in the core and not in JSON or the DOM. (2) B27 still misses NFR23 after B30
to B32, and a profile shows the time in Node's socket handling. (3) A native app must share one core with the web.

Code quality comes from the rules in NFR27, the fuzzer and tests written first. A language change does not add to
those.

### 6.15 A document as a container (future, design note only)

Comments, a whiteboard and coding sessions (FR24 to FR26) are not planned. This note exists so that nothing built
before them has to be undone.

**What each needs.**

- **Whiteboard.** Real products do not merge shapes with a text CRDT. Figma keeps a tree of objects, each a map of
  properties, and the last writer wins per property with the server as the authority. Excalidraw lets the last
  writer win per shape, with a version number and a "deleted" flag. In both, text inside a box is one whole value,
  so two people editing one box lose one edit. Dipper could do better there: one small text CRDT per box.
- **Coding sessions.** Code is plain text, so the text CRDT is already the right tool. New: several files in one
  session. Running the code is a sandbox service with its own security design and no part of the merge.
- **Comments.** A comment points at a range. The stable way is to anchor both ends to character IDs, as carets do
  (FR5). Tombstones are what keep such anchors valid after the text around them is deleted, so collecting
  tombstones (6.4, option C) would break comments.
- **Access.** A merge rule cannot enforce who may write. The relay checks every op (6.5).

**The one structural point.** Today a document is exactly one text. The op, the snapshot, the relay's flags and
the presence state all assume it. All three features need the same thing: one document holds several objects, and
each op says which object it is for. Already general: IDs `(agent, seq)`, the Lamport counter, version vectors, the
causal check, the log store interface, undo by ID.

**Decision.** Build none of it now. Reserve the shape: an op and a snapshot may later carry an object ID and a
kind, and "the one text" is the default when they are absent. The log and the snapshot already carry a format
version, so this can be added with a format bump. The cheapest moment is inside B8, which changes the op format
anyway. B8's design must say how an object ID would fit, and must not build it.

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
| API gateway, document service | None. One small record per document, kept by the relay (6.11) | One service with one job. A title and a delete flag do not need a service |
| Not in their design | Offline queue, presence anchored to characters, causal buffer, convergence fuzzer | These are the parts that show the CRDT works |

## 8. Build plan

Built in phases so that a coding agent can take one brief, build one small thing that works, and stop. Every brief in
`docs/BRIEFS.md` has one goal, the files it touches, a test written first, a done check, what it depends on and its
risk. Every PR leaves the app working. Start no brief before Cris approves it.

### 8.1 Phase 1: finish the MVP

| Order | Brief | Branch | What a person gets | Size |
| --- | --- | --- | --- | --- |
| 1 | B10 | `chore/latency-e2e` | Nothing new. A baseline: how fast a keystroke shows, here and in another tab | Small |
| 2 | B27 | `chore/load-test` | Nothing new. Numbers for 10, 50 and 100 people in one document | Small |
| 3 | B11 | `feat/undo-core` | Nothing visible yet. Undo and redo exist in the core, tested | Small |
| 4 | B12 | `feat/undo-keys` | Ctrl+Z and Ctrl+Shift+Z work in both editors | Small |
| 5 | B24 | `feat/doc-title` | A document has a title that anyone in it can rename. The link stays the same | Small to medium |
| 6 | B25 | `feat/doc-list` | A start page: the documents opened on this device, and New document | Small |
| 7 | B26 | `feat/doc-delete` | The owner can delete a document. It can be restored on the relay | Small |
| 8 | B2 | `fix/silent-link` | A tab that lost its link notices within 30 s and reconnects | Small |
| 9 | B1 | `fix/snapshot-retry-wait` | A full disk no longer slows the relay down | Small |
| 10 | B33 | `docs/code-map` | Nothing visible. A one page code map, and a test that the core imports nothing from the other packages | Small |

End of phase 1: the MVP sentence holds, a person can undo a mistake, create, find, rename and delete a document,
and the latency and load targets have numbers.

Held ready, built only if B27 misses NFR23 (section 6.12): B30 `feat/fanout-batch`, B31 `feat/caret-rate`, B32
`feat/group-sync`. Each is small. B32 is needed anyway before B22, because of the daily limits on Cloudflare's free
plan (`docs/DEPLOYMENT.md`, 3.4).

### 8.2 Phase 2: harden storage

| Order | Brief | Branch | What a person gets | Size |
| --- | --- | --- | --- | --- |
| 1 | B7 | `chore/bench-tombstones` | Nothing visible. Numbers to decide on tombstone text | Small |
| 2 | B28 | `chore/bench-yardstick` | Nothing visible. Dipper next to Yjs and Loro on one machine: time, memory, file size, bytes per op | Small |
| 3 | B3 | `chore/relay-flags-from-snapshot` | Nothing visible. The relay can open from a snapshot | Small |
| 4 | B9 | `feat/snapshot-by-size` | Nothing visible. Snapshots keep pace with the log | Small |
| 5 | B4 | `feat/start-over` | A tab away for a long time still syncs and keeps its edits | Medium |
| 6 | B5 | `feat/log-cut` | Large documents open fast. Old history moves to an archive, nothing is deleted | Medium |
| 7 | B8 | `docs/compact-ops-design`, then `feat/compact-ops` | Nothing visible. Ops and the log shrink toward the sizes B28 measured for the libraries. Design first, code after Cris's yes | Large |
| 7a | B34 | `feat/compact-ops-core`, `-wire`, `-history`, `-cut` | Nothing visible. The code of B8, in four PRs | Large |
| 8 | B29 | `feat/welcome-parts` | A very large document opens in parts and the page stays usable while it loads | Medium |

End of phase 2: a document can live for years and reach the size in NFR24, and Dipper's numbers stand next to the
libraries' numbers from the same machine.

### 8.2a Phases 3 and 4: online, then phones

Planned in `docs/DEPLOYMENT.md`, section 6, with briefs B13 to B23 and B6 in `docs/BRIEFS.md`. Hosting is free
only: Cris's Mac with Tailscale Funnel first, then Cloudflare's free plan. Cris's answers of 2026-12-21 are in
`docs/DEPLOYMENT.md`, section 7. Phase 1 comes first, since B2 and B12 feed the phone work, and B24 and B26 add the
messages that B6 must guard.

### 8.3 Future, kept and not scheduled

| Brief or design | What | Why later |
| --- | --- | --- |
| Section 6.5, option A | Accounts (FR13) | A project of its own. Comes after signed links |
| Section 6.2, archive | Version history (FR12) | The archive keeps it possible. Needs its own design |
| Section 6.6 | Many relays | One relay per document is enough for the 100 people target (6.12) |
| Section 6.4, option C | Collect tombstones | Trades a correctness guarantee for memory, and would break comment anchors (6.15) |
| Section 6.15 | Comments (FR24), a whiteboard (FR25), coding sessions (FR26) | Each needs a document that holds several objects. B8 reserves the shape and builds none of it |
| B6, section 6.5 | File sharing | Cris's answer of 2026-12-21: it means giving people access to a document. That is the signed link of FR9, in phase 3 |
| Section 6.13 | No CRDT structure between merges, the eg-walker idea | A large change to the core. Not needed for NFR24. A design note only if Cris asks |
| Section 6.14 | A second language | Nothing is short of CPU. Three written triggers say when to look again |
| `docs/DEPLOYMENT.md`, 3.4 | Regular heavy use by 100 people on free hosting | Cloudflare's free plan limits messages per day. A paid plan or Cris's Mac lifts it |

### 8.4 Dependencies and risks

- B12 needs B11. B25 and B26 need B24. B5 needs B3, B4 and B9. B8 needs B5 and B28. B29 needs B8. B30, B31 and B32
  need B27. Nothing else in phases 1 and 2 depends on another brief.
- B1 and B9 both change when a snapshot is taken (`takeSnapshot`, `snapshotDue`). Whichever merges second rebases on
  the first and keeps both tests.
- B2, B4, B6, B24, B26, B29 and the code part of B8 each raise the protocol version. Whichever merges later raises
  it again from what is on `qa`. Undo (B11, B12) does not touch the protocol.
- B6 (phase 3) must guard the messages that B24 and B26 add: a reader may not rename, and only an owner link may
  delete (6.11).
- Highest risk: B4 (start over), B5 (the first change that moves stored data) and B8 (the op format, the log and the
  wire at once). All three have fuzz tests as their guard, and B8 is designed on paper first.

### 8.5 Requirements and the brief behind each

| Requirement | Covered by | Gap |
| --- | --- | --- |
| FR1 to FR8 | Built (M1 to M6) | None |
| FR11 undo and redo | B11, B12 | Keeping the undo list across a reload. Future |
| FR21 title and rename | B24 | A rename while offline. Not planned: the relay decides (6.11) |
| FR22 document list | B25 | The list is per device until accounts exist (FR13) |
| FR23 delete | B26 | Removing the files of a deleted document is done by hand |
| FR10 start over | B4 | None |
| FR9 | B6, phase 3 (8.2a) | None |
| FR12, FR13, FR24 to FR26 | Future (8.3) | Not scheduled on purpose |
| NFR1, NFR5, NFR8, NFR11 | Met today | None |
| NFR2, NFR3 latency | B10 | None after B10 |
| NFR4 no lost edits | Met | A tab killed within milliseconds of a keystroke. Accepted limit |
| NFR6 fast open | Met (one run) | B10 can add a large document case |
| NFR7 open cost per document | B9, then B5 | The archive still grows. Compressing or moving it is future |
| NFR9 access | B6, B14, phase 3 | None |
| NFR10 heal by itself | B2 (client side), B15 (relay side) | None |
| NFR12 undo speed | B11 measures it | None |
| NFR23 people per document | B27 measured it: it holds on one machine, so B30 and B31 stay held. B32 is still needed before B22 | Free hosting limits messages per day (`docs/DEPLOYMENT.md`, 3.4) |
| NFR24 very large documents | B8, B29, with B9 and B5 | The target is checked with a generated document, since no real trace is that large |
| NFR25 memory of an open tab | B28 sets the target, B8 meets it | None after B8, if the target is met |
| NFR26 one authority | B24, B26, B6 | None |
| NFR27 easy to change | B33 | The notes per algorithm are kept up by each brief (`docs/BRIEFS.md`, rules) |
| Section 6.7 | B1, B2, B4, B5, B29 | None |

## 9. Decisions and open questions

Cris answered the first round on 2026-12-14:

1. Version history: keep it as a future requirement (FR12). The log cut keeps old history in an archive.
2. Accounts: future (FR13). The MVP has no accounts and runs on one machine.
3. About 10 people per document on one relay is the MVP target. Growth is future.
4. Compact ops (B8): design it later. Future, not in the order.
5. Undo is in the MVP (FR11, B11, B12).
6. The plan is in phases, small working slices first (section 8).

Second round, 2026-12-14:

7. Undo list lost on a reload: fine for the MVP.
8. The archive grows with history: fine for now. Keep what the relay reads on open small, and improve the archive
   later.

Third round, settled: $0 with no card on file (2026-12-14); free hosting, friends anywhere and no store app
(2026-12-21). See `docs/DEPLOYMENT.md`, section 7.

Fourth round, 2026-12-21, after Cris listed his requirements and the research in `docs/research/bottlenecks.md`:

9. Documents get a title apart from the ID, a list on the device, a rename and a delete by the owner, in phase 1
   (FR21 to FR23, section 6.11).
10. People per document: 10 is the MVP promise, measured. 100 is the next target, with a load test at 10, 50 and
    100 (NFR23, B27). This replaces item 3.
11. "Massive" means 1,000,000 characters, usable in under 2 s (NFR24). Compact ops (B8) move into phase 2. This
    replaces item 4.
12. Consistency is written as strong eventual consistency for text, with the relay as the one authority for
    document records and access (NFR1, NFR26, section 6.1).
13. Offline editing stays as built (FR4).
14. The core stays written from scratch. Libraries appear only in a yardstick benchmark (B28), which needs one line
    changed in `AGENTS.md` when that brief is approved.
15. TypeScript only for now. Section 6.14 says when to look again.

16. "File sharing" means giving other people access to a document and editing it together, not attaching files.
    It is covered by FR3 (built) and FR9 (B6). Nothing new to build for it.
