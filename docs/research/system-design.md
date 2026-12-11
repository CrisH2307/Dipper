# R2: System design research

## What the four systems do

**Figma (server authority, not a true CRDT).** One server process per open document. Conflicts resolve per property, like a last writer wins register in server order, so simultaneous edits to one text value do not merge; "inspired by" CRDTs, not a true one. On reconnect the client downloads a fresh copy, then reapplies offline edits [1]. Pending changes sit in IndexedDB, are sent on reconnect, and are cleared only after the ack [3]. Persistence: the file lives in memory, a checkpoint goes to S3 every 30 to 60 seconds, and each change gets an incrementing per file sequence number and is written asynchronously to a DynamoDB journal. Load is checkpoint plus newer journal entries; a lock keeps one writer per journal [2]. Cursors and selections are shown [4]; the mechanism is unverified (no post describes it).

**Google Docs (OT, central server).** The document is a revision log, rebuilt by replay; editors transform incoming changes against their local version [5]. The client sends one pending change at a time and holds the rest until the ack. The server transforms each change against everything committed since that client last synced and stores it as the next revision [6]. Sharding and presence are unverified: these posts omit them and no official source on the mechanism was found.

**Linear (sync engine, server ordered).** Each executed transaction increments a global lastSyncId; delta packets go to all clients, including the originator. Clients cache transactions in IndexedDB while offline, resend on reconnect, and use sync IDs to spot missing packets [8]. Caveat: [8] is an unofficial reverse engineering study; the official talk page [7] has no technical text.

**Yjs with y-websocket (CRDT, relay server).** SyncStep1 carries a state vector, SyncStep2 the updates the peer lacks, Update live changes. The server answers SyncStep1 with SyncStep2, then its own SyncStep1 [9]. Awareness is a separate protocol: per client state plus a clock, rebroadcast every 15 s, removed after 30 s without refresh [9]. The server relays updates and awareness and can persist to LevelDB; scaling is pub/sub between servers, or consistent hashing so one server handles a document [10]. In y-redis each document is a Redis stream, a worker merges updates into S3 or Postgres and then cleans Redis, and the server keeps no Yjs state in memory after initial sync [11].

## Decisions for Dipper

| Topic | Finding | Dipper decision |
|---|---|---|
| Server role | Figma and Docs rely on server order to resolve conflicts [1][6]; Yjs servers only distribute [10]. | Relay that persists: validates op shape, appends to the log, fans out. Never transforms or reorders; convergence stays a library property (M2 fuzzes it). |
| Sync handshake | Yjs: client sends a state vector, server replies with the diff, then its own vector [9]. | Same shape with a version vector. One code path for load and reconnect; ops idempotent by (replica, seq). |
| Persistence | Figma: checkpoint plus sequence numbered journal [2]. Docs: revision log [5]. | Append only op log with a server sequence number, plus periodic snapshots stamped with it. Load is snapshot plus tail. |
| Compaction | y-redis merges updates and trims the stream [11]. Deleted list elements stay as tombstones in the JSON CRDT paper [12]. | Compact log into snapshots; keep tombstones in v1 (documented cost). |
| Presence | Yjs keeps awareness outside the document, 15 s refresh, 30 s timeout [9]. | Ephemeral channel, cursor as element ID, 15 s heartbeat, 30 s timeout, never logged. |
| Offline | Figma and Linear queue changes in IndexedDB [3][8]. | Unacked ops in IndexedDB, deleted only after ack; reconnect reruns the handshake. |
| Scaling | One owner per document [1][10] or pub/sub fan out [10][11]. | Single node. Design note only: route by hash of doc ID; evict idle docs after a snapshot. |

## Design Google Docs: interview answer outline

1. **Requirements.** Concurrent editing with convergence, local apply first, cursors, history, offline tolerance.
2. **API.** REST: create document, fetch snapshot at revision. WebSocket per document: `join(docId, lastRev)`, `op(baseRev, change)`, `ack(rev)`, `remoteOp(rev, change)`, `presence(cursor)`.
3. **Data model.** Metadata and ACL; revision log keyed (docId, rev); snapshots every N revisions.
4. **Sync path.** Client applies locally and sends one pending change with its base revision. The owner server transforms it against later revisions, assigns the next, persists, acks, broadcasts. Clients transform incoming changes against their pending ones [5][6].
5. **Storage.** Log partitioned by docId; snapshots in blob storage; hot documents in memory [2].
6. **Scaling.** One sequencer per document; consistent hash on docId; unload idle documents.
7. **Failure modes.** Owner crash: snapshot plus log, clients rejoin with lastRev. Duplicates: dedupe by (clientId, clientSeq). Long offline: refetch a snapshot, rebase pending changes. Split ownership: lease or fencing token per document (Figma: lock [2]).

**OT vs CRDT.** Most deployed OT systems (not OT as such), Google Docs included, rely on a single server to fix a total order, and client and server must both transform correctly [6][12]. A CRDT merges on the client without ordering guarantees from the network, which suits offline and peer to peer, at the cost of per element IDs and tombstones [12]. Rule of thumb: OT when a server is always in the path, a CRDT when replicas must merge without one.

## Decisions this changes in the plan

- M5: the relay persists the op log from day one (the handshake needs it).
- M5: the server stamps each logged op with a per document sequence number [2], for snapshots and tailing only, never merge order.
- M5: specify the two way version vector handshake first; presence is a separate channel, cursors anchored to element IDs.
- M6: snapshot plus tail log, IndexedDB queue cleared only on ack, presence heartbeat 15 s and timeout 30 s.
- M2: fuzz duplicate and reordered delivery, since reconnect resends ops.
- Out of scope: multi server routing, pub/sub, tombstone garbage collection.

## Sources

1. Figma, "How Figma's multiplayer technology works" (2019): https://www.figma.com/blog/how-figmas-multiplayer-technology-works/
2. Figma, "Making multiplayer more reliable": https://www.figma.com/blog/making-multiplayer-more-reliable/
3. Figma, "Behind the feature: The hidden challenges of autosave": https://www.figma.com/blog/behind-the-feature-autosave/
4. Figma, "Multiplayer Editing in Figma" (launch post): https://www.figma.com/blog/multiplayer-editing-in-figma/
5. Google Drive Blog, "What's different about the new Google Docs: Conflict resolution" (22 Sep 2010): https://drive.googleblog.com/2010/09/whats-different-about-new-google-docs_22.html
6. Google Drive Blog, "What's different about the new Google Docs: Making collaboration fast" (23 Sep 2010): https://drive.googleblog.com/2010/09/whats-different-about-new-google-docs.html
7. Linear, "Scaling the Linear Sync Engine" (talk page, Tuomas Artman, 2023; no technical text): https://linear.app/now/scaling-the-linear-sync-engine
8. Unofficial study, "Reverse engineering Linear's sync engine": https://github.com/wzhudev/reverse-linear-sync-engine
9. y-protocols PROTOCOL.md: https://github.com/yjs/y-protocols/blob/master/PROTOCOL.md
10. Yjs docs, y-websocket: https://docs.yjs.dev/ecosystem/connection-provider/y-websocket
11. y-redis README: https://github.com/yjs/y-redis
12. Kleppmann and Beresford, "A Conflict-Free Replicated JSON Datatype" (arXiv 1608.03960): https://arxiv.org/abs/1608.03960v1
