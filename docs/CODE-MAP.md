# Code map

Where things are, in names and paths. The reasons are in [DESIGN.md](DESIGN.md) and [SYSTEM-DESIGN.md](SYSTEM-DESIGN.md).

## The three packages

| Package | Owns | May import |
| --- | --- | --- |
| `packages/core` | The document (`doc.ts`), the two orderings (`integrate/`), the two stores (`store/`), snapshots, presence, undo, the wire messages (`protocol.ts`), the simulated network and fuzzer (`sim/`) | Only its own files |
| `packages/server` | The relay (`relay.ts`), its check of an op before it is logged (`logged.ts`), the check of a link's key (`auth.ts`), the maker of links (`link.ts`), the limits on sockets and messages (`limits.ts`), the one HTTP server for sockets on `/ws`, the health check and the built page (`server.ts`, `static.ts`, `main.ts`), when a snapshot is taken (`snapshot.ts`), the files on disk (`store/file.ts`) and the lines of a log (`store/lines.ts`) | `@dipper/core`, `ws`, `node:` |
| `packages/client` | The editor page (`main.ts`), the two editors, the connection (`sync.ts`), the offline queue, the start page, and the learning pages (`pages/`, served by `npm run dev` only) | `@dipper/core`, `@codemirror/*` |
| `packages/yardstick` | Not shipped. A script that measures Dipper next to Yjs and Loro (`run.ts`, `libraries.ts`). Nothing imports it | `@dipper/core`, `packages/core/bench/trace.ts`, `yjs`, `loro-crdt`, `node:` |

The arrows point one way: client and server import the core, the core imports neither, and client and server never
import each other. `imports.test.ts` in each package's `test` folder fails when a file under `src` breaks this.

## The interfaces between the parts

| Name | File | Between |
| --- | --- | --- |
| `Doc` | `packages/core/src/doc.ts` | Everything and the document: `insert`, `delete`, `apply`, `applyAll`, `onChange`, `onSettled`, `snapshot`, `loadSnapshot`, `beginLoad`, `blank`, `startOver`, `startOverFrom`, `opsSince`, `runsSince`, `anchorAt`, `posOfAnchor` |
| `Integrate` | `packages/core/src/integrate/types.ts` | `Doc` and an ordering (`fuguemax.ts`, `rga.ts`) |
| `ItemStore` | `packages/core/src/store/types.ts` | `Doc`, an ordering, and a store (`tree.ts`, `linear.ts`) |
| `OpLogStore`, `OpLogStores` | `packages/server/src/store/types.ts` | The relay and where it saves (`file.ts`, `memory.ts` for tests) |
| Wire messages | `packages/core/src/protocol.ts` | Client and relay: `hello`, `welcome`, `welcome-part`, `ops`, `ack`, `presence`, `meta`, `delete`, `ping`, `pong`, `error` |
| `Editor` | `packages/client/src/editor.ts` | The page and an editor (`editor-cm.ts`, `editor-textarea.ts`) |

The core's public names are the exports of `packages/core/src/index.ts`.

## Where each requirement lives

The requirements are in [SYSTEM-DESIGN.md](SYSTEM-DESIGN.md), section 2. Paths are under `packages/`.

