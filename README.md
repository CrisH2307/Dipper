# Dipper

A collaborative text editor built on a text CRDT written from scratch in TypeScript. No Yjs, no Automerge, no other CRDT or sync library. Two or more people type in the same document, offline or online, and every copy ends with the same text.

The point of the project is to be able to explain every part: why the ordering rule is what it is, why the data structure is what it is, and what was measured. The reasoning is in [docs/DESIGN.md](docs/DESIGN.md), the sources in [docs/RESEARCH.md](docs/RESEARCH.md).

## What is in it

- **Core** (`packages/core`): the CRDT. One op per code point, IDs of the form `(agent, seq)`, two ordering rules behind one interface (RGA and FugueMax), a balanced tree store, a causal buffer, snapshots and a presence table.
- **Server** (`packages/server`): a WebSocket relay. It checks each op, appends it to a log on disk and sends it to the other clients of the document. It also saves snapshots and passes carets on.
- **Client** (`packages/client`): a browser page with a CodeMirror 6 editor (and a textarea fallback), a sync client with reconnect, an offline queue in IndexedDB and remote carets. Two more pages show RGA next to FugueMax, and step through a fuzz seed.

## Architecture

```mermaid
flowchart LR
  subgraph TabA["Browser tab A"]
    EA["Editor (CodeMirror 6 or textarea)"] <--> BA["Binding: edits to ops, ops to edits"]
    BA <--> DA["Doc (core CRDT)"]
    DA <--> SA["Sync client"]
    DA --> QA["Offline queue (IndexedDB)"]
    QA -. "restored on load" .-> DA
  end
  subgraph Relay["Relay (Node)"]
    R["Rules: causal check, dedup, fan out"] --> L[("Op log, JSON Lines")]
    R --> S[("Snapshot file")]
  end
  subgraph TabB["Browser tab B"]
    SB["Sync client"] <--> DB["Doc (core CRDT)"]
    DB <--> BB["Binding"] <--> EB["Editor"]
  end
  SA <-- "hello, welcome, ops, ack, presence (JSON over WebSocket)" --> R
  R <-- "same protocol" --> SB
```

Inside `Doc`:

```mermaid
flowchart TB
  A["insert / delete at an index"] --> B["Tree store: index to item in O(log n)"]
  B --> C["Op: id, origins, parents"]
  D["Remote op"] --> E["Causal buffer and dedup"]
  E --> F["Integrate: RGA or FugueMax decides the place"]
  C --> F
  F --> G["Tree store: runs of characters in a B-tree, counts per child"]
  G --> H["Change listeners: editor binding, sync client, offline queue"]
```

How the parts talk:

1. A keystroke becomes one op per code point. The op names the characters it was typed between, by ID, not by index.
2. The sync client sends the op to the relay. The relay appends it to the log only if everything it depends on is already there, then sends it to the other tabs.
3. Each tab places the op with the same ordering rule, so all tabs reach the same order whatever order the ops arrive in.
4. A tab that was away says which ops it has (a version vector) and gets exactly the ones it lacks. A tab with nothing gets a snapshot and the ops logged after it.

## How to run

Needs Node 22.18 or newer.

```bash
npm ci
npm run dev
```

This starts the relay on port 8787 and the pages on port 5173. Open http://localhost:5173/?doc=demo in two tabs and type in both. If another program has one of those ports, the next free one is used, and the first lines printed say which address to open.

| Page | What it shows |
| --- | --- |
| `http://localhost:5173/` | The start page: the documents opened in this browser, newest first, a New document button, and Delete for everyone on each row. |
| `http://localhost:5173/?doc=demo` | The editor on the document `demo`. Add `&editor=textarea` for the fallback editor. |
| `http://localhost:5173/compare.html` | The same concurrent edits under RGA and under FugueMax, side by side. For study, not shipped. |
| `http://localhost:5173/lab.html` | One fuzz seed, step by step. For study, not shipped. |

What ships is the editor alone. `npm run build:client` builds only the editor page, with no link to the other two pages, and the built editor runs only the default ordering (FugueMax). The built editor page also leaves out the tools for the person building Dipper: the line that explains the CRDT, the "Go offline" switch, the box of facts and the hints under the editor. All of these, the two study pages and `?algorithm=rga` work under `npm run dev`.

### The built editor on one port

This is the shape Dipper has when it is deployed: one program serves the page, the relay and a health check on one address.

```bash
npm run build:client
STATIC_DIR=packages/client/dist npm run dev:server
```

