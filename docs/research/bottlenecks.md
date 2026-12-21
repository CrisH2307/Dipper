# R5: What CRDT libraries and OT still struggle with

Sources checked 2026-12-21. Written after Cris listed his requirements on that day and asked whether a CRDT written
from scratch can beat the open libraries, and whether a second language would help.

Words used for certainty:

- **Checked** means it was read that day in the named file or source.
- **Their number** means a number measured by someone else, on their machine. It places things on a scale and is
  not a fair race against Dipper's numbers.
- **Guess** means an estimate or reasoning with no measurement behind it.

Dipper's own numbers are from `docs/BENCHMARKS.md`. Code facts were read on `qa` at `0492666`:
`packages/server/src/relay.ts`, `packages/client/src/sync.ts`, `packages/core/src/types.ts` and
`packages/core/src/doc.ts`.


## 1. What CRDT libraries and OT systems still struggle with

First the two families in one paragraph each, with the fair case for both.

**OT** (Google Docs, built on the Jupiter algorithm) sends small edits by position and transforms each one against
the edits it did not know about. It is cheap when people are online: the cost depends on how many edits overlap in
time, which is small, and there is no extra data per character. That is why Google Docs, Microsoft Office and
Overleaf use it ([eg-walker paper][egwalker]). Its weak points: the transform rules are hard to get right (the
Fugue paper notes several published OT algorithms did not converge), it needs one server in the middle, and merging
two long separate histories costs time that grows with the square of their length. The eg-walker paper shows one
real document that took OT 61 minutes to merge.

**CRDTs** give every character an ID, so edits can be applied in any order with no transform and no server in the
middle. The price is data per character that must be loaded and held in memory. The strongest written case against
CRDTs is [Sun et al.][sun2018] (2018): the cost of a CRDT follows the size of the document including deleted text,
while the cost of OT follows the number of overlapping edits, which is far smaller, and a CRDT "bears the same space
and time costs regardless whether operations are sequential or concurrent". That paper also said CRDTs were rarely
found in working editors. Since then Yjs, Automerge and Loro matured, Zed built its code editor on a CRDT
([Zed][zed]), and Notion moved its text from "last write wins per block" to its own CRDT based on RGA and Peritext
([Notion][notion]). The criticism about cost is still fair, and eg-walker is the direct answer to it.

Now the list. "Dipper today" is checked in `docs/SYSTEM-DESIGN.md` or `docs/BENCHMARKS.md` unless marked.