| ID | What | Code |
| --- | --- | --- |
| FR1 | Open a document by name | `core/src/protocol.ts` (`isValidDocName`), `client/src/config.ts`, `server/src/relay.ts` (`onHello`) |
| FR2 | Insert and delete by code point | `core/src/doc.ts`, `client/src/binding.ts`, `client/src/text/` |
| FR3 | See the edits of others | `client/src/sync.ts`, `server/src/relay.ts` (`onOps`), `core/src/doc.ts` (`apply`) |
| FR4 | Edit with no connection | `client/src/offline-queue.ts`, `client/src/indexeddb-storage.ts`, `client/src/sync.ts` |
| FR5 | Carets of others | `core/src/presence.ts`, `client/src/cursors.ts`, `client/src/carets-cm.ts`, `server/src/relay.ts` (`onPresence`) |
| FR6 | One ordering per document | `core/src/integrate/`, `client/src/orderings.ts`, `server/src/relay.ts` (`algorithm-mismatch`) |
| FR7 | Connection state and unsent edits | `client/src/sync.ts` (`status`, `pending`), `client/src/status.ts` |
| FR8 | Compare page and fault lab, not in the product | `client/src/pages/`, `core/src/sim/`, `core/src/scenarios.ts`, `client/src/product.ts` |
| FR10 | A client that was away too long starts over | `core/src/doc.ts` (`startOver`), `core/src/protocol.ts` (`startOver` in `welcome`), `server/src/relay.ts` (`onHello`, `Room.base`), `client/src/sync.ts` |
| NFR24 | A large document reaches a new client in parts | `core/src/protocol.ts` (`welcomeParts`, `parts` in `welcome`, `welcome-part`), `core/src/doc.ts` (`beginLoad`, `blank`, `startOverFrom`), `server/src/relay.ts` (`onHello`, `sendPart`, `Session.joining`), `client/src/sync.ts` (`joining`, `onLoading`), `client/src/status.ts` (`loadingText`) |
| NFR7, FR12 | The log is cut at a snapshot, and old ops are kept in an archive | `server/src/store/types.ts` (`cutBelow`, `loadBase`), `server/src/store/file.ts`, `server/src/relay.ts` (`cut`, `fromBase`), `server/src/snapshot.ts` (`buildSnapshot`) |
| FR14, NFR20 (both in [DEPLOYMENT.md](DEPLOYMENT.md)) | One address for the page, the relay and a health check (the first step: one port) | `server/src/server.ts` (`WS_PATH`, `HEALTH_PATH`, `staticDir`), `server/src/static.ts` (`serveStatic`, `fileFor`), `server/src/main.ts` (`STATIC_DIR`), `client/src/config.ts` (`OWN_ORIGIN`, `RELAY_PATH`) |
| NFR9 | Nobody without a link reads or writes a document | `server/src/auth.ts` (`makeToken`, `checkToken`, `accessWith`), `server/src/relay.ts` (`Access`, `onHello`, `Session.role`), `core/src/protocol.ts` (`token` in `hello`, `role` in `welcome`, `forbidden`, `mayEdit`, `mayDelete`), `server/src/server.ts` (`key`, `origins`, `isLoopback`, `readOrigins`), `server/src/main.ts` (`DIPPER_KEY`, `DIPPER_ORIGINS`), `server/src/link.ts` and `scripts/make-link.mjs` (`npm run link`). The page: `client/src/config.ts` (`tokenOf`, `token`), `client/src/sync.ts` (`token`, `role`, `onRole`), `client/src/rights.ts` (`pageRights`), `client/src/binding.ts` (`setReadOnly`), `client/src/history.ts` (`lock`), `client/src/delete-doc.ts` (`token`), `client/src/status.ts` (`roleText`, `refusalText`) |
| NFR21 | One person or one broken page cannot use the relay up | `server/src/limits.ts` (`Limits`, `readLimits`, `SocketCounts`, `Pace`, `clientAddress`, `sendWithin`), `server/src/server.ts` (`limits`, the upgrade and the `message` handler), `server/src/main.ts` (the `DIPPER_MAX_*` and `DIPPER_MESSAGE*` settings, `DIPPER_TRUST_PROXY`) |
| FR18 (the relay's side) | A client that vanished is dropped within about a minute, and its caret goes | `server/src/server.ts` (`PING_INTERVAL_MS`, `pingIntervalMs`, `round`, `alive`) |
| NFR22, and FR14 on Cris's Mac | A log with no text, token or key in it, and one command that shares Dipper | `server/src/log.ts` (`LogEvent`, `lineFor`, `failureOf`, `logTo`), `server/src/relay.ts` (`RelayEvent`, `onEvent`, `docOf`), `server/src/server.ts` (`log`, `public`, `missingForPublic`), `server/src/main.ts` (`DIPPER_PUBLIC`, the `start` and `stop` lines), `server/src/share.ts` (`shareSettings`), `scripts/share.mjs`, `scripts/smoke-share.mjs`, [DEPLOY-MAC.md](DEPLOY-MAC.md) |
| FR11 | Undo and redo | `core/src/undo.ts`, `client/src/history.ts`, both editors |
| FR21 | Titles | `core/src/protocol.ts` (`meta`, `cleanTitle`), `server/src/relay.ts` (`onMeta`), `client/src/title.ts` |
| FR22 | Start page | `client/src/start-page.ts`, `client/src/doc-list.ts`, `client/src/indexeddb-storage.ts` |
| FR23 | Delete and restore | `server/src/relay.ts` (`onDelete`), `server/src/store/file.ts` (`restoreDoc`), `scripts/restore-doc.mjs`, `client/src/delete-doc.ts` |

## One keystroke, file by file

1. `client/src/editor-cm.ts`: CodeMirror applies the key and hands the transaction to the binding.
2. `client/src/binding.ts`: turns it into code point positions (`text/`) and calls `Doc.insert` or `Doc.delete`.
3. `core/src/doc.ts`: makes one op per code point. The ordering (`integrate/fuguemax.ts`) picks the place, the store
   (`store/tree.ts`) keeps the item, and `onChange` tells the listeners.
4. `client/src/history.ts` records the ops for undo. `client/src/offline-queue.ts` saves them in IndexedDB.
5. `client/src/sync.ts`: `SyncClient` sends them in an `ops` message, written by `core/src/protocol.ts`, which packs them into runs (`core/src/run.ts`) and unpacks them on the other side.
6. `server/src/server.ts` reads the frame and calls `Relay.receive` in `server/src/relay.ts`.
7. `server/src/relay.ts`, `onOps`: drops ops it already has, appends the rest to the log (`store/file.ts`, one line per run), answers
   `ack`, and sends `ops` to the others in the document. `snapshot.ts` says whether a snapshot is due.
8. The sender's `sync.ts` reads the `ack`, and the queue removes the ops from IndexedDB.
9. Each other client's `sync.ts` calls `Doc.applyAll`. `doc.ts` holds an op back until what it depends on is there,
   then places it. `binding.ts` hears `onChange` and `onSettled` and gives CodeMirror one transaction.

## The core algorithms and their notes

Each should have a note in [DESIGN.md](DESIGN.md) that says what it guarantees, what it costs and which test checks
it. "None" means the note does not say it yet.

| Algorithm | File in `core/src` | Section in DESIGN.md | Guarantee | Cost | Test |
| --- | --- | --- | --- | --- | --- |
| Buffer for ops that arrive early | `doc.ts` | M1 | "Causal buffering inside the library" | "The buffer is indexed by what each op waits for" | None |
| RGA ordering | `integrate/rga.ts` | M1 | None | None | M3, "Shared tests run under both orderings" |
| FugueMax ordering | `integrate/fuguemax.ts` | M3 | "Why FugueMax and not Fugue or YATA" | M4, "Complexity", last paragraph | "The list form is checked against the proven form" |
| Linear store | `store/linear.ts` | M4 | None | "Why replace the linear store" | None |
| Tree store | `store/tree.ts` | M4 | "The linear store stays, as the oracle" | "Complexity" | "What checks the tree" |
| Snapshot as runs | `snapshot.ts` | M6, Snapshots | None | "What it costs, measured" | None |
| Ops as runs: pack, unpack, split, the one run rule | `run.ts` | Ops as runs | "What part 1 guarantees" | "Cost" | "Tests of part 1" |
| The history of a document as runs | `run.ts` (`RunList`), `doc.ts` (`runsSince`, `opCount`) | Ops as runs | "Part 3 of 4, first step": "What it guarantees" | "Cost" | "Tests" |
| The ops a store holds in memory, as runs | `server/src/store/held.ts` (`HeldOps`), `run.ts` (`RunList.from`, `unpackRun`, `runsNotIn`) | Ops as runs | "Part 3 of 4, second step": "What it guarantees" | "Cost" | "Tests" |
| The cut writes the log again packed | `server/src/store/lines.ts` (`packedLines`), `store/file.ts` (`writePacked`, `newest`), `store/memory.ts` | Ops as runs | "Part 4 of 4": "What it guarantees" | "Cost" | "Tests" |
| Carets as character IDs | `presence.ts` | M6, Presence | "Why carets are character IDs and not indexes" | None | None |
| Undo and redo | `undo.ts` | Undo | "What it guarantees" | "Cost" | "Tests" |
| A snapshot loaded in parts | `doc.ts` (`beginLoad`, `blank`, `startOverFrom`), `snapshot.ts` (`RunCheck`, `SeqSet`), `store/tree.ts` (`text`, `inOnePiece`), `protocol.ts` (`welcomeParts`) | A snapshot in parts (B29) | "Part 1 of 3" and "Part 2 of 3": "What it guarantees" | "Cost" | "Tests" |
| A load by runs | `store/types.ts` (`ItemStretch`, `append`, `assertStretch`), `store/tree.ts` (`append`, `RunIndex.holdsAny`), `snapshot.ts` (`stretchesOf`), `doc.ts` (`beginLoad`) | A snapshot in parts (B29) | "A load by runs": "What it guarantees" | "Cost" | "Tests" |
| Start over from a snapshot | `doc.ts` (`startOver`) | Start over | "What it guarantees" | "Cost" | "Tests" |
| Cutting the log (in `server/src`, not the core) | `store/file.ts` (`cutBelow`), `relay.ts` (`cut`, `fromBase`) | The cut | "What it guarantees" | "Cost" | "Tests" |
| Fuzzer and shrinker | `sim/` | M2 | "What a run checks" | "Measured cost" | "The fuzzer is tested against planted bugs" |