Open http://localhost:8787/?doc=demo in two tabs. The page finds the relay by itself at `/ws` on the same address. http://localhost:8787/healthz answers `{"ok":true}` while the relay can write its data folder.

### Documents that open only from a link

Give the relay a key, and it opens a document only for a link made with that key. Make a key once and keep it out of the repository:

```bash
export DIPPER_KEY="$(openssl rand -base64 32)"
```

Start the relay with it, and print a link for a document:

```bash
STATIC_DIR=packages/client/dist npm run dev:server
npm run link -- notes --role write --days 7
npm run link -- --new --role owner
```

A link is for one document and one role, until the day it runs out. `read` sees the document, `write` also edits and renames, `owner` also deletes. `--new` makes a link for a document that does not exist yet. `--base https://your-host` sets the address the link points at. Whoever has a link has its role, so send it only to the people it is for. One link cannot be taken back: a new key ends all links at once.

Open a printed link in a browser. With a `read` link the page shows the text and a line that says the link cannot change it, and takes no typing. With a `write` link there is no Delete button. An address with no key, or with a key for another document, shows why it does not open. On a relay with a key, "New document" on the start page cannot open anything: make the document with `npm run link -- --new`.

Things to try in the editor: give the document a title in the field above the text and watch it change in the other tab, type in both tabs at once, press "Go offline" in one tab and edit in both and go back online, reload a tab while it is offline, stop and restart `npm run dev`, move the caret in one tab and watch it in the other.

Other commands:

| Command | What it does |
| --- | --- |
| `npm test` | All unit, property and acceptance tests (vitest). |
| `npm run e2e` | The pages in headless Chromium, and the phone layout in Chromium and WebKit (Playwright). The tests start a relay and pages of their own on free ports, also while `npm run dev` is running. Needs `npx playwright install chromium webkit` once. |
| `npm run e2e:latency` | Types 200 keys in Chromium and prints how long a key takes to show, in the same tab and in another tab. Also times saving and opening the browser's copy of a large document. Takes about a minute and a half. Not part of `npm run e2e`. |
| `npm run walkthrough` | Plays the editor slowly in two frames side by side and records a video and pictures into `walkthrough/`. |
| `npm run fuzz` | The convergence fuzzer: 10,000 seeded runs for each ordering rule. |
| `npm run bench` | Replays real editing traces and prints the timings. Takes about 13 minutes. |
| `npm run bench:order` | Times a document that receives its ops in order, reversed and shuffled. |
| `npm run bench:undo` | Times one undo and one redo of a paste and of a cut. |
| `npm run bench:tombstones` | Counts the deleted characters in the editing traces and what their text costs in a snapshot and in memory. |
| `npm run bench:start-over` | Times a document that starts over from a snapshot and keeps its own edits. |
| `npm run bench:yardstick` | Measures Dipper next to Yjs and Loro on the same traces: time, saved size, bytes sent and memory. For development only, the two libraries are never in the product. |
| `npm run bench:editor` | Times the CodeMirror binding on large documents, without a browser. |
| `npm run bench:relay` | Times the relay and its file store under one large paste, and a join afterwards. Then shows what is on disk, and how long a document takes to open, with and without the cut of the log. |
| `npm run bench:load` | Load test: 10, 50 and 100 clients in one document on the real relay. Takes about 4 minutes. |
| `npm run bench:join` | Opens a large made up document with a real relay and a real sync client in one program, and prints the longest pause on each side. 200,000 characters by default, about 20 seconds. Add `-- --chars 1000000` for the large case: about 3 minutes and 2 GB of memory. |
| `npm run typecheck` | Type checks core, client, server and the browser tests. |
| `npm run build:client` | Builds the pages into `packages/client/dist`. |
| `npm run link -- <id>` | Prints a link that opens one document, for a relay that has a key. Needs `DIPPER_KEY`. |
| `npm run share` | Builds the editor and starts the relay with it on `127.0.0.1:8787`, as a relay that a tunnel puts on the internet. Needs `DIPPER_KEY` and `DIPPER_ORIGINS`. The steps are in [docs/DEPLOY-MAC.md](docs/DEPLOY-MAC.md). |
| `npm run smoke:share` | Tries `npm run share` from end to end on this machine, with a folder and a key of its own: the page, a link, typed text, a restart, and a log with no text, token or key in it. A few seconds. |