| # | Bottleneck | What the leading work does | Dipper today |
| --- | --- | --- | --- |
| 1 | **Memory per character.** IDs must be held in memory while editing. The eg-walker paper: even the best CRDTs use more than 10 times the memory of OT. Its measurements (2024 versions): Yjs 19.5 to 30.3 MiB, Automerge 241 to 848 MiB, against 0.07 to 1 MiB for plain text | Runs: consecutive typed characters stored as one item (Yjs, Fugue's "waypoints", Loro). Automerge 3 now keeps its compressed column format in memory and reports more than 10 times less memory than Automerge 2. Eg-walker keeps no CRDT data in memory at all between merges | Text structure 5.6 MB for the test document, in the same range as Yjs's 3.3 MB (their number). But the whole document is 79.3 MB, because every op is kept as an object. **The gap is the op log in memory, not the CRDT** |
| 2 | **Tombstones.** Deleted characters must stay, because later edits may point at them. The Fugue paper: "We cannot remove a deleted element's node entirely" | Yjs discards the content of deleted items when its garbage collection is on, keeps no record of who deleted what or when, and stores deletes as compact ranges (4.5 KB for 77,000 deleted characters on the test document, [Yjs internals][yjs-internals]). Eg-walker drops everything at points every replica has seen | 42 percent of items in the test document are tombstones, stored inside runs. B7 measures the cost. `docs/SYSTEM-DESIGN.md`, 6.4 has the analysis |
| 3 | **Load time.** A CRDT must rebuild its structure to open a document. Eg-walker paper: the CRDTs it tested take as long to load as to merge everything (Yjs 55 to 88 ms, Automerge 0.5 to 24.6 s on its traces) | Eg-walker loads the cached text only (under 0.2 ms). Loro 1.0 loads lazily, in blocks: a document of 25.9 million ops parses in 17.9 ms ([Loro 1.0][loro-1], their number) | 255 ms from a snapshot for the test document (one run). Most of that is JSON. **Guess**: a binary snapshot would cut it several times |
| 4 | **File and wire size.** | Binary formats with runs and small integers. Their numbers for the same test document: Yjs 160 to 227 KB, Automerge 129 KB with full history, Fugue 168 KB. On the wire: Yjs 29 bytes per op, Fugue 46, Automerge 126 | Snapshot 1.92 MB (8 to 12 times Yjs). Log 53.2 MB (about 410 times Automerge's file with full history). Wire 205 bytes per op (4 to 7 times). **The largest measured gap.** B8 is the fix and is parked as "future" |
| 5 | **Merging long separate histories.** OT's weak point | CRDTs and eg-walker merge in near linear time. Eg-walker: 24 ms where OT took 61 minutes | Fine by design. Measured: 80,000 ops delivered in reverse order in 194 ms. Not measured: many people inserting at the same spot (`BENCHMARKS.md` says so) |
| 6 | **Interleaving.** Two people type at the same spot and the letters mix | Fugue and FugueMax are proven not to mix text beyond what is unavoidable. The paper's table shows RGA (the base of Automerge and of Notion's CRDT) can mix backward typing, Yjs can mix when one person's edits come from more than one replica ID, and Jupiter (the base of Google Docs) can mix forward typing. Loro uses Fugue | **Uses FugueMax. At the state of the art.** Note: Dipper makes a new replica ID on every page load, which is exactly the case where Yjs's rule can mix text. FugueMax does not have that problem |
| 7 | **Rich text.** Bold, links and comments on ranges | Peritext handles inline marks. Its authors list as not solved: block elements such as headings, lists and tables, nested structures, and moving or copying text. Loro built its own rich text CRDT because Peritext does not fit eg-walker style replay ([Loro rich text][loro-rich]) | Plain text only, out of scope. Inline marks could be added from scratch later (anchors to character IDs). Blocks and tables are open research |
| 8 | **Undo.** | Covered in `docs/SYSTEM-DESIGN.md`, 6.9. Extra: Zed keeps an undo count per op so two undos of the same op agree ([Zed][zed]). Excalidraw calls multi user undo unsolved and clears the undo list when a peer joins ([Excalidraw][excalidraw]) | Designed (6.8, B11, B12), not built. The design matches the published rules |
| 9 | **Moving text or items.** Cut and paste is delete plus insert, so two people moving the same thing duplicate it | For single list items there is an algorithm (a last writer wins position per item). For a range of text the paper says "there is no known algorithm" ([Kleppmann 2020][move-list]). Loro ships a movable list and a movable tree for single items. Tree moves need care to avoid cycles ([Kleppmann 2021][move-tree]) | No move. Concurrent cut and paste of the same text would duplicate it. How Google Docs behaves here was not checked |
| 10 | **History size.** Keeping every edit forever | Automerge keeps all history, compressed. Yjs drops it by default. Loro has "shallow snapshots", like a shallow git clone, that cut old history and store it cold. Eg-walker's history costs between 20 percent and 3 times the final text size | The archive plan (6.2) keeps everything as JSON at 205 bytes per op. Correct but large. Compression belongs with B8 |
| 11 | **Many people at once.** | The papers do not measure this. The eg-walker authors say their tests "do not run over a network". Real products keep a server in charge of each document: Figma's server is the authority, and tldraw runs one room per document on Cloudflare Durable Objects. Google caps a file at 100 editors | One relay room per document, same pattern. The relay benchmark has one sender and the browser timing used two tabs, so nothing is measured for many people. `docs/SYSTEM-DESIGN.md`, 6.12 has the arithmetic and the three fixes |
| 12 | **Presence** (carets, who is here). | Yjs keeps it out of the document, in a small separate structure: a counter and a JSON blob per person, resent regularly, and a person counts as gone after 30 s of silence ([Yjs awareness][yjs-awareness]) | Same idea: presence is passed on and never logged (checked in `relay.ts`), with a heartbeat. Needs a rate limit for 100 people |
| 13 | **Speed inside a browser when the core is WebAssembly.** | See section 3. Bundle sizes ([Loro benchmarks][loro-perf]): Yjs 84 KB, Automerge 1.7 MB, Loro 2.9 MB before compression | No WebAssembly. Small bundle. Matters for the phone target of 3 s on 4G (NFR16) |

**How eg-walker changes the picture.** It keeps the edits in the form they were typed (position plus which edits
came before), keeps only the plain text in memory, and builds a CRDT in memory only to merge edits that happened at
the same time, then throws it away. For edits that came one after another it does no CRDT work at all. The authors
state the limits: during a big merge it uses about as much memory as a normal CRDT, and when many branches run side
by side the speed depends a lot on the order in which it walks the history (up to 8 times slower with a bad order).
A small reference version exists for JavaScript and TypeScript, and its authors write that they believe its ordering is the same as FugueMax
([eg-walker reference][egw-ref], checked in the README). Dipper's ops already store `pos` and `parents` next to the
CRDT fields (`types.ts`, checked). So this path is open to Dipper without a new op format.

## 2. From scratch against a library, and what a hybrid looks like

| Area | Can a from scratch Dipper match or beat a library? | Evidence |
| --- | --- | --- |
| Merge correctness for plain text | **Already matches the best** (Loro, Collabs, Diamond Types) and beats Yjs and Automerge on interleaving | Fugue paper, table 1. Dipper's fuzzer and tree oracle |
| Speed of applying edits | Matches. No visible gain is left for anyone | Dipper 0.36 s for the test trace. Their numbers: Yjs 0.97 s, Diamond Types native 0.056 s. Different machines, so only the order of magnitude counts |
| Memory of the text structure | Matches Yjs's range already | 5.6 MB against 3.3 MB (their number) |
| Memory of a long lived tab | **Behind now, could beat Yjs and Automerge** with compact ops, and with the eg-walker idea match Loro and Diamond Types | Section 1, rows 1 and 3 |
| File and wire size | **Behind by 4 to 400 times. Can catch up, will not beat** | Section 1, row 4. The Fugue authors reached Yjs's sizes in 1,132 lines of TypeScript plus Protocol Buffers, so catching up is realistic |
| Rich text, tree moves, many data types | No, not in reasonable time | Section 1, rows 7 and 9. These are years of work in each library |
| Editor plug-ins, hosted relays, tooling | No | Not a goal of the project |
| Trust from years in production | No | A fuzzer helps a lot. It is not the same thing |
| Fit to this project: small bundle, one data type, code one person can read fully and explain | **Yes, better than any library** | Yjs is 84 KB, the WebAssembly libraries are 1.7 to 2.9 MB. The simple Fugue in the paper is 298 lines |

**The honest summary.** For a plain text editor with up to 100 people, the CRDT is not the bottleneck in any of
them. The Fugue authors say the same about their own TypeScript code: throughput and network use "are far from
being bottlenecks". The limits that remain are the format (Dipper's own gap) and the system around the CRDT: fan
out, presence, disk, the size of the join message. A library would fix the format for free and none of the system
limits.

So "better from scratch" is true in two places (merge rule, fit), possible in one (memory, with real work), and not
realistic in the rest. Since the point of the project is to understand and own the algorithm, and the core already
works, replacing it with a library would throw away the strongest part and gain mostly a smaller log.

**Path chosen (Cris, 2026-12-21):**

1. **Keep the from scratch core for text.**
2. **Measure against the libraries on the same machine.** A yardstick benchmark that runs the same traces through
   Dipper, Yjs and Loro and prints time, memory, file size and bytes per op. Libraries appear only in the benchmark
   package, never in shipped code. Without this, every comparison in this document leans on other people's
   machines.
3. **Close the format gap: compact ops (B8).** Send and store a typed run as one op, the way the snapshot already
   stores runs. Target to set after the yardstick, for example within 3 times of Yjs on bytes per op.
4. **Stop keeping one object per op in a long lived tab.** Keep ops as runs or drop acked ops that are covered by a
   local snapshot. This is the memory fix. It follows from B8.
5. **Stretch, only if Cris asks: eg-walker style steady state.** Worth it for very large
   documents and as a strong thesis side story. Not needed for the MVP or for 100 people.

**What a hybrid would look like later:**

- **Text stays Dipper's own CRDT.** New data that is simple (the document record, whiteboard shapes, comments) uses
  a "last writer wins" map, which is small enough to write from scratch too (**guess**: about a hundred lines plus
  tests).
- **A library enters only for a data type that is truly hard:** rich text with blocks, or a tree with moves. Loro
  is the closest match because it also uses Fugue, so the text would behave the same. The cost is its 2.9 MB
  bundle and a second format on disk.
- **The seam.** The core already hides the store and the ordering behind interfaces. If the `Doc` class keeps a
  narrow public surface (apply, local insert and delete, snapshot, version), a library could sit behind the same
  surface for an experiment without touching the relay or the editor binding.

## 3. A second language: where it would pay off, and what it costs

**The measurements that decide this today** (all checked in Dipper's own docs):

| Part | Dipper measures | What is needed | Headroom |
| --- | --- | --- | --- |
| Apply one op in the core | about 1.4 microseconds | one frame, 16 ms | about 10,000 times |
| Relay, check and log ops | about 250,000 ops a second on one core, not profiled | 500 a second for 100 fast typists | about 500 times |
| Open the test document | 255 ms | under 1 s (NFR6) | about 4 times |
| Memory, whole document | 79.3 MB | set after B28 (NFR25) | Too high, but from data layout: Yjs holds the same document in 3.3 MB in plain JavaScript (their number) |

Nothing here is short of CPU. A faster language speeds up the parts that are already thousands of times faster
than needed.

**Rust core compiled to WebAssembly.**

- What their numbers say. Diamond Types (Rust) is about 5 times faster than Yjs through WebAssembly and about 17
  times natively ([5000x faster CRDTs][brrr]). But the author is not sure how much comes from the language and how
  much from the data layout, and notes that Automerge's Rust version was not faster than its JavaScript version.
  Two separate benchmarks show the port of Yjs to Rust and WebAssembly running about 6 times slower than Yjs
  itself when edits arrive one at a time: 7,000 against 39,000 ops a second ([Fugue paper][fugue], table 3), and
  17.6 s against 2.6 s ([Loro benchmarks][loro-perf]). The eg-walker authors left the Rust port of Yjs out of
  their paper because "it performed worse than Yjs". And the Fugue authors' TypeScript code beat both Yjs and the
  WebAssembly libraries on that test, at 94,000 ops a second.
- What it costs. A second toolchain and a second test setup. The fuzzer, the oracle and the simulator live in the
  TypeScript core today and would have to be ported or run across the boundary. A bundle 10 to 35 times larger on
  phones. Harder debugging. Every feature that crosses the boundary is built in two languages.
- When it would pay off. (1) A native phone or desktop app that should share one core with the web, (2) documents
  in the tens of millions of edits, where control over memory layout starts to matter, (3) a server that merges
  many documents itself.
- Trigger to revisit: after B8 and the yardstick, if a document at the large document target (NFR24) still misses
  the memory or load target and a profile shows the time is in the core and not in JSON or the DOM.

**Go relay.**

- What it is good at: very many open sockets and cheap concurrency. That is a real strength.
- Why it does not fit now. (1) The relay is not short of CPU (table above). The known risks are fan out and disk
  sync, and batching fixes both in any language. (2) The relay builds snapshots with the same core code the browser
  uses, and the design leans on that ("built by the same core code", `docs/SYSTEM-DESIGN.md`, section 4). A Go relay needs either a second
  implementation of the merge in Go, which must agree with the TypeScript one in every case and is the worst
  maintenance risk named in this note, or a redesign where browsers build snapshots and the relay only stores
  them. (3) Hosting step 2 is Cloudflare Workers with Durable Objects. Cloudflare lists JavaScript, TypeScript,
  Python and Rust as first class, and Go only through WebAssembly ([Cloudflare][cf-lang], checked).
- Trigger to revisit: the 100 person load test fails after batching, and a profile shows the time is in Node's
  socket handling.

**Ruby.** No part of Dipper would get faster or simpler. It shares no code with the browser. No reason to add it
was found, and it was not researched further.

**On "better code quality".** Quality here comes from rules, tests and small modules more than from the language.
TypeScript in strict mode, the one way dependency rule, the fuzzer and tests written first cover most of what Rust's
compiler would add for this code, because the core is single threaded and has no shared memory. Rust's real extra
is control over memory layout, which is the "massive documents" case above.

**If a second language is wanted for learning,** there is a safe way: a separate experiment package that reads the
same recorded traces and must produce the same final text as the TypeScript core. It never ships and never blocks a
PR. That gives comparison numbers and the experience without two sources of truth. Not planned.

## 4. What the future ideas need from the data model

**Whiteboard with boxes.** Real products do not use a text CRDT for shapes:

- Figma: the document is a tree of objects, each object is a map of properties, and the last writer wins per
  property with the server as the authority. Order among siblings uses fractional positions. The parent link is a
  property, and the server rejects a move that would make a cycle. Text inside a shape is one whole value: two
  people editing the same text box at once means one of them loses ([Figma][figma]).
- Excalidraw: the last writer wins for the whole shape, using a version number and a random tie breaker, with a
  "deleted" flag instead of removal ([Excalidraw][excalidraw]).
- tldraw: one authoritative room per document, hosted on Cloudflare Durable Objects, storing typed records
  ([tldraw][tldraw]). That is the same hosting shape as Dipper's step 2.

So a whiteboard needs: (1) a map of shapes with last writer wins per property, (2) an order for what is in front,
(3) for text inside a box, Dipper's text CRDT, one small text per box. Point 3 is where Dipper would be better than
Figma, which cannot merge text in a box.

**Coding sessions.** Code is plain text, so the text CRDT is already the right tool. Zed does
exactly this: insert IDs, tombstones, anchors and a per op undo count ([Zed][zed]). What is new: several files in
one session, a language mode in the editor (client only), and running the code, which is a sandbox service with its
own security design and has nothing to do with the CRDT.

**Comments.** A comment points at a range of text. The stable way is to anchor both ends to character IDs, the
same anchors carets use today (FR5). Zed notes that tombstones are what keep such anchors valid after the text
around them is deleted. So collecting tombstones (`docs/SYSTEM-DESIGN.md`, 6.4, option C) would break comment anchors. One more
reason that option stays a note.

**Permissions.** A CRDT cannot enforce who may write. The relay must check every op, as `docs/SYSTEM-DESIGN.md`, 6.5 already
says. Nothing to change.

**The one structural point: a document as a container.** Today a document is exactly one text. The op, the
snapshot (`{algorithm, version, heads, maxLamport, runs}`), the relay's per op flags and the presence state all
assume that. Whiteboards (many shapes plus many small texts), coding sessions (many files) and comments (a map next
to the text) all need the same thing: **one document holds several objects, and each op says which object it is
for.** The parts that are already general: IDs `(agent, seq)`, the counter used for ordering, version vectors, the
causal check, the log store interface, undo by ID.

Decision: build none of it now. One design note reserves the shape (`docs/SYSTEM-DESIGN.md`, 6.15): an optional object ID and kind
on ops and inside snapshots, with "the one text" as the default when it is absent. The log and snapshot formats
already carry a version field, so this can also be added later with a format bump. It is cheaper to decide before
B5 (which starts archiving logs) and B8 (which changes the op format anyway), because after those every stored log
has to be migrated.

## 5. What was not checked

- Any comparison of Dipper against a library on one machine. All library numbers are theirs. B28 measures it.
- How many socket writes per second one Node process handles. B27 measures it.
- Library versions move fast. The eg-walker paper measured Automerge 0.5.9 and Yjs 13.6.10 in 2024. Automerge 3
  later reported more than 10 times less memory. Loro's benchmark page calls its own Loro numbers "historical".
- How Google Docs behaves when two people cut and paste the same text.
- Go and Ruby got no benchmark research. The Go judgment rests on Dipper's own design and the Cloudflare language
  page.
- The estimates marked **guess**.

## 6. Sources

Papers:

- [Gentle and Kleppmann, "Collaborative Text Editing with Eg-walker: Better, Faster, Smaller", EuroSys 2025][egwalker]
- [Weidner and Kleppmann, "The Art of the Fugue: Minimizing Interleaving in Collaborative Text Editing"][fugue]
- [Sun, Sun, Agustina and Cai, "Real Differences between OT and CRDT for Co-Editors", 2018][sun2018]
- [Shapiro, Preguiça, Baquero and Zawirski, "Conflict-free Replicated Data Types", 2011][shapiro]
- [Kleppmann, "Moving Elements in List CRDTs", PaPoC 2020][move-list]
- [Kleppmann et al., "A highly-available move operation for replicated trees", 2021][move-tree]
- [Litt et al., "Peritext: A CRDT for Rich-Text Collaboration"][peritext]

Libraries and products:

- [Yjs internals][yjs-internals] and [Yjs awareness][yjs-awareness]
- [Automerge 3.0][am3]
- [Loro 1.0][loro-1], [Loro benchmarks][loro-perf], [Loro on eg-walker][loro-egw], [Loro rich text][loro-rich]
- [Eg-walker reference implementation][egw-ref]
- [Gentle, "5000x faster CRDTs"][brrr]
- [Google help: up to 100 people on a file][gdocs-limit] and [Google Docs blog on OT, 2010][gdocs-ot]
- [Figma, "How Figma's multiplayer technology works"][figma]
- [Excalidraw, "Building Excalidraw's P2P collaboration feature"][excalidraw]
- [tldraw sync][tldraw]
- [Zed, "How CRDTs make multiplayer text editing part of Zed's DNA"][zed]
- [Notion, "How Notion handles concurrent editing with CRDTs"][notion]
- [Cloudflare Workers languages][cf-lang] and [Durable Objects pricing][cf-do-pricing]

[egwalker]: https://arxiv.org/abs/2409.14252
[fugue]: https://arxiv.org/abs/2305.00583
[sun2018]: https://arxiv.org/abs/1810.02137
[shapiro]: https://www.cs.tufts.edu/~nr/cs257/archive/marc-shapiro/CRDTs_SSS-2011.pdf
[move-list]: https://www.cl.cam.ac.uk/research/dtg/www/files/publications/public/mk428/list-move-papoc20.pdf
[move-tree]: https://martin.kleppmann.com/2021/10/07/crdt-tree-move-operation.html
[peritext]: https://inkandswitch.com/peritext/
[yjs-internals]: https://github.com/yjs/yjs/blob/main/INTERNALS.md
[yjs-awareness]: https://docs.yjs.dev/api/about-awareness
[am3]: https://automerge.org/blog/automerge-3/
[loro-1]: https://loro.dev/blog/v1.0
[loro-perf]: https://loro.dev/docs/performance
[loro-egw]: https://loro.dev/docs/advanced/event_graph_walker
[loro-rich]: https://loro.dev/blog/loro-richtext
[egw-ref]: https://github.com/josephg/eg-walker-reference
[brrr]: https://josephg.com/blog/crdts-go-brrr
[gdocs-limit]: https://support.google.com/a/users/answer/9305685?hl=en
[gdocs-ot]: https://drive.googleblog.com/2010/09/whats-different-about-new-google-docs_22.html
[figma]: https://www.figma.com/blog/how-figmas-multiplayer-technology-works/
[excalidraw]: https://plus.excalidraw.com/blog/building-excalidraw-p2p-collaboration-feature
[tldraw]: https://tldraw.dev/docs/sync
[zed]: https://zed.dev/blog/crdts
[notion]: https://www.notion.com/blog/how-notion-handles-concurrent-editing-with-crdts
[cf-lang]: https://developers.cloudflare.com/workers/languages/
[cf-do-pricing]: https://developers.cloudflare.com/durable-objects/platform/pricing/