The relay reads `PORT` (default 8787), `HOST` (default `127.0.0.1`, this machine only), `DATA_DIR` (default `data`), `STATIC_DIR` (not set by default: the folder of the built page, which the relay then serves too), `DIPPER_KEY` (not set by default: the key links are signed with) and `DIPPER_ORIGINS` (not set by default: the sites whose pages may connect, separated by commas). Without `DIPPER_KEY` the relay starts only on this machine's own address. `DIPPER_PUBLIC=1` says that the relay can be reached from the internet although it listens on this machine alone, as behind a tunnel: it then starts only with `DIPPER_KEY` and `DIPPER_ORIGINS`. `npm run share` sets it.

The relay prints one line of JSON for each thing that happens: `start`, `join`, `leave`, `delete`, `refused`, `failure`, `stop`. A line holds the name of a document, counts and codes. It never holds text, a title, a link or the key. The fields are listed in [docs/DEPLOY-MAC.md](docs/DEPLOY-MAC.md), "Read the log".

The relay also limits what one visitor can use. Each of these is a whole number, and 0 switches the limit off:

| Setting | Default | What it limits |
| --- | --- | --- |
| `DIPPER_MAX_SOCKETS` | 200 | Connections open at once, in all |
| `DIPPER_MAX_SOCKETS_PER_ADDRESS` | 20 | Connections open at once from one address |
| `DIPPER_MESSAGES_PER_SECOND` | 50 | Messages one connection may send per second. Over it the connection is slowed down, not closed |
| `DIPPER_MESSAGE_BURST` | 200 | Messages one connection may send at once before the rate counts. One paste of 100,000 characters is 200 messages |
| `DIPPER_MAX_WAITING_MB` | 128 | What may wait for one client that does not read. Over it the connection is cut off |

`DIPPER_TRUST_PROXY` names the header a proxy in front of the relay writes the visitor's address into, for example `x-forwarded-for`. Set it only when the relay is behind such a proxy: without it the header is ignored, because anyone could send it.

### Delete a document, and bring one back

**Delete.** Press "Delete document" above the editor, or "Delete for everyone" on its row of the start page. The page asks first, and the question names the title and the ID. After a yes, every tab that has the document open says it was deleted, and its address opens it for nobody. "Remove from list" on the start page is something else: it only forgets the row in this browser.

**Restore.** A delete removes no file. It writes the time into `deletedAt` in `<DATA_DIR>/<id>.meta.json`, and the relay then turns everyone away. To bring the document back, run this on the machine that runs the relay, from the folder of this repository. `<id>` is what the address carries after `?doc=`. The relay can stay running.

```bash
node scripts/restore-doc.mjs <id>
```

It prints what it did. The document then opens again with the text and the title it had. If `npm run dev` or the relay was started with another `DATA_DIR`, set the same one for the script. There is no restore from the page. To remove a document for good, delete its files (`<id>.jsonl`, `<id>.snapshot.json`, `<id>.meta.json`, and after a cut of the log also `<id>.base.json` and `<id>.archive.jsonl`) by hand.

Who may delete: anyone who can reach the relay. Today the relay listens only on this machine, so that is you. Signed links (planned, B6) will limit it to the owner's link.

## Milestones

| | What | How it is checked |
| --- | --- | --- |
| M1 | RGA core library | Unit tests for insert, delete, merge, out of order delivery. |
| M2 | Convergence fuzzer | 10,000 seeded runs: random edits on several replicas, random delivery order, every replica must end identical. |
| M3 | FugueMax ordering | Tests that show RGA interleaves two words typed backward at one spot and FugueMax does not. |
| M4 | Balanced tree store | Every fuzz seed compares the tree with the simple linear store item by item. Benchmarks before and after. |
| M5 | Relay and browser editor | The relay against real WebSocket connections, a sync fuzz test on a simulated network, the editor binding in Node. |
| M6 | Offline edits, snapshots, presence | The real relay, sync client and offline queue together: offline edits, lost acks, reloads and restarts, with every op in the log exactly once. |

The stretch goal, eg-walker, is not built. [docs/PROGRESS.md](docs/PROGRESS.md) has what was done and what was not for each milestone.

## Benchmark results

Measured on one machine (4 core Intel Xeon at 2.30 GHz, a virtual machine, Node 22.23), on the automerge-paper editing trace: 259,778 single character edits by one author, final length 104,852. Medians of 10 runs after 3 warmup runs unless noted. Full method, a second trace and the limits of these numbers are in [docs/BENCHMARKS.md](docs/BENCHMARKS.md).

| Metric | Linear store (before M4) | Tree store (after M4) | Ratio |
| --- | --- | --- | --- |
| Local apply | 77,961 ms (3 runs after 1 warmup) | 357 ms | 219x |
| Remote apply | 13,238 ms | 175 ms | 76x |
| Load (parse JSON op log, apply) | 13,830 ms | 479 ms | 29x |
| Heap after GC, whole document | 102.3 MB | 79.3 MB | 1.3x |
| Heap after GC, store alone | 47.8 MB | 5.6 MB | 8.5x |

Snapshots (M6), one run on the same trace and machine:

| | Op log | Snapshot |
| --- | --- | --- |
| JSON size | 53.2 MB | 1.92 MB |
| gzip size | 4.27 MB | 0.25 MB |
| Parse and load into an empty document | 545 ms | 255 ms |

What these numbers do not show: the traces have one author at a time, so the cost of the ordering rule under heavy concurrency is not measured, and it is one machine and one Node version.

## The main design choices, in one line each

Each has a longer "why", with the options that were turned down, in [docs/DESIGN.md](docs/DESIGN.md). The first one is in [docs/RESEARCH.md](docs/RESEARCH.md).

- **A CRDT, not operational transformation**: most deployed OT systems rely on one server to fix a total order. A CRDT merges without that, at the cost of an ID per character and tombstones, which is what makes offline editing simple.
- **FugueMax as the default ordering**: RGA mixes two words typed backward at the same spot. FugueMax is proven not to interleave in either direction. RGA stays in the code so the difference can be shown.
- **IDs, not indexes**: an op names its neighbours by ID. Indexes go stale with every concurrent edit, IDs do not. Carets use the same idea.
- **A B-tree of runs**: finding the item at an index is O(log n) instead of O(n), and a typed run of characters costs one object.
- **A relay, not peer to peer**: browsers cannot accept connections. The relay orders nothing, it only checks, logs and forwards.
- **Version vectors for catch up**: "everything I have from each agent" is one number per agent, and one handshake covers first load and reconnect.
- **At least once delivery with idempotent apply**: a repeat is ignored by the relay and by `Doc.apply`, so a lost ack costs a resend and nothing else.
- **The op log is the truth, a snapshot is a cache**: a snapshot can be deleted and rebuilt. Once the relay has cut a log, the truth is the base file and the log after it, and the older ops are kept in an archive file.

## What is not proven and not done

- The pages are tested in headless Chromium only, and only in CI (19 browser tests). Firefox and Safari are not tested, and no test judges how the pages look.
- The tree store and the FugueMax list form are tested against simpler versions (10,000 seeds per ordering, a real trace), not proven equal to them.
- There are no accounts. With a key set, a document opens only from a link, and whoever has the link has its role until it runs out. One link cannot be taken back. With no key set, the relay opens every document for everyone who can reach it, and so starts only on this machine's own address.
- Sharing from a Mac through Tailscale Funnel ([docs/DEPLOY-MAC.md](docs/DEPLOY-MAC.md)) was written and its start was tried on Linux with sockets. No step of it was run on a Mac, with Tailscale, in a browser or on a phone yet.
- The relay cuts old edits out of its op log into an archive file, and never deletes them. With today's snapshot rule that halves what it reads to open a document, no more. Tombstones are never collected.
- Undo and redo (Ctrl+Z, Ctrl+Shift+Z or Ctrl+Y, Cmd on a Mac) take back and put back your own edits only. The undo list lives in the tab and is gone after a reload. There is no undo button on the page.

## Documents

- [docs/RESEARCH.md](docs/RESEARCH.md): what was read and what was taken from it, with citations. Longer notes in `docs/research/`.
- [docs/PLAN.md](docs/PLAN.md): the milestones and their acceptance tests.
- [docs/CODE-MAP.md](docs/CODE-MAP.md): one page on which package owns what, and the path of one keystroke through the files.
- [docs/DESIGN.md](docs/DESIGN.md): the why of each design decision.
- [docs/BENCHMARKS.md](docs/BENCHMARKS.md): method and full results.
- [docs/PROGRESS.md](docs/PROGRESS.md): done, checked, not done, per milestone.
- [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md): the plan for putting Dipper online for free.
- [docs/DEPLOY-MAC.md](docs/DEPLOY-MAC.md): the steps for sharing Dipper from a Mac.

The editing traces in `packages/core/bench/traces/` come from josephg/editing-traces under CC BY 4.0. See `ATTRIBUTION.md` there.
