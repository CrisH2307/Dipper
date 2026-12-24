# Benchmarks

Real editing traces replayed through `Doc`, once on the linear store (before M4) and once on the tree store (after M4). Everything on this page was measured here: on the machine below, or on the machine a section names. The trace files and their licences are described in `packages/core/bench/traces/ATTRIBUTION.md`.

## How it was run

```
npm run bench
```

which is `node --expose-gc packages/core/bench/replay.ts`. The run below took 760 s (12 min 40 s wall time).

- Date: 2026-12-11
- CPU: `Intel(R) Xeon(R) Processor @ 2.30GHz`, 4 cores (`/proc/cpuinfo`). A virtual machine, so other tenants can add noise.
- RAM: 16,473,328 kB (`MemTotal` in `/proc/meminfo`)
- OS: `Linux 6.18.44-fc-v1523 x86_64` (`uname -srm`)
- Node: v22.23.5 (V8 12.4.254.21-node.57)
- Ordering: FugueMax, the default. Tree store with its defaults: node width 32, run cap 64.

Useful options: `--trace sveltecomponent` for another trace, `--stores tree` for one store, `--warmup` and `--runs` to change the plan, `--txns N` to replay only the first N transactions of a sequential trace (the output then says PREFIX ONLY in the heading).

## What each number means

Each number is taken 3 times as warmup and then 10 times, all in one process, and the table gives the median, the fastest and the slowest of the 10. There is one exception, marked in the table: a timing whose first run takes more than 30 s gets 1 warmup and 3 measured runs. That rule exists because the linear store needs more than a minute per local replay of automerge-paper, so the full plan for that one number would be about 17 minutes on top of everything else. No number on this page comes from a prefix of a trace.

- **Local apply.** A new document replays every edit of the trace through `Doc.insert` and `Doc.delete`, the way an editor would call them. This covers finding the position, creating one op per character, placing the item and appending to the op log. Afterwards the text must equal the `endContent` recorded in the trace, or the benchmark stops.
- **Remote apply.** A second document receives all ops of the first through `Doc.applyAll`, in the order they were made. This is a peer catching up from nothing. It covers the shape check of each op, the causal readiness check, placing the item and appending to the log.
- **Load.** The time from a saved document to a usable one. When this was measured Dipper had no snapshot format, so the saved form is the op log as one JSON string. Snapshots came in M6 and are measured in the section "Snapshots" below. Load is `JSON.parse` of that string plus `applyAll` into a new document. The string is already in memory: no disk read is timed.
- **heapUsed after GC, whole document.** `process.memoryUsage().heapUsed` after three forced collections with a loaded document alive, minus the same reading taken just before loading. It includes the op log, the store and the version bookkeeping.
- **heapUsed after GC, store alone.** The same difference for a bare store with no document around it. The store is fed the exact `insertAt` and `markDeleted` calls that the document made, recorded once and parsed fresh from JSON for every run, so nothing else keeps the items alive.

## automerge-paper

259,778 transactions, each inserting or deleting one character, by one author. 182,315 inserts and 77,463 deletes, final length 104,852. All ASCII.

### Linear store (before)

| Metric | Median | Min | Max | Runs (warmup + measured) |
| --- | --- | --- | --- | --- |
| Local apply | 77,961 ms | 74,115 ms | 86,986 ms | 1 + 3 |
| Remote apply | 13,238 ms | 12,293 ms | 14,956 ms | 3 + 10 |
| Load (parse JSON op log, apply) | 13,830 ms | 13,588 ms | 14,688 ms | 3 + 10 |
| heapUsed after GC, whole document | 102.3 MB | 102.3 MB | 102.3 MB | 3 + 10 |
| heapUsed after GC, store alone | 47.8 MB | 47.8 MB | 47.8 MB | 3 + 10 |

Store contents: 182,315 items (104,852 visible), one object each.

### Tree store (after)

| Metric | Median | Min | Max | Runs (warmup + measured) |
| --- | --- | --- | --- | --- |
| Local apply | 357 ms | 294 ms | 391 ms | 3 + 10 |
| Remote apply | 175 ms | 164 ms | 196 ms | 3 + 10 |
| Load (parse JSON op log, apply) | 479 ms | 466 ms | 508 ms | 3 + 10 |
| heapUsed after GC, whole document | 79.3 MB | 79.3 MB | 79.4 MB | 3 + 10 |
| heapUsed after GC, store alone | 5.6 MB | 5.6 MB | 5.6 MB | 3 + 10 |

Store contents: 182,315 items (104,852 visible) in 13,684 runs, 687 leaves, height 3.

### Linear median divided by tree median

| Metric | Ratio |
| --- | --- |
| Local apply | 219x |
| Remote apply | 76x |
| Load | 29x |
| heapUsed, whole document | 1.3x |
| heapUsed, store alone | 8.5x |

The linear local apply number is the noisiest on the page. Its first run in this benchmark took 64.6 s and a separate single run earlier the same day took 100.8 s, so read it as "65 to 100 s" and the ratio as "roughly 200x".

## friendsforever

A concurrent trace: 26,078 transactions by 2 agents typing into one document at the same time, 23,720 inserts and 2,358 deletes, final length 21,362.

How it is replayed. Each agent gets its own document. Before an agent's transaction is replayed as a local edit, its document receives exactly those transactions of the other agent that the trace lists in the transaction's history (its `parents`, followed back). This needs no forking of documents as long as each agent's own transactions are in order and its view of the other agent only grows. The script checks both conditions on every transaction and stops if one fails. They hold for all 26,078. At the end both documents are merged and both must equal the recorded `endContent`.

"Local apply with merging" is therefore the work of two replicas: every op is applied twice, once where it was typed and once on the other side. Remote apply and load use the op log of the first replica, as above.

This trace is a benchmark only, not a correctness check: according to the README of the trace collection its concurrent traces contain no concurrent inserts at the same position, so the tie-breaking rules of the ordering are never exercised.

### Linear store (before)

| Metric | Median | Min | Max | Runs (warmup + measured) |
| --- | --- | --- | --- | --- |
| Local apply with merging (2 replicas, every op applied on each) | 991 ms | 853 ms | 1,136 ms | 3 + 10 |
| Remote apply | 136 ms | 130 ms | 324 ms | 3 + 10 |
| Load (parse JSON op log, apply) | 306 ms | 301 ms | 331 ms | 3 + 10 |
| heapUsed after GC, whole document | 11.3 MB | 11.3 MB | 11.3 MB | 3 + 10 |
| heapUsed after GC, store alone | 6.2 MB | 6.2 MB | 6.2 MB | 3 + 10 |

Store contents: 23,720 items (21,362 visible), one object each.

### Tree store (after)

| Metric | Median | Min | Max | Runs (warmup + measured) |
| --- | --- | --- | --- | --- |
| Local apply with merging (2 replicas, every op applied on each) | 73.2 ms | 70.7 ms | 98.8 ms | 3 + 10 |
| Remote apply | 16.1 ms | 15.9 ms | 17.8 ms | 3 + 10 |
| Load (parse JSON op log, apply) | 68.1 ms | 63.3 ms | 91.9 ms | 3 + 10 |
| heapUsed after GC, whole document | 8.3 MB | 8.3 MB | 8.4 MB | 3 + 10 |
| heapUsed after GC, store alone | 0.8 MB | 0.8 MB | 0.9 MB | 3 + 10 |

Store contents: 23,720 items (21,362 visible) in 2,673 runs, 141 leaves, height 3.

### Linear median divided by tree median

| Metric | Ratio |
| --- | --- |
| Local apply with merging | 14x |
| Remote apply | 8.4x |
| Load | 4.5x |
| heapUsed, whole document | 1.4x |
| heapUsed, store alone | 7.3x |

## Snapshots

Added in M6. One run, not a median, on the same machine as above, with FugueMax on the automerge-paper trace. The script replays the trace into a document, writes the op log as JSON Lines and the snapshot as JSON, and loads each into an empty document.

| | Op log | Snapshot |
| --- | --- | --- |
| JSON size | 53,180,817 bytes | 1,922,978 bytes (27.7x smaller) |
| gzip size | 4,270,123 bytes | 249,846 bytes |
| Parse and load into an empty document | 545 ms | 255 ms |

Building the snapshot from the loaded document took 33 ms. It holds 182,315 items in 10,824 runs. Both loaded documents had the same text as the original. The op log here is one JSON object per op, which is what the relay stores and sends. The load time for the op log differs from the 479 ms median in the table above because this is a single run that also splits the log into lines.

## Reading the numbers

**The speedup grows with the document.** The linear store pays O(n) per character, the tree O(log n). So the gap is 14x on a document of 24 thousand items and 219x on one of 182 thousand, and it would keep growing.

**The store got 8.5x smaller, the document only 1.3x.** A loaded automerge-paper document takes 79.3 MB on the tree store. The store is at most 5.6 MB of that. The rest, about 74 MB or roughly 300 bytes per op, is the op log: one object per typed or deleted character, each with its own ID, parent list and origins. The log is the same on both stores, and it dominates. Storing the log as runs is future work and was deliberately not done in M4.

**Store alone and whole document do not subtract cleanly.** The two stores differ by 42 MB alone but the two documents differ by only 23 MB. Inside a document the items of the linear store share their ID objects with the op log, so part of what "store alone" counts is not paid twice in a document.

**Part of the tree's 5.6 MB is string bookkeeping.** Run contents are built by appending characters and cutting strings, and the JavaScript engine keeps such strings as small linked nodes. Rebuilding every content as one fresh string after the replay brought the store from 5.6 MB to 3.5 MB in a trial. Doing that inside the store made remote apply 10 to 25 percent slower, so it is not done (see `docs/DESIGN.md`).

**Tree settings hardly matter for speed.** A sweep on automerge-paper (one-off script, 5 runs each, taken before the fix described next) gave local apply between 319 and 356 ms and remote apply between 206 and 226 ms for node widths 16, 32 and 64 and run caps 16, 32, 64, 128 and 256, which is within run to run noise. Store heap moved more: 7.7 MB at run cap 16, 5.6 MB at 64, 4.6 MB at 256. The defaults stay at width 32 and run cap 64.

**One fix in `Doc`, measured.** Profiling the tree version showed `Doc` building an ID string per op to key its frontier map. Keying the map by agent instead changed the medians on automerge-paper (one-off script, 3 warmup and 10 runs, old and new code alternated twice) from 319 and 333 ms to 287 and 311 ms for local apply, and from 204 and 205 ms to 162 and 165 ms for remote apply. The tables above include this fix. After it, the profile of a replay is spread thin: about a fifth is garbage collection of the per-character ops, and no single function in `Doc`, the ordering or the store takes more than about a fifth.

## Ops that arrive out of order

Added with the indexed causal buffer (2026-12-11). Run with `npm run bench:order`. Two agents type in turns of 50 characters, so ops have parents from both agents. A fresh document then receives all ops through `Doc.applyAll` in the order they were made, in reverse, and shuffled with a fixed seed. Reverse is the worst case: every op but the last one is buffered. Median of 5 runs, in ms, on a different virtual machine than the tables above: `Intel(R) Xeon(R) Processor @ 2.10GHz`, 4 cores, Node v22.23.5.

Before, the buffer was scanned from the start after every applied op:

| Ops | In order | Reversed | Shuffled |
| --- | --- | --- | --- |
| 5,000 | 3 | 176 | 196 |
| 20,000 | 12 | 2,961 | 4,651 |
| 80,000 | not run | 43,875 (one run) | not run |

After, each buffered op is filed under the op it waits for:

| Ops | In order | Reversed | Shuffled |
| --- | --- | --- | --- |
| 5,000 | 3 | 9 | 9 |
| 20,000 | 12 | 32 | 42 |
| 80,000 | 59 | 194 | 277 |

The old code grows with the square of the count: four times the ops took about 16 times as long. The new code grows in step with the count. At 80,000 the full run of the old code was stopped after 15 minutes, so that row has a single reversed run, taken separately.

The in-order path did not get slower. Remote apply of automerge-paper (tree store, 1 warmup and 5 runs, same session): 288 ms before, 297 ms and 274 ms in two runs after. That is inside the spread of the runs (272 to 307 ms before). This machine runs the whole benchmark slower than the one in the tables above (remote apply 175 ms there), so only numbers from the same session are compared.

What this does not show: real networks rarely deliver a whole document backwards. The relay sends ops in causal order, so a client of this relay buffers only in special cases, such as offline edits restored before the handshake. The numbers bound the worst case. They do not describe a typical session.

## The editor binding on large documents

Added with the no-pair fast path (2026-12-11). Run with `npm run bench:editor`. A CodeMirror state with no view is bound to a `Doc`, as in the binding tests. The text is lines of 80 characters. Then 2,000 single characters arrive from another replica at the end of the text, one transaction each, and 2,000 are typed at the end. "One emoji" puts one character outside the basic plane at the start of the text. Median of 3 runs, in ms, same machine and session as the section above.

Before, every position was found by a scan from the start of the text:

| Characters | Text | 2,000 remote inserts | 2,000 typed |
| --- | --- | --- | --- |
| 20,000 | no emoji | 208 | 218 |
| 20,000 | one emoji | 209 | 252 |
| 100,000 | no emoji | 833 | 934 |
| 100,000 | one emoji | 852 | 1,065 |
| 400,000 | no emoji | 2,993 | 3,502 |
| 400,000 | one emoji | 3,272 | 3,964 |

After, no text is read when the editor's length in UTF-16 units equals the document's length in code points:

| Characters | Text | 2,000 remote inserts | 2,000 typed |
| --- | --- | --- | --- |
| 20,000 | no emoji | 13 | 18 |
| 20,000 | one emoji | 278 | 287 |
| 100,000 | no emoji | 11 | 16 |
| 100,000 | one emoji | 1,096 | 983 |
| 400,000 | no emoji | 13 | 17 |
| 400,000 | one emoji | 4,224 | 3,825 |

Without an emoji the cost no longer grows with the document: about 7 microseconds per remote op at every size. With an emoji nothing changed: the scan is still there. The "one emoji" rows after look slower than before for remote inserts. That comes from the order of the runs, not from the code: timed alone at 400,000 characters, the emoji case took 3,018 and 3,042 ms after and 3,585 ms before.

What this does not show: no view, so no DOM, no layout and no painting. In a browser those may cost more than the binding does. Edits are at the end of the text only. A text of one very long line was tried first and gave other numbers, because CodeMirror stores a line as one string, so the text here has lines.

### A large paste as the other tab receives it

Added with one transaction per call (2026-12-13). The same command prints a second table. A paste of 130,000 characters (1,625 lines of 80) comes from another replica into an empty bound editor state, 500 ops per `applyAll`, which is how the sync client receives it. The table counts the transactions the editor is given. Median of 3 runs.

| Text | Transactions before | ms before | Transactions after | ms after |
| --- | --- | --- | --- | --- |
| no emoji | 130,000 | 415 | 260 | 488 |
| one emoji | 130,000 | 22,589 | 260 | 22,418 |

The time did not change, and was not expected to: with no view an op costs about 3 microseconds in all, and the work per op (find the offset, change the text, map the selection) is still done once per op. Two runs of the no emoji row before gave 415 and 516 ms, and two after gave 433 and 488 ms, so the difference is noise. What changed is the count: in a browser every transaction is a redraw. The first table of this section, where each op arrives alone, gave the same numbers after the change as before it (8, 8 and 12 ms for 2,000 remote inserts at the three sizes).

The browser side is in the large paste test of `npm run e2e`, which prints when the relay has passed the whole text on and when the other tab has drawn its end. From CI, Chromium, a shared runner, one sample per run:

| Run | At the relay and back, ms | End drawn in the other tab, ms | Difference, ms |
| --- | --- | --- | --- |
| Before, `0bbef58` | 6,011 | 12,922 | 6,911 |
| Before, `387b756` | 5,567 | 9,320 | 3,753 |
| Before, `06104ec` (`qa`) | 5,445 | 9,149 | 3,704 |
| After, `e29aaa3` | 5,049 | 5,105 | 56 |

The other tab now ends within a tenth of a second of the relay, where it trailed it by 3.7 to 6.9 s. The time through the relay is the sender's and the relay's work and was not changed.

The "one emoji" row shows the limit that is still there: with one character outside the basic plane in the text, every offset is found by a scan, 130,000 scans for this paste.

### Text with emoji, after the pair list

Added with the sorted list of pair positions (2026-12-13), which removes that limit. Same command, `npm run bench:editor`, same machine, before at `dc7426a` and after at `7ae545e`. Median of 3 runs, in ms.

2,000 ops at the end of the text, one emoji at its start:

| Characters | Remote before | Remote after | Typed before | Typed after |
| --- | --- | --- | --- | --- |
| 20,000 | 155 | 9 | 171 | 16 |
| 100,000 | 666 | 9 | 710 | 18 |
| 400,000 | 2,849 | 9 | 2,882 | 19 |

The paste of 130,000 characters, 500 ops at a time, with one emoji in the text: 21,985 ms before, 422 ms after. The same paste with no emoji took 445 ms before and 429 ms after.

The hard case for the list is many pairs with edits between them, because every pair after an edit has its position shifted. The third table of the command measures it: 100,000 characters with an emoji on every line (1,250 emoji), 2,000 ops in the middle of the text.

| | Remote, ms | Typed, ms |
| --- | --- | --- |
| Before | 390 | 428 |
| After | 10 | 20 |

A text with emoji now costs what a text without them costs. The rows with no emoji did not change beyond noise: at 100,000 characters, three runs after gave 9, 10 and 13 ms for the remote inserts and one run before gave 14 ms.

What this does not show: a text with far more pairs than 1,250. The shift grows with the number of pairs after the edit, so a text of several hundred thousand emoji, edited at its start, was not measured. No browser was involved.

## The relay under one long run of ops

Added with the growing snapshot interval (2026-12-11). Run with `npm run bench:relay`. The relay is driven the way the socket layer drives it, frames in and frames out, with the real file store in a temporary folder (every batch is appended and synced to disk). One client sends one paste as ops in frames of 500, the batch size of the sync client. A second client receives them. Then a third joins with nothing. "No snapshots" is the same run with the interval set out of reach. Median of 3 runs, in ms, `Intel(R) Xeon(R) Processor @ 2.10GHz`, 4 cores, Node v22.23.5.

Before, a snapshot every 1,000 logged ops:

| Ops | Run | Ops per s | No snapshots | Join afterwards | Welcome | Loose ops in it |
| --- | --- | --- | --- | --- | --- | --- |
| 20,000 | 182 | 110,070 | 72 | below 1 | 20 KB | 0 |
| 80,000 | 1,677 | 47,709 | 296 | below 1 | 79 KB | 0 |
| 320,000 | 28,385 | 11,274 | 1,216 | 1 | 317 KB | 0 |

After, the interval grows with the document and a join with nothing brings the snapshot up to date:

| Ops | Run | Ops per s | No snapshots | Join afterwards | Welcome | Loose ops in it |
| --- | --- | --- | --- | --- | --- | --- |
| 20,000 | 111 | 180,020 | 80 | 10 | 20 KB | 0 |
| 80,000 | 389 | 205,475 | 322 | 50 | 79 KB | 0 |
| 320,000 | 1,975 | 162,009 | 1,278 | 308 | 317 KB | 0 |

Before, four times the ops took 17 times as long (80,000 to 320,000). After, they take 5 times as long, and the run is within 1.6 times of the relay with no snapshots at every size. The price is in the "join afterwards" column: the join that follows a long run now waits for one build, 0.3 s at 320,000 ops. Before, that work had been done during the run, 320 times.

The growth factor was picked from this sweep (same benchmark, one median of 3 each, ms):

| Growth | 80,000 ops | 320,000 ops |
| --- | --- | --- |
| 0.1 | 689 | 3,111 |
| 0.25 | 523 | 2,290 |
| 0.5 (chosen) | 488 | 1,815 |
| 1 | 474 | 1,695 |

The 320,000 run with growth 0.5 took 1,815 ms in the sweep and 1,975 ms in the table above. That spread is the noise of this machine.

What this does not show: no sockets and no browser. One sender and one paste, so every op is an insert at the end of a run and the snapshot packs well. A long session of scattered edits has more runs and a larger snapshot. The temporary folder is on this machine's disk, and how long a sync takes differs between disks.

### On Cris's Mac

Run by Cris on 2026-12-22 with `node packages/server/bench/bulk.ts --rounds 3 --factors 2,4,8` on the Apple M5 of the yardstick section. Only this first table was pasted, so the table by snapshot rule is not known for the Mac. Next to it, the same table on the cloud machine the same day (Node v22.24.0). Median of 3, in ms.

| Ops | Mac: run | Mac: no snapshots | Mac: join afterwards | Cloud: run | Cloud: no snapshots | Cloud: join afterwards |
| --- | --- | --- | --- | --- | --- | --- |
| 20,000 | 291 | 211 | 19 | 142 | 86 | 14 |
| 80,000 | 934 | 1,010 | 35 | 470 | 321 | 65 |
| 320,000 | 4,396 | 4,185 | 132 | 1,991 | 1,262 | 249 |

The Mac takes 2 to 2.2 times as long for the run, although the same Mac is 3 to 4 times faster than the cloud machine at applying ops (yardstick section). Almost all of its time is in the column without snapshots too: 4,185 of 4,396 ms at 320,000 ops. So on the Mac the snapshots cost about 5 percent of this run, and what takes the time is the relay and the file store without them. The join, which is one build of the document in memory, is about twice as fast on the Mac as here at 80,000 and 320,000 ops, and not at 20,000 (19 against 14 ms). A likely cause is the disk: the file store waits for the disk after every batch, 640 times in the largest run, and that wait does not get shorter with a faster processor. This was not checked: the wait was not timed apart on the Mac.

### Snapshot by bytes (B9)

Added 2026-12-22. Brief B9 asked for a second snapshot rule: take a snapshot when the log after the last one takes `k` times the bytes of that snapshot, and never before 1,000 ops. The point is disk: once the log is cut at a snapshot (B5), the log that is kept stays within a few times the snapshot. The brief asked to pick `k` from 2, 4 and 8, and to check that the relay does not get more than about 10 percent slower.

```
node packages/server/bench/bulk.ts --rounds 3 --factors 2,4,8
```

Same benchmark as above, on two documents: the paste of 320,000 characters, and the automerge-paper trace sent through the relay (259,778 ops of one writer who inserts and deletes all over the text). Median of 3. "Log after" is the log after the last snapshot when the run ended. Same machine as the yardstick section, Node v22.24.0.

| Document | Rule | Run, ms | Ops per s | Snapshots | Last snapshot | Log after it | Log after, in snapshots |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Paste | no snapshots | 1,440 | 222,248 | 0 | | 66,540 KB | |
| Paste | by ops (today) | 1,933 | 165,576 | 14 | 271 KB | 9,659 KB | 35.6 |
| Paste | by bytes, k = 2 | 19,795 | 16,165 | 207 | 314 KB | 525 KB | 1.7 |
| Paste | by bytes, k = 4 | 11,805 | 27,107 | 138 | 315 KB | 420 KB | 1.3 |
| Paste | by bytes, k = 8 | 7,347 | 43,557 | 87 | 316 KB | 210 KB | 0.7 |
| automerge-paper | no snapshots | 1,208 | 215,126 | 0 | | 55,022 KB | |
| automerge-paper | by ops (today) | 1,674 | 155,201 | 13 | 1,218 KB | 15,988 KB | 13.1 |
| automerge-paper | by bytes, k = 2 | 4,208 | 61,729 | 52 | 1,737 KB | 3,180 KB | 1.8 |
| automerge-paper | by bytes, k = 4 | 3,260 | 79,678 | 31 | 1,729 KB | 3,714 KB | 2.1 |
| automerge-paper | by bytes, k = 8 | 2,326 | 111,673 | 19 | 1,787 KB | 852 KB | 0.5 |

**The rule by bytes does what it is for.** The log after the last snapshot ends at 0.5 to 2.1 times the snapshot, against 13 and 36 times under today's rule.

**It costs far more than 10 percent, for every k.** The run takes 1.4 times as long at best (automerge-paper, k = 8) and 10.2 times as long at worst (paste, k = 2). An earlier run of the same sweep gave 6,702 to 18,245 ms for the paste and 2,269 to 3,357 ms for automerge-paper, so this is not noise. No `k` from the brief's list passes the brief's own check, so none was picked and the rule is not switched on (`docs/DESIGN.md`, "Snapshot by bytes, measured and left off").

**Why.** A logged op takes about 215 bytes in this benchmark, and the snapshot grows by about 7 bytes per op for typed text and by about 1 byte per op for a paste. So a few snapshots' worth of log is few ops: under the rule by bytes the relay builds 19 to 207 snapshots where today's rule builds 13 or 14. Each build makes the whole document again. One build at the end of automerge-paper, taken apart (4 rounds, one-off script): loading the last snapshot 90 to 115 ms, applying 20,000 ops 19 to 30 ms, making the new snapshot 32 to 86 ms, turning it into JSON 8 to 14 ms. Writing it to disk comes on top and was not timed alone.

**What would change the result.** Smaller ops (B8): the same `k` then waits for more ops, so there are fewer builds. That was not measured. Keeping the document in the relay's memory between builds would save the load, which is about 60 percent of a build in the split above, at the price of memory per open document. That would not be enough for the paste, where the builds are 6 to 15 times as many.

What this does not show: one machine, one sender, no sockets. Whether the slower relay would be felt by people typing was not measured: these are long runs sent as fast as the relay takes them, and one person types a few ops per second.

## The cut

Added with brief B5 (2026-12-22). Run with `npm run bench:relay`, which prints this as its second table. The same ops go through the relay twice: once with a log that is never cut (`cutLog: false`, what the relay did until now), and once with the cut the relay makes by default. One client sends, 500 ops per frame, into a real file store in a temporary folder. The sizes are what is on disk when the run ends, with the sender still connected. "Read on open" is the log, the snapshot and the base together: what a relay reads to open the document. "Open" is the time a new relay on the same folder takes to answer a client that lacks nothing, so the welcome carries no ops and the time is the opening alone, median of three. Snapshots are taken by today's rule by ops. Machine: `Intel(R) Xeon(R) Processor @ 2.10GHz`, 4 cores, a virtual machine, Linux 6.18.44, Node v22.24.0. KB is 1,024 bytes.

Sizes. They are the same in every run, to the byte:

| Workload | Log | Log KB | Snapshot KB | Base KB | Read on open KB | Archive KB |
| --- | --- | --- | --- | --- | --- | --- |
| Paste, 20,000 ops | whole | 4,017 | 16 | 0 | 4,033 | 0 |
| Paste, 20,000 ops | cut | 1,939 | 16 | 11 | 1,966 | 2,078 |
| Paste, 80,000 ops | whole | 16,264 | 54 | 0 | 16,318 | 0 |
| Paste, 80,000 ops | cut | 8,981 | 54 | 36 | 9,071 | 7,283 |
| Paste, 320,000 ops | whole | 66,540 | 271 | 0 | 66,812 | 0 |
| Paste, 320,000 ops | cut | 28,871 | 271 | 181 | 29,323 | 37,669 |
| automerge-paper, 259,778 ops | whole | 55,022 | 1,218 | 0 | 56,240 | 0 |
| automerge-paper, 259,778 ops | cut | 28,943 | 1,218 | 911 | 31,073 | 26,078 |

Times, three runs of the script, each row the median of 3, in ms:

| Workload | Log | Run 1 | Run 2 | Run 3 | Open, run 1 | Run 2 | Run 3 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Paste, 20,000 ops | whole | 171 | 190 | 174 | 75 | 76 | 75 |
| Paste, 20,000 ops | cut | 188 | 208 | 174 | 25 | 26 | 34 |
| Paste, 80,000 ops | whole | 622 | 655 | 586 | 285 | 302 | 263 |
| Paste, 80,000 ops | cut | 656 | 775 | 587 | 138 | 159 | 113 |
| Paste, 320,000 ops | whole | 2,661 | 3,058 | 2,368 | 1,245 | 1,564 | 1,326 |
| Paste, 320,000 ops | cut | 2,827 | 3,188 | 2,548 | 445 | 566 | 424 |
| automerge-paper, 259,778 ops | whole | 2,261 | 2,377 | 2,019 | 1,138 | 1,055 | 915 |
| automerge-paper, 259,778 ops | cut | 2,414 | 2,664 | 2,461 | 485 | 529 | 630 |

Reading it:

- **What the relay reads is cut to about half, not to a few snapshots.** 44 percent of what it was for the 320,000 op paste (29,323 of 66,812 KB), 55 percent for automerge-paper. The log that is left is still more than 100 times the snapshot for the paste and 24 times for automerge-paper. That is what the plan said for today's snapshot rule (`docs/SYSTEM-DESIGN.md`, 6.2). The rule by bytes would bring it down to a few snapshots, and it is switched off ("Snapshot by bytes" above).
- **Opening is 1.5 to 3 times faster.** 1,245 to 1,564 ms without the cut and 424 to 566 ms with it for the large paste. For automerge-paper 915 to 1,138 ms against 485 to 630 ms.
- **Disk in total goes up a little, it does not go down.** Log plus archive is 66,540 KB with the cut, the same as the whole log without it, because lines are moved as they are. On top come the base (181 KB) and two header lines. Nothing is deleted.
- **The run itself gets a little slower.** 4 to 8 percent in three runs for the large paste, 7 to 22 percent for automerge-paper, and between 0 and 18 percent for the two small pastes. The runs differ by up to 30 percent among themselves on this machine, so the small rows cannot be told apart.
- **The first version of the cut cost far more.** It wrote every entry out again as JSON: 3,669 ms against 2,665 ms for the large paste in one run, 38 percent more. Copying the lines as bytes brought that to the numbers above (`docs/DESIGN.md`, "The cut").

The first table of `npm run bench:relay` now runs with the cut, because that is the relay's default. `qa` before this change and this branch, run in turns for the 320,000 op paste: 2,579 and 2,511 ms on `qa`, 3,104 and 2,589 ms on the branch. The same machine gave 1,991 ms for `qa` earlier the same day ("The relay under one long run of ops"), so it was slower in the evening, and only runs made in turns compare.

What this does not show: one machine, one sender, and a disk that is virtual. The longest single stop of the relay during one cut was not measured, only the total. A document that many people open and leave is cut on other points than a single long run.

### On Cris's Mac

Cris ran `npm run bench:relay` on his Mac on 2026-12-22, on the branch of B5 before it merged. His paste has no machine line. His load test of the same day printed `Apple M5`, 10 cores, Node v24.20.0 ("Load" below), and that this run used the same Node was not checked. One run, each row the median of 3. All eight sizes are the same as in the table above, to the KB.

| Workload | Run ms, whole | Run ms, cut | Open ms, whole | Open ms, cut |
| --- | --- | --- | --- | --- |
| Paste, 20,000 ops | 266 | 482 | 19 | 15 |
| Paste, 80,000 ops | 1,194 | 1,503 | 82 | 37 |
| Paste, 320,000 ops | 4,433 | 4,896 | 345 | 133 |
| automerge-paper, 259,778 ops | 3,386 | 4,002 | 322 | 152 |

The first table of the same run, with the cut on: 455, 1,268 and 4,649 ms for 20,000, 80,000 and 320,000 ops, "no snapshots" 268, 978 and 3,876 ms, join 242, 78 and 157 ms.

Reading it:

- **Opening is 2.1 to 2.6 times faster with the cut on the three large rows**, as on the cloud machine. The times themselves are 3 to 4 times lower than there (133 ms against 424 to 566 ms for the large paste): opening is reading and checking, with no wait for the disk.
- **A cut costs more on the Mac, and the cost is per cut, not per op.** The four workloads make 6, 9, 13 and 12 cuts. That was counted on the cloud machine with a memory store and the same ops, since when the relay cuts depends only on the ops. The extra time of the run, divided by the cuts: 36, 34 and 36 ms for the three pastes and 51 ms for automerge-paper. On the cloud machine the large paste gives 10 to 14 ms per cut. So the run is 10 to 18 percent slower on the two long workloads, and 81 percent on the smallest, where six cuts fall into a run of a quarter of a second.
- **Why it is higher was not measured.** A cut waits for the disk about five times (archive, base, folder, log, folder). The load test below read his numbers the same way: on macOS a sync that waits for the drive takes a few ms ("Load", "On Cris's machine"). That was a reading there and is a guess here.
- **In use.** The relay cuts when it has saved a snapshot, which is at most once per 1,000 ops and when the last person leaves a document. One stop of about 35 ms at those moments, on this Mac.

What this does not show: one run, so no spread. The join time of 242 ms on the smallest row is far from the 18 and 19 ms of his two runs on `qa` the same day and was not looked into.

## Start over

Added with brief B4 (2026-12-22). Run with `npm run bench:start-over`. How long `Doc.startOver` takes: a client saw the first half of automerge-paper (129,889 of 259,778 ops), typed some characters of its own while away, and starts over from a snapshot of the whole trace (1,922,978 bytes of JSON, 104,852 characters shown). A change listener is attached, as an editor has one. Median of 5 per row, in ms, three runs of the script, same machine as the yardstick section, Node v22.24.0.

| Ops kept from before | Start over, run 1 | Run 2 | Run 3 |
| --- | --- | --- | --- |
| 0 | 167.1 | 190.8 | 135.4 |
| 100 | 179.0 | 199.8 | 183.7 |
| 1,000 | 185.8 | 179.9 | 182.1 |
| 10,000 | 213.6 | 196.7 | 207.2 |
| Loading the same snapshot into an empty document | 102.4 | 106.1 | 123.0 |

A start over costs 135 to 214 ms here, which is 1.3 to 1.9 times a plain load of the same snapshot. The load is the largest part. The rest is one pass over the ops the document held, the kept ops applied again, and the whole text read twice to see whether it changed. The runs differ by up to 55 ms on the same row, so the rows cannot be told apart below that.

What this does not show: one machine and one document. Memory was not measured: during the call the document is held twice (`docs/DESIGN.md`, "Start over", Cost). The time an editor then needs to show the new text is not in these numbers: the listener here does nothing.

## Undo and redo

Added with `UndoManager` (brief B11, 2026-12-21). Run with `npm run bench:undo`. A document of 100,000 characters with a change listener attached, as an editor has one. A paste of N characters into the middle is recorded, and one `undo()` and then one `redo()` are timed. The same for a cut of N characters. "Paste" and "cut" are the plain `Doc.insert` and `Doc.delete` of the same text, for scale. Median of 5 runs, each on a fresh document, in ms. Machine: `Intel(R) Xeon(R) Processor @ 2.30GHz`, 4 cores, a virtual machine, Node v22.24.0.

| Characters | Paste | Undo paste | Redo paste | Cut | Undo cut | Redo cut |
| --- | --- | --- | --- | --- | --- | --- |
| 1,000 | 0.99 | 1.94 | 2.06 | 0.82 | 0.94 | 0.72 |
| 10,000 | 9.85 | 10.17 | 11.59 | 8.99 | 12.27 | 9.33 |
| 50,000 | 55.52 | 57.79 | 69.48 | 44.89 | 65.05 | 50.44 |

NFR12 asks for undo of one action under 16 ms. For the 10,000 character paste of brief B11 it holds: 10.17, 10.83 and 10.60 ms in three runs of the script. The slowest of the four at 10,000 characters was undo of a cut, 12.27 to 12.86 ms in the same three runs.

Undo costs about what the edit itself costs, because it is the same work: one op per character through `Doc.delete` or `Doc.insert`. Putting text back costs a few ms more than a plain paste, since each new ID is also written into the undo lists (`docs/DESIGN.md`, "Undo"). At 50,000 characters every column is over one frame, the plain paste included. That is the one op per character limit of the core, which compact ops (B8) are meant to lift.

The editing traces did not change, since nothing records unless asked. Tree store, 1 warmup and 5 runs, `qa` and the branch run in turns in one session: automerge-paper local apply 315 and 294 ms on `qa`, 285 and 284 ms on the branch. Remote apply 166 and 168 ms on `qa`, 165 and 166 ms on the branch.

What this does not show: the time in a browser, where the editor also redraws. That is measured with the keys (B12). The undo lists were empty apart from the one action. With many large entries in the lists, undo of a delete also makes one pass over every ID they hold.

## Load: 10, 50 and 100 people in one document

Added with brief B27 (2026-12-21), changed on 2026-12-22. Run with `npm run bench:load`, which takes about 4 minutes. The script starts the real relay in its own process on a temporary data folder, and every client in a second process: a real `Doc`, `SyncClient` and offline queue each, on a real WebSocket over the loopback address. A case has 10 s of warm up and 60 s measured. The worst case is shorter, see "Memory sets the length of the worst case" below.

- In the first three cases one tenth of the clients type 5 characters a second at their own caret, spread over the text. Every other client moves its caret once a second. A typing client also sends its caret with every character, as the page does.
- The last case is the worst case: 100 clients, all typing, all carets put at one place at the start.
- **Delay** is from the moment a client makes an op to the moment the `Doc` of another client has applied it. One process holds all clients, so it is one clock.
- **Frames out** counts every message the clients received: ops, carets and acks.
- **Relay CPU** is `process.cpuUsage()` of the relay process over the measured time. **Loop delay** is `perf_hooks.monitorEventLoopDelay`, how late the event loop of a process ran, given as mean / 99th percentile / max.
- **Catch up** is how long the clients needed, after the typing stopped, until each held every op. The texts are compared only then.
- **Memory** is printed per case under the table: the most heap the test program had in use, and the most memory the relay process held.

Machine: `Intel(R) Xeon(R) Processor @ 2.10GHz`, 4 cores, a virtual machine, Linux 6.18.44, ext4 on a virtual disk, Node v22.24.0. Both runs were started with `NODE_OPTIONS=--max-old-space-size=4096`, which gives a heap limit of 4,144 MB, about the limit that the run on Cris's machine had. This machine's own default is 8,240 MB. First of two runs (2026-12-22):

| Case | Delay p50 | Delay p95 | Delay max | Ops in per s | Frames out per s | Relay CPU | Relay loop delay | Client process loop delay | Log bytes | Catch up | Same text |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 10 people, 1 typing | 1.1 ms | 1.5 ms | 2.9 ms | 5 | 176 | 540 ms (1% of one core) | 0.1 / 0.8 / 3.1 ms | 0.1 / 0.8 / 1.8 ms | 68,700 | 0.0 s | yes |
| 50 people, 5 typing | 1.3 ms | 2.0 ms | 18.1 ms | 25 | 4,681 | 2,377 ms (4%) | 0.1 / 1.0 / 10.0 ms | 0.1 / 1.0 / 4.2 ms | 486,145 | 0.0 s | yes |
| 100 people, 10 typing | 1.8 ms | 3.1 ms | 39.0 ms | 50 | 18,853 | 6,473 ms (11%) | 0.2 / 1.6 / 35.3 ms | 0.1 / 1.2 / 4.2 ms | 1,044,508 | 0.0 s | yes |
| 100 people, all typing at one place, 6 s measured | 248.6 ms | 579.3 ms | 791.2 ms | 502 | 51,108 | 1,623 ms (27%) | 2.7 / 74.7 / 106.4 ms | 122.8 / 670.5 / 670.5 ms | 3,816,512 | 0.0 s | yes |

| Case | Test program, most heap in use | Relay process, most memory held |
| --- | --- | --- |
| 10 people, 1 typing | 21 MB | 106 MB |
| 50 people, 5 typing | 65 MB | 106 MB |
| 100 people, 10 typing | 190 MB | 130 MB |
| 100 people, all typing at one place, 6 s measured | 718 MB | 135 MB |

The second run gave p95 delays of 1.8, 2.0, 3.4 and 724.4 ms, relay CPU of 1%, 4%, 11% and 20% of one core, 21, 65, 195 and 773 MB in the test program and 106, 107, 130 and 142 MB in the relay. Every op reached every other client in every case of both runs (297,000 of 297,000 deliveries with 100 people and 10 typing, and 297,891 of 297,891 and 309,474 of 309,474 in the worst case). A third run, with the script as it is now, gave p95 delays of 2.2, 2.9, 5.2 and 1,207.8 ms and exited 0.

Four earlier runs (2026-12-21), with earlier versions of the script and a worst case of 60 s, two of them on a faster virtual machine (`Intel(R) Xeon(R) Processor @ 2.30GHz`): p95 of 1.3, 1.9, 2.4 and 3.0 ms for 10 people, 1.8, 2.5, 3.3 and 3.4 ms for 50, and 3.0, 3.4, 5.5 and 5.1 ms for 100 people with 10 typing, with the relay at 9%, 11%, 16% and 15% of one core.

Does NFR23 hold (p95 under 200 ms with 100 present and 10 typing)?

- **10 people, 1 typing:** yes. p95 between 1.3 and 3.0 ms in the seven runs here.
- **50 people, 5 typing:** yes. p95 between 1.8 and 3.4 ms.
- **100 people, 10 typing:** yes, on one machine. p95 between 3.0 and 5.5 ms, the slowest single delivery 39.0 ms. The relay used between a tenth and a sixth of one core. So the numbers do not ask for B30, B31 or B32.
- **100 people, all typing at one place:** not an NFR23 case, and the delay in this row is not the relay's. The process that plays the 100 clients fell behind: its own event loop ran 123 and 679 ms late on average. The relay took in about 500 ops a second and sent 51,108 and 33,393 frames a second on 27% and 20% of one core. All 100 clients ended with the same text. The script prints a note under the table when the client process falls behind.

**On Cris's machine.** `Apple M5`, 10 cores, macOS (darwin 27.2.0), Node v24.20.0, heap limit 4,288 MB. His run of 2026-12-22, with the version of the script before the last fix:

| Case | Delay p50 | Delay p95 | Delay max | Relay CPU | Relay loop delay | Client process loop delay | Same text |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 10 people, 1 typing | 5.6 ms | 6.7 ms | 8.3 ms | 791 ms (1% of one core) | 0.9 / 4.2 / 7.2 ms | 0.8 / 1.5 / 4.0 ms | yes |
| 50 people, 5 typing | 5.9 ms | 8.1 ms | 188.5 ms | 4,995 ms (8%) | 1.0 / 5.9 / 183.3 ms | 0.6 / 1.7 / 12.7 ms | yes |
| 100 people, 10 typing | 7.0 ms | 11.1 ms | 31.2 ms | 13,662 ms (23%) | 1.3 / 7.4 / 28.8 ms | 0.5 / 3.0 / 17.0 ms | yes |

NFR23 holds there too: p95 of 11.1 ms with 100 present and 10 typing. In all four cases every delivery was timed and every client had the same text.

The delays are about 5 ms higher than on the Linux machine at every size, on a faster CPU. A likely reason, not checked on his machine: the relay syncs the log to disk once per message before it passes the message on (NFR5), and on macOS a sync that waits for the drive takes a few ms. A test here with every sync of the relay made 4 ms slower gave the same picture, a p50 of 6.2 ms with 10 people.

The worst case of his run is not in the table, because a mistake in the script spoiled it ("What went wrong on Cris's machine" below, point 3). It still showed one thing. On his machine the relay was the slow part, not the test program: the test program's event loop ran 0.3 ms late on average, and the clients still needed 172.8 s after the typing to receive everything. From his output the relay passed on about 195 ops a second (54,815 characters in about 282 s). That fits one disk sync of about 5 ms per message. It is the only number so far for what the relay can do with one sync per message, and it is for his disk. NFR23's case needs 50 ops a second. Above about 200 ops a second on such a disk, B32 (group the disk sync) is the planned fix.

**Memory sets the length of the worst case.** Every client is a full copy of the document, and all copies are in the one test program. An op lists one causal parent for each person who typed at the same moment, and every copy keeps every op. Measured with 100 `Doc`s in one process and no network: one op takes about 456 bytes of heap in each copy when it has 1 parent, and about 5,100 bytes when all 100 type at the same moment and it has about 97 parents (202 and about 2,700 bytes as JSON). That is about 460 bytes plus 48 for each parent. With all 100 typing for 70 s that is 35,000 ops in 100 copies, up to about 18 GB, and Node's heap limit is about 4 GB. So the script types only as long as the ops of a case fit in half of the heap limit, by that cost: with a limit of 4,144 MB the worst case has 2 s of warm up and 6 s measured, and the other cases keep their full time. A larger limit gives a longer worst case, for example `NODE_OPTIONS=--max-old-space-size=8192 npm run bench:load`. A case that still passes 85% of the limit is stopped with a message that names the cause, and the script exits 1. That was tested with a copy of the script (not kept) that did not shorten the case, under a limit of 648 MB: it stopped at 560 MB, printed FAILED for that case and kept the row of the case before it. A relay process that ends by itself is reported the same way, tested by killing it during a run.

A browser tab is one copy, so the same numbers say what one tab holds: about 0.5 KB per op in normal use, and up to about 5 KB per op while 100 people type at the same moment. That is a calculation from the measured cost, not a measurement in a browser. It belongs with compact ops (B8).

**What went wrong on Cris's machine, three times.** Each time the worst case, and each time the script, not the relay.

1. The first version printed FAILED, with 2,315,115 of 2,966,238 deliveries timed and no relay error. Its timers ran on time there, so the 100 clients typed the full 500 characters a second, which is more than one process can also receive 99 times over. When the typing stopped the clients still had a backlog, and the script gave up after 60 s and compared too early. The script now waits until every client holds every op (up to `--settle` seconds, 600 by default), reports that time as "Catch up", and says which check failed. To test this, a copy of the script (not kept) held incoming frames back so that the clients lagged 24 to 40 s behind. With a wait of 1 s it failed the same way. With the full wait the clients needed 40.9 s to catch up, and then all 744,183 of 744,183 deliveries were timed and every client had the same text. In that run the relay took in 501 ops a second and sent 97,711 frames a second, on 63% of one core.
2. The second version, with the long wait, ended after about 707 s with Node's "JavaScript heap out of memory" at about 4 GB, and printed no table. His output shows that the test program died, not the relay: the whole `npm` job was aborted, and a relay that dies leaves the test program running. The cause is the memory cost above. It never showed here, because this machine is slow: a late process types in bursts, a burst lists few parents, and the ops stay small. The script now sizes the case to the memory and stops cleanly if that is still not enough.

3. The third version ran to the end and exited 0, but its last row was wrong. The relay's CPU and loop delay showed 0, and 54,815 characters were typed where about 4,000 were planned. The script asked the relay for its numbers at the end of the measured time and kept typing while it waited. The relay was behind, read "start" and "stop" at the same moment about 100 s late, and so reported nothing in between. Meanwhile the clients typed on. The note under the table also blamed the test program, which was on time. Now the typing stops before the script asks. A relay that answers late gets "not measured" in its two cells, and the note says which side fell behind and how late the answer came. The relay also reports its CPU time over the whole case. Tested here with every disk sync made 4 ms slower: before the fix the run did not end within 10 minutes and the test program had grown to 3.8 GB. After it, 4,009 ops were typed, the relay answered after 10.2 s, the clients had everything 15.3 s after the typing, every delivery was timed and all texts were the same.

The first version also typed less than asked on a slow machine, because a late timer skipped characters: 212 and 178 ops a second of 500 in the first two runs. Typing now makes up for late timers, so every machine tests the same load.

What the worst case showed in the core: an op gets larger when more people type at the same time. The log grew by 229 bytes per op with 1 person typing, 324 with 5 and 349 with 10. A separate check with fully concurrent typing gave 1, 10 and 100 parents per op and 177, 407 and 2,712 bytes of JSON. In the worst case rows the size depends on how evenly the test process types: about 1,270 and 1,130 bytes per op in the two runs above. This is recorded in `docs/SYSTEM-DESIGN.md`, section 6.10, row 5, and it belongs with compact ops (B8).

**A client that stops reading makes the relay hold its frames.** The relay hands every frame to the socket and never looks at how much is still waiting for a client. Measured on 2026-12-22 with the real relay in its own process, one client that pastes 2,000 characters at a time, and one raw socket that joined the document and then read nothing:

| Ops sent | Op frames sent | Relay process without the stalled client | Relay process with it |
| --- | --- | --- | --- |
| 500,000 | 101 MB | 377 MB | 476 MB |
| 1,000,000 | 203 MB | 671 MB | 845 MB |

So the relay keeps about one byte for each byte the client has not read, with no limit, and the connection stayed open. The growth without the stalled client, from 96 MB at the start, is the open document itself, which the relay holds in memory (NFR8): about 570 bytes per op. No brief limits the waiting bytes yet. B14 limits sockets and incoming messages. B15 drops a socket that answers no ping, and a busy tab still answers pings. A limit on waiting bytes per socket would fit in B14: the relay closes the socket, and the client connects again and asks for what it lacks. In the load test itself the relay never held more than 142 MB.

What these numbers do not show:

- Relay and clients share one machine and talk over the loopback address. The numbers are a floor for the relay, not a promise over the internet. NFR3 allows 200 ms in total, and a real network takes most of that.
- No browser. A tab also redraws its editor for every remote change.
- The disk is a virtual disk in a data center. The relay syncs the log once per message, and a sync can cost more on other disks.
- Clients only insert single characters, never delete or paste.
- One document. Many documents on one relay were not measured.
- The worst case lasts a few seconds. It shows that 100 people who type at one place end with the same text, and what the relay spends meanwhile. It is too short to show anything that builds up slowly.
- The relay's memory for a slow client was measured only for a client that reads nothing, with one writer.
- The script as it is now was not run on Cris's machine. His table above is from the version before the last fix. Its first three rows are not touched by that fix.
- Why his relay is slower per message was not measured. The slow disk sync is a reading of his numbers and of a test here.

## Typing: a key to the screen

Added with brief B10 (2026-12-22). Run with `npm run e2e:latency`, which takes about half a minute and needs `npx playwright install chromium` once. It is a browser test (`e2e/editor.latency.ts`) that is kept out of `npm run e2e`, because times depend on the machine. It opens the editor page twice in one Chromium, each in a browser context of its own so that neither is a hidden tab, and types 200 characters, 50 ms apart, into one of them. It does that twice: on an empty document, and at the start of a document of 100,000 characters that both tabs load from a snapshot.

- **Input to the next frame** is from the `input` event of a key in the typing tab to the next animation frame of that tab. A browser draws a frame every 16.7 ms, so this number is mostly where in a frame the key fell. It can not go below that, and it does not include the paint itself. What it shows: a value up to about 17 ms means the key was in the very next frame. A missed frame shows as 33 ms or more.
- **Script for one key** is from that same `input` event on its way down to the editor, to the same event on its way back up. In between the editor reads the key, the document takes the edit and the op is handed to the socket. Layout and paint are not in it.
- **To the other tab** is from the `input` event in the typing tab to the moment the character is in the editor of the other tab, told by a `MutationObserver`. Both tabs run on one machine, so no network time is in it. The paint in the other tab comes up to one frame later.

Machine: a GitHub Actions runner (`ubuntu-24.04`, `AMD EPYC 9V45 96-Core Processor`, 4 cores of it, a shared virtual machine), Chromium 160.0.8195.19 without a window. Two runs, one after the other, 200 keys each. All times in ms.

| Case | Run | Input to the next frame, p50 / p95 / max | Script for one key, p50 / p95 / max | To the other tab, p50 / p95 / max |
| --- | --- | --- | --- | --- |
| Empty document | 1 | 1.7 / 15.1 / 16.3 | 0.8 / 1.1 / 5.5 | 2.4 / 3.7 / 19.3 |
| Empty document | 2 | 1.7 / 14.9 / 16.2 | 0.8 / 1.1 / 6.1 | 2.6 / 12.1 / 35.0 |
| 100,000 characters, from a snapshot | 1 | 1.8 / 15.8 / 17.8 | 0.8 / 1.2 / 4.6 | 2.3 / 6.6 / 19.9 |
| 100,000 characters, from a snapshot | 2 | 1.9 / 15.6 / 17.4 | 0.9 / 1.3 / 4.5 | 2.8 / 20.9 / 160.5 |

Machine: Cris's Mac (`Apple M5`, 10 cores, macOS with Darwin 27.2.0), Chromium 160.0.8195.19 without a window. One run by Cris on 2026-12-22, 200 keys in each case. All times in ms.

| Case | Input to the next frame, p50 / p95 / max | Script for one key, p50 / p95 / max | To the other tab, p50 / p95 / max |
| --- | --- | --- | --- |
| Empty document | 2.6 / 14.9 / 17.2 | 1.1 / 1.6 / 3.1 | 6.8 / 8.8 / 11.1 |
| 100,000 characters, from a snapshot | 2.7 / 14.9 / 16.2 | 1.2 / 1.7 / 2.5 | 7.0 / 9.3 / 15.5 |

What the numbers say, and what they do not:

- No key missed its next frame in any case on either machine: the largest input to frame time was 17.8 ms on GitHub and 17.2 ms on the Mac, and a missed frame would be 33 ms or more.
- The script for one key took 1 to 2 ms at p95 on both machines, and the large document did not make it slower in these runs.
- On the Mac the other tab had the character within 9.3 ms at p95 and 15.5 ms at most. That is one run, so how much it moves from run to run on the Mac is not known.
- On GitHub the other tab had it within 21 ms at p95. The p95 moved between 3.7 and 20.9 ms from run to run and one key took 160 ms, on a shared machine. So there the p50 is steady and the p95 and max are noise as much as Dipper.
- The p50 to the other tab was 7 ms on the Mac and 2.5 ms on GitHub. Why the Mac's is higher was not looked into.
- One machine and one relay with two tabs. A real network adds its own time to the last column, and so do more people in the document (`Load`, above).
- The test fails only on loose limits: input to the next frame under 50 ms at p95, and to the other tab under 500 ms at p95. It is there to print numbers and to catch a page that got many times slower.

## What the text of deleted characters costs

Added with brief B7 (2026-12-22). Run with `npm run bench:tombstones`, which takes about 10 seconds. The question is option B of `docs/SYSTEM-DESIGN.md`, section 6.4: a deleted character must keep its ID and its place, because a late edit may still point at it. Must it also keep its text? The script replays a trace and reports how much of the document is deleted, and how large a snapshot and the store are with that text and without it.

- **Snapshot** is `JSON.stringify(doc.snapshot())`, in bytes, plain and after gzip. "Without" takes the deleted characters out of the `text` of each run and leaves the counts in `deleted` as they are.
- **Store built by the edits** is the heap that a bare tree store keeps alive after it got the same inserts and deletes, in the same order, as the document that replayed the trace. **Store loaded from the snapshot** is the same for a store that got every item from left to right, as a tab that joins gets them. "Without" sets the text of every deleted run to an empty string before the heap is read. The run objects, the IDs and the origins stay. A store built for option B could be laid out differently, so this is what the present store would give back.
- Counts and bytes are the same on every run (checked on three runs). Heap is a median of five and moves by about 0.02 MB.
- The traces name their agents `ann`, `agent0` and `agent1`. A page uses an ID of 12 hex digits, and an agent's name stands in each run up to three times, so a snapshot from the product is larger than these and the share that option B saves is smaller.

Machine: `Intel(R) Xeon(R) Processor @ 2.30GHz`, 4 cores, a virtual machine, Linux 6.18.44, Node v22.24.0.

| | automerge-paper | friendsforever |
| --- | --- | --- |
| Items | 182,315 | 23,720 |
| Deleted items | 77,463 (42.5%) | 2,358 (9.9%) |
| Runs in the store | 13,684 | 2,673 |
| Runs in the store that are deleted | 7,045 (51.5%) | 647 (24.2%) |
| Runs in the snapshot | 10,824 | 2,530 |
| Runs in the snapshot that are all deleted | 5,256 (48.6%) | 583 (23.0%) |
| Runs in the snapshot that are partly deleted | 1,302 (12.0%) | 62 (2.5%) |
| Snapshot JSON, with the deleted text | 1,858,042 bytes | 419,604 bytes |
| Snapshot JSON, without it | 1,777,881 bytes (4.3% smaller) | 417,232 bytes (0.6% smaller) |
| Snapshot gzip, with the deleted text | 248,272 bytes | 51,180 bytes |
| Snapshot gzip, without it | 212,912 bytes (14.2% smaller) | 49,500 bytes (3.3% smaller) |
| Store built by the edits, with the deleted text | 5.63 MB | 0.84 MB |
| Store built by the edits, without it | 4.32 MB (23% smaller) | 0.82 MB (2% smaller) |
| Store loaded from the snapshot, with the deleted text | 6.55 MB | 1.00 MB |
| Store loaded from the snapshot, without it | 5.22 MB (20% smaller) | 0.98 MB (2% smaller) |
| Agents in the version vector | 1 | 2 |
| Bytes of a `hello` that carries it | 115 | 132 |

The snapshot of automerge-paper is 1,922,978 bytes in "Snapshots" above and 1,858,042 here. The difference is 64,936 bytes, which is 6.0 for each run. The script behind the older number is not in the repository, so the cause was not checked. A longer agent name there would give exactly such a difference.

**Reading it.**

- Nearly half of automerge-paper is deleted, and the deleted text is still only 4.3 percent of the snapshot. The snapshot has about 172 bytes for each run and only about 17 of them are text. The rest is IDs, numbers and field names, which stay. A deleted character is about one byte.
- In the store, the 77,463 deleted characters weigh 1.3 MB, about 18 bytes each, though a character itself is one byte there. So most of the 1.3 MB is not the characters. `docs/DESIGN.md` (M4, "Not done") has the likely reason: the JavaScript engine keeps extra data for strings built by appends and cuts, 2.1 MB in this store, and in a trial a fresh copy of each run's text brought the store from 5.6 to 3.5 MB with all text kept, and made remote apply 10 to 25 percent slower. That trial was not run again here.
- A tab that replayed automerge-paper holds 79.3 MB, nearly all of it the op log (`Reading the numbers`, above). Against that, 1.3 MB is under 2 percent.
- friendsforever has few deletes, and there option B saves next to nothing.

**Where a deleted character's text is read today.** Found by searching `packages/*/src` for `.content`:

| Place | What it does with the text of a deleted item |
| --- | --- |
| `packages/core/src/snapshot.ts`, `encodeRuns` | Writes it into `text` of the run. This is how it gets into a snapshot |
| `packages/core/src/snapshot.ts`, `decodeRuns` and `isRun` | Make one item for each code point of `text`, and require `deleted` to add up to that count. Without the text they could not tell how many items a run has, so option B needs a new snapshot format |
| `packages/core/src/doc.ts`, `loadChecked` | Hands each decoded item, deleted or not, to the store with its text |
| `packages/core/src/store/tree.ts`, `get`, `byId`, `items` | Return the text with every item, deleted or not |
| `packages/core/src/store/tree.ts`, `cut`, `join`, `offsetOf` | Cut and join the text of deleted runs like any other, and use its length to find an item inside a run |
| `packages/core/src/store/linear.ts` | Keeps each item object whole |
| `packages/core/fuzz/checked-store.ts` (tests only) | Compares the text of every item of the two stores, deleted ones too |

Not a read of a deleted item: `Doc.text` and the change events skip deleted items. `packages/core/src/undo.ts` takes its text from the ops and from the caller, not from the store. The op log (`Doc.allOps`, the relay's log) keeps every insert with its character whatever the store does.

**The version vector.** One entry for each agent that ever edited, and a page load is a new agent. With IDs of 12 hex digits an entry is 20 bytes of a `hello`:

| Agents | Bytes of the `hello` |
| --- | --- |
| 1 | 122 |
| 100 | 2,102 |
| 1,000 | 20,102 |
| 10,000 | 200,102 |
| 50,000 | 1,000,102 |

The relay reads frames of at most 1 MiB (`MAX_PAYLOAD`). Tried by hand against a local relay: a `hello` with 49,000 agents (980,094 bytes) got its `welcome`, and one with 53,000 agents (1,060,094 bytes) was closed with WebSocket code 1009, message too big. So a document that about 52,000 page loads have edited can no longer be joined by a client that holds its version, which every reconnect does. That is far away for the MVP, and it is a hard stop when it comes. No fix is planned (`docs/SYSTEM-DESIGN.md`, section 6.10, row 6).

**Recommendation: do not build option B now.** It would save 4 percent of a snapshot and under 2 percent of a tab's memory on the trace with the most deletes, and it costs a new snapshot format, changes in both stores and in the test oracle. The memory is in the op log, which B8 (compact ops) goes after. Cris decides.

## Yardsticks: Dipper next to Yjs and Loro

Brief B28. Until now this section held other people's numbers from other machines. They are still in `docs/research/testing.md`. The numbers below were measured here, all three on the same machine and the same traces.

```
npm run bench:yardstick
```

which is `node --expose-gc packages/yardstick/run.ts`. One run takes about 2 minutes. `packages/yardstick/README.md` says what each row means and lists every setting.

- Date: 2026-12-22
- CPU: `Intel(R) Xeon(R) Processor @ 2.30GHz`, 4 cores. A virtual machine, so other tenants can add noise.
- RAM: 15.7 GiB. OS: Linux 6.18.44-fc-v4990 x64.
- Node: v22.24.0
- Yjs 13.6.33, Loro (`loro-crdt`) 1.21.2, Dipper at this commit with FugueMax and the tree store.
- Plan: 3 runs to warm up, then 10 measured. Times are the median, with the fastest and the slowest in brackets. Every library runs in a fresh process for every trace.

Every edit of a trace is one edit in each library: one `Doc.insert` or `Doc.delete` in Dipper, one `transact` in Yjs, one `commit` in Loro. All three end both traces with the text the trace records, and the script exits with an error if one does not.

### automerge-paper

259,778 edits of one character each, by one writer. Final text 104,852 characters.

| | Dipper | Dipper, op log | Yjs | Loro |
| --- | --- | --- | --- | --- |
| Apply all edits | 516.7 ms (429.6 to 578.2) | as Dipper | 2058.4 ms (1656.0 to 2347.7) | 617.0 ms (505.5 to 679.6) |
| Saved form | snapshot, JSON | every op, JSON | `encodeStateAsUpdate` | `export`, mode snapshot |
| Load from the saved form | 159.8 ms (116.0 to 255.0) | 947.5 ms (661.2 to 1203.7) | 13.2 ms (9.9 to 16.1) | 1.1 ms (1.1 to 1.9) |
| Saved size | 2,150,254 bytes | 59,911,928 bytes | 311,038 bytes | 230,027 bytes |
| Saved size after gzip | 252,540 bytes | 4,319,010 bytes | 106,004 bytes | 188,160 bytes |
| Sent to a peer, per edit | 278.6 bytes | as Dipper | 24.3 bytes | 93.9 bytes |
| Heap after load, after GC | 4.89 MB | 113.20 MB | 3.00 MB | 0.06 MB, data is outside the heap |
| Resident memory after load | 14.01 MB | 156.55 MB | 3.67 MB | 2.62 MB |
| Heap after all edits, after GC | 75.02 MB | as Dipper | 4.00 MB | 0.13 MB, data is outside the heap |
| Resident memory after all edits | 78.97 MB | as Dipper | 9.83 MB | 9.83 MB |

### friendsforever

26,078 edits of one character each, by two writers. Final text 21,362 characters. There is one document per writer, and each also takes in what the other sent, one edit at a time.

| | Dipper | Dipper, op log | Yjs | Loro |
| --- | --- | --- | --- | --- |
| Apply all edits | 243.3 ms (177.9 to 292.4) | as Dipper | 436.7 ms (371.4 to 694.2) | 1329.4 ms (956.1 to 3465.2) |
| Saved form | snapshot, JSON | every op, JSON | `encodeStateAsUpdate` | `export`, mode snapshot |
| Load from the saved form | 20.6 ms (17.8 to 60.7) | 87.4 ms (65.3 to 124.4) | 1.4 ms (1.2 to 2.5) | 0.6 ms (0.4 to 0.7) |
| Saved size | 465,132 bytes | 6,285,126 bytes | 54,457 bytes | 69,235 bytes |
| Saved size after gzip | 51,337 bytes | 460,465 bytes | 22,924 bytes | 54,644 bytes |
| Sent to a peer, per edit | 289.0 bytes | as Dipper | 24.7 bytes | 90.6 bytes |
| Heap after load, after GC | 1.08 MB | 12.34 MB | 0.72 MB | 0.06 MB, data is outside the heap |
| Resident memory after load | 10.70 MB | 36.68 MB | 0.52 MB | 0.66 MB |

Memory after all edits is given only for automerge-paper. It is measured on one document that made every edit itself, and a trace of two writers has no such document.

### How steady the numbers are

The script ran four times in full. Every size and every "sent to a peer" number was the same in all four. The heap numbers moved by at most 0.02 MB for Dipper and between 3.66 and 4.00 MB for Yjs after all edits. Times moved by up to a quarter from run to run. The medians of the four runs on automerge-paper:

| | Dipper | Yjs | Loro |
| --- | --- | --- | --- |
| Apply all edits, ms | 445 to 556 | 1756 to 2058 | 568 to 671 |
| Load, ms | 143 to 191 | 13.2 to 19.5 | 1.1 to 1.8 |
| Resident memory after all edits, MB | 78.5 to 79.1 | 8.8 to 11.0 | 3.0 to 9.8 |

Resident memory is rough for the two libraries: the same code gave Loro 3.0 MB in one run and 9.8 MB in another. So no target below is built on it.

Dipper's time to apply automerge-paper is higher here than the 357 ms in the section "automerge-paper" at the top of this page, which was measured on 2026-12-11. Why was not looked into. The two measurements differ in date, in Node version and in the length of the replica ID.

### On Cris's Mac

Cris ran the script once on his own machine on 2026-12-22: `Apple M5`, 10 cores, 16.0 GiB RAM, Darwin 27.2.0 arm64, Node v24.20.0, Yjs 13.6.33, Loro 1.21.2. Same plan: 3 runs to warm up, then 10 measured. It ended with code 0.

| automerge-paper | Dipper | Dipper, op log | Yjs | Loro |
| --- | --- | --- | --- | --- |
| Apply all edits | 130.0 ms (123.7 to 182.5) | as Dipper | 586.5 ms (559.7 to 610.6) | 214.5 ms (209.5 to 238.2) |
| Load from the saved form | 61.4 ms (50.6 to 102.3) | 255.4 ms (241.4 to 301.1) | 3.8 ms (3.5 to 4.3) | 0.4 ms (0.4 to 0.5) |
| Heap after load, after GC | 4.82 MB | 113.18 MB | 2.94 MB | 0.13 MB, data is outside the heap |
| Resident memory after load | 70.48 MB | 284.87 MB | 3.85 MB | 1.59 MB |
| Heap after all edits, after GC | 75.03 MB | as Dipper | 3.85 MB | 0.22 MB, data is outside the heap |
| Resident memory after all edits | 138.56 MB | as Dipper | 104.32 MB | 7.52 MB |

| friendsforever | Dipper | Dipper, op log | Yjs | Loro |
| --- | --- | --- | --- | --- |
| Apply all edits | 81.1 ms (73.1 to 90.6) | as Dipper | 112.2 ms (111.1 to 118.3) | 326.3 ms (310.7 to 682.8) |
| Load from the saved form | 5.7 ms (5.5 to 6.9) | 27.4 ms (24.7 to 38.8) | 0.7 ms (0.6 to 0.7) | 0.2 ms (0.2 to 3.8) |
| Heap after load, after GC | 1.15 MB | 12.35 MB | 0.79 MB | 0.13 MB, data is outside the heap |
| Resident memory after load | 8.45 MB | 40.81 MB | 2.13 MB | 1.21 MB |

Every saved size, every size after gzip and every "sent to a peer" number on the Mac is the same as in the tables above, to the byte. They depend on the data and not on the machine.

What the second machine adds:

- The order is the same on both machines for every row: Dipper applies edits fastest, Loro loads fastest, Dipper loads slowest.
- On the Mac Dipper applies automerge-paper 4.5 times as fast as Yjs and 1.6 times as fast as Loro. On the virtual machine it was only a little ahead of Loro.
- Load is where Dipper is behind: 61.4 ms against 3.8 ms for Yjs (16 times) and 0.4 ms for Loro (about 150 times).
- Heap after all edits: 75.03 MB against 3.85 MB for Yjs, 19.5 times. That is inside the range seen on the virtual machine.
- Resident memory is far above the heap on the Mac: Yjs shows 104.32 MB resident with 3.85 MB of heap after all edits. The script measures the difference before and after the work, and the engine had not given back the memory of its short lived data. That reading was not checked further. It is one more reason that no target is built on resident memory.

### Reading the numbers

- **Applying edits, Dipper is the fastest of the three here.** With one writer it was a little faster than Loro in each of the four runs (445 to 556 ms against 568 to 671 ms), and about 3.5 to 4 times as fast as Yjs used this way (one transaction per character). With two writers it was the fastest of the three in every run. On the Mac it is ahead by more. This is two machines and two traces, not a general result.
- **Sent to a peer: Dipper sends 11.4 times the bytes of Yjs** (278.6 against 24.3 per edit on automerge-paper, 11.7 times on friendsforever) and 3 times those of Loro. A frame for one typed character near the start of a document is 245 bytes of JSON: 49 for the envelope, the rest for the op, in which the replica ID of 12 characters appears at least three times. Since protocol 7 this is 93.9 bytes per edit, 3.9 times Yjs: see "Measured: the wire" below.
- **Memory after typing a whole document: Dipper's heap is 18.8 to 20.5 times that of Yjs** (75.0 MB against 3.66 to 4.00 MB). Dipper keeps one object for every op ever made. A tab that loads from a snapshot starts at 4.89 MB, which is 1.6 times Yjs, and then grows with every edit.
- **Saved size: Dipper's snapshot is 6.9 times the size of Yjs's saved document** and 9.3 times Loro's, and Dipper's snapshot holds no history. Loro's snapshot holds the whole history in 230 KB. Dipper's whole history is the op log: 59.9 MB. After gzip the snapshot gap shrinks to 2.4 times Yjs.
- **Load: Dipper is the slowest, on both machines.** About 9 to 16 times Yjs and over 100 times Loro, which reads its snapshot lazily. 160 ms on the virtual machine and 61 ms on the Mac for a document of 104,852 characters is still short for a person, but it is a real gap and it grows with the document.

The saved forms are not the same thing: Yjs with its default setting drops the text of deleted characters, Loro keeps everything, and Dipper's snapshot keeps deleted text but no history. Dipper sends JSON and the libraries send binary.

### Two smaller findings

- **The docs said about 205 bytes per op. With the replica IDs the pages really use it is more.** The older numbers on this page were measured with replica IDs of 3 characters such as `ann`. The pages make IDs of 12 characters. With those, an op in a JSON list of all ops is about 231 bytes (59,911,928 bytes for 259,778 ops, against 53.2 MB before), one frame with one op is 278.6 bytes, and the snapshot is 2,150,254 bytes, against 1,858,042 with short IDs (16 percent more).
- **Yjs needs the lower client ID on agent 0 to end friendsforever with the recorded text.** With the IDs the other way round it ends with another text. Its two documents were not compared with each other in that case, only with the trace. Dipper and Loro end with the recorded text in both orders. The script therefore fixes the IDs (`packages/yardstick/libraries.ts`).

### Proposed targets for B8

Brief B8 (compact ops) asks this brief for two numbers to reach, each as a multiple of the best library here. Both are a proposal, and Cris decides with the B8 design. Both are estimates of what compact ops in JSON can reach. Neither was measured.

| | Today | Best library here | Proposed target |
| --- | --- | --- | --- |
| Sent to a peer per edit, automerge-paper | 278.6 bytes, 11.4 times Yjs | Yjs, 24.3 bytes | At most 4 times Yjs: about 97 bytes |
| Heap after all edits, automerge-paper | 75.0 MB, 18.8 to 20.5 times Yjs | Yjs, 3.66 to 4.00 MB | At most 3 times Yjs: about 11 to 12 MB |

Why these and not "equal to Yjs": B8 keeps JSON, and the envelope of a Dipper frame alone is 49 bytes, twice a whole Yjs update. Four times Yjs needs the op itself to shrink from about 230 bytes to about 50. For the heap, the text structure alone is about 4.3 to 5.6 MB (sections "What the text of deleted characters costs" and "automerge-paper" above), so 12 MB leaves about 6 MB for the history kept as runs. That the history fits in 6 MB is a guess until B8 is designed. `npm run bench:yardstick` is the check: B8 is done when it prints numbers under both.

### What the B8 design is estimated to reach

Added with the design of B8 (2026-12-23, `docs/DESIGN.md`, "Ops as runs"). Nothing is built, so these are estimates and not measurements. A script that is not in the repo replayed a trace with today's code, wrote each op in the form the design proposes, and counted the bytes of the JSON. No code reads that form yet. Replica ID of 12 characters, as in the rest of this section. Same machine as above.

Sent to a peer, bytes per edit. An edit is one transaction of the trace: one typed or deleted character in automerge-paper, often several in sveltecomponent.

| Form | automerge-paper | Times Yjs (24.3) | sveltecomponent |
| --- | --- | --- | --- |
| Today | 278.6 | 11.4 | 2,062.9 |
| Runs, short names, defaults left out | 134.3 | 5.5 | 172.4 |
| And `algorithm` only in the handshake | 111.3 | 4.6 | 149.4 |
| And an ID of the run's own replica written as a number | 93.9 | 3.9 | 123.0 |
| For scale: also without `pos`. Not proposed | 84.2 | 3.5 | 111.3 |

The log on disk, every op of the trace:

| Form | automerge-paper | Per op | sveltecomponent | Per op |
| --- | --- | --- | --- | --- |
| Today, one line per op | 59.91 MB | 230.6 bytes | 36.94 MB | 217.9 bytes |
| One line per run as it was sent | 17.89 MB | 68.9 bytes | 1.80 MB | 10.6 bytes |
| Runs joined over the whole history, the floor | 1.23 MB | 4.7 bytes | 0.82 MB | 4.8 bytes |

Joined over the whole history, automerge-paper is 13,654 runs for 259,778 ops, 19 ops to a run. sveltecomponent is 10,317 runs for 169,517 ops.

Memory of a tab, automerge-paper: the history as those 13,654 runs took 4.3 MB of heap when parsed from JSON with the replica IDs shared, and 5.4 MB with every ID its own string. The text structure is 5.6 MB ("automerge-paper" above). Together about 10 MB, against 75.0 MB today and 3.66 to 4.00 MB for Yjs: about 2.5 to 2.7 times Yjs.

Reading it:

- **The wire target of 4 times Yjs is met only with all three steps, and only just** (93.9 against 97.2 bytes). Runs alone do not reach it: an edit of one character is one run of one, so on the wire a run saves nothing there. What saves is shorter names and leaving out what the op itself implies.
- **The third step is at its best on this trace.** automerge-paper has one writer, so every ID in an op names the writer's own replica. An op that points at text of another replica, which is every edit next to text from an earlier page load, stays near 111 bytes. Not measured on a trace with several writers.
- **The log is where runs pay.** 3.3 times smaller as sent, and up to 49 times when runs are joined across key presses. The floor joins over the whole history at once. A relay that joins at each cut gets close to it and not all the way, because a run does not cross the point of a snapshot. How close was not estimated.
- **The heap target of 3 times Yjs looks reachable with room to spare, but the 4.3 MB is parsed JSON, not the structure the code will hold.**
- **An op with many parents stays large.** With 100 people typing at one place each op lists about 100 parents (`docs/SYSTEM-DESIGN.md`, 6.10, row 5). The new form writes a parent in 21 bytes where today's takes 35, by arithmetic and not by a run. The count stays.

### Measured: the wire

Added with part 2 of B34, first step (2026-12-22). `npm run bench:yardstick`, same machine, one run. Since protocol version 7 a frame carries runs and only the handshake names the algorithm.

| Sent to a peer, per edit | Before | Now | Estimate above | Yjs | Times Yjs |
| --- | --- | --- | --- | --- | --- |
| automerge-paper, one writer | 278.6 bytes | 93.9 bytes | 93.9 | 24.3 bytes | 3.9 |
| friendsforever, two writers | 289.0 bytes | 96.1 bytes | not estimated | 24.7 bytes | 3.9 |

The wire target of B28, at most 4 times Yjs on automerge-paper, is met. The estimate was exact because the script that made it wrote the same form. The trace with two writers lands 2 bytes higher, not the 111 that "The third step is at its best on this trace" above feared: its writers mostly type next to their own text.

The relay under one long run of ops (`npm run bench:relay`, first table, 500 ops per frame, median of 3, in ms, run in turns on one machine):

| Ops | Before | Now, run 1 | Now, run 2 |
| --- | --- | --- | --- |
| 20,000 | 289 | 162 | 179 |
| 80,000 | 756 | 461 | 522 |
| 320,000 | 3,185 | 2,238 | 2,372 |

A frame of 500 typed characters was 102,936 bytes of JSON and is now 588, so the relay parses far less. It also unpacks and packs now, which costs less than what the smaller frames save here. One sender, one paste.

Not measured: the heap, which part 3 changes (still 75 MB). The log on disk, which the next step changes. A phone or a slow link. Cris's Mac.

### Measured: the log on disk

Added with part 2 of B34, second step (2026-12-22). A line of the log holds a run now. "Before" is the code of the first step, with runs on the wire and one op per line on disk. Both were run one after the other on one machine within one hour (`Intel(R) Xeon(R) Processor @ 2.10GHz`, 4 cores, Node v22.24.0).

**One edit per frame** (`npm run bench:relay -- --edits`): the automerge-paper trace as its writer made it, 259,778 edits of one op each, each frame synced to disk by itself. The replica name has 12 characters, as a page makes them.

| | Log, never cut | Log, cut | Archive | Bytes per op, log and archive | Run |
| --- | --- | --- | --- | --- | --- |
| Before | 63,473 KB | 20,721 KB | 42,752 KB | 250.2 | 43.7 s and 43.4 s |
| Now | 22,689 KB | 7,649 KB | 15,040 KB | 89.4 | 40.1 s and 41.0 s |

2.8 times smaller. "What the B8 design is estimated to reach" above said 230.6 bytes per op today and 68.9 as sent. Both numbers were for the op or the run alone, and left out the `{"seq":n,` and `}` that every line has around it, about 20 bytes. With them the estimate holds: 250.2 and 89.4. Until the cut joins runs (part 4), an edit sent by itself stays one line, so this is what typing costs on disk for now.

**500 ops per frame** (`npm run bench:relay`, "The cut", median of 3, sizes in KB, 1 KB = 1,024 bytes):

| Workload | Log | Run ms before | Run ms now | Log KB before | Log KB now | Open ms before | Open ms now |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Paste, 20,000 ops | whole | 130 | 85 | 4,017 | 22 | 53 | 15 |
| Paste, 20,000 ops | cut | 150 | 111 | 1,939 | 11 | 31 | 8 |
| Paste, 80,000 ops | whole | 433 | 303 | 16,264 | 90 | 287 | 51 |
| Paste, 80,000 ops | cut | 535 | 276 | 8,981 | 50 | 133 | 37 |
| Paste, 320,000 ops | whole | 2,007 | 1,233 | 66,540 | 361 | 1,173 | 239 |
| Paste, 320,000 ops | cut | 1,894 | 1,462 | 28,871 | 156 | 447 | 104 |
| automerge-paper, 259,778 ops | whole | 1,547 | 1,260 | 55,022 | 1,398 | 1,049 | 248 |
| automerge-paper, 259,778 ops | cut | 1,970 | 1,220 | 28,943 | 759 | 576 | 142 |

A frame of 500 pasted characters is one run, so one line of about 600 bytes where it was 500 lines. The snapshot and the base are as before (271 KB and 181 KB for the largest paste), so they are now most of what a relay reads on open: 608 KB for the largest paste, cut, where it was 29,323 KB. Opening is faster because there is less JSON to read. The ops in memory are the same.

The first table of that script, 320,000 pasted ops in frames of 500: 1,512 ms, was 2,342. With no snapshots: 739 ms, was 1,121.

Not measured: Cris's Mac. The memory of the relay, which holds one object per op until part 3. How long it takes to write an old log again under the new header at its first append: it is one read and one synced write of the file. Many writers at once.

### Measured: the history as runs

Added with the first step of part 3 of B34 (2026-12-23): a document keeps the ops it applied as runs (`docs/DESIGN.md`, "Built so far"). Same machine as above. "Before" is the commit this step was built on (`b68fa9e`), checked out beside it, and the two were run in turns, each twice.

`npm run bench:yardstick`, automerge-paper, 259,778 edits by one writer:

| | Before | Now | Yjs | Estimate in the plan |
| --- | --- | --- | --- | --- |
| Heap after all edits, after GC | 75.02 MB | 5.92 MB | 3.69 to 4.00 MB | about 10 MB |
| Times Yjs | 19 to 20 | 1.5 to 1.6 | | 2.5 to 2.7 |
| Heap after loading every op from JSON ("Dipper, op log") | 113.20 MB | 6.80 MB | | not estimated |
| Sent to a peer, per edit | 93.9 bytes | 93.9 bytes | 24.3 bytes | |

**The heap target of B28, at most 3 times Yjs, is met: 1.5 to 1.6 times.** The plan estimated about 10 MB. It counted 4.3 MB for the history, from runs parsed out of JSON. The history as built takes about 1 MB: 13,654 runs, each one small object and one flat piece of text. That is 5.92 MB against the 4.89 MB the same table gives for this document loaded from a snapshot, which has no history. The rest is the text structure, which this step does not touch.

`node --expose-gc packages/core/bench/replay.ts --stores tree`, median of 10 runs after 3 to warm up, then the same again:

| automerge-paper | Before | Now |
| --- | --- | --- |
| Local apply | 383 and 449 ms | 350 and 304 ms |
| Remote apply | 187 and 231 ms | 239 and 191 ms |
| Remote apply, fastest run | 183 and 182 ms | 196 and 188 ms |
| Load (parse JSON op log, apply) | 546 and 574 ms | 576 and 527 ms |
| heapUsed after GC, whole document | 79.3 MB | 6.3 MB |
| heapUsed after GC, store alone | 5.6 MB | 5.6 MB |

| friendsforever, two writers | Before | Now |
| --- | --- | --- |
| Local apply with merging | 126 and 102 ms | 119 and 118 ms |
| Remote apply | 20.7 and 22.0 ms | 24.4 and 24.1 ms |
| Remote apply, fastest run | 18.9 and 20.0 ms | 21.6 and 21.0 ms |
| Load (parse JSON op log, apply) | 74.5 and 70.9 ms | 78.9 and 80.5 ms |
| heapUsed after GC, whole document | 8.3 MB | 1.6 MB |
| heapUsed after GC, store alone | 0.8 MB | 0.8 MB |

Reading it:

- **Memory is the gain.** A document that holds the whole history of automerge-paper takes 6.3 MB where it took 79.3.
- **Taking in the edits of others costs a little more time: 3 to 7 percent on the fastest runs for one writer, 5 to 14 percent for two.** Each applied op is now checked against the run rule and its content kept until the run closes, where it was one push onto a list. With two writers a run closes more often, and closing a run makes an object. On the medians the machine's own spread, 187 against 231 ms for the same code, is larger than the difference. Typing locally shows no cost outside that spread.
- **Two things were found only by measuring, and are fixed in this step.** The numbers below are from before each fix, on the same machine.

| automerge-paper | First build | Text joined once | And no boxed numbers (now) |
| --- | --- | --- | --- |
| Heap after all edits (yardstick) | 10.11 MB | 5.92 MB | 5.92 MB |
| heapUsed, whole document (replay) | 11.5 MB | 7.5 MB | 6.3 MB |
| heapUsed, store alone (replay) | 6.6 MB | 6.6 MB | 5.6 MB |
| Remote apply, median (replay) | 321 and 359 ms | 228 and 302 ms | 239 and 191 ms |

  The yardstick's heap did not move with the second fix because its document makes every edit itself and never unpacks a run.

  1. The first build added each character of a run to a string. The engine keeps such a string as a chain of pieces, 32 bytes a character, and makes a short-lived object per character. Joining the characters once, when the run closes, halved the heap.
  2. "Store alone" read 6.6 MB where the same store with the same content had read 5.6. The content was checked to be the same byte for byte. The cause was one line in `opsOfRun`, there since part 1: a Backspace run's first target was written as `seq + 0 * -1`. That product is -0, the engine keeps -0 as a boxed number, and after one boxed number has been stored in the `seq` of an ID, the engine boxes that field in every ID it makes, 16 bytes each. No value was wrong. Everything that held IDs got larger and slower, the text structure included. A page reaches that line since the wire step, each time it receives a Backspace run. `whole-numbers.test.ts` now asks the engine directly.
- **Not measured:** a browser tab. These are Node numbers, same engine as Chrome, other allocator settings. Cris's Mac. A document with many writers typing at the same moment, where almost every op is a run of its own and the history is one small object per op again.

### Measured: the relay's copy as runs

Added with the second step of part 3 of B34 (2026-12-23): a store holds the ops of its log in memory as runs (`docs/DESIGN.md`, "Built so far"). Same machine. "Before" is the commit from before part 3 (`b68fa9e`), checked out beside it. The two were run in turns, three times each.

Memory of an open log. A script that is not in the repo wrote automerge-paper, 259,778 ops, to a file store in frames of 500, opened it in a new process and measured the heap after GC, before and after the open:

| | Before | Now |
| --- | --- | --- |
| Heap held by the open log | 90.19 MB | 2.68 MB |
| Time to open the store | 146 to 175 ms | 81 to 100 ms |
| `readFrom(0)`, every op, after a few calls | 1 ms | 84 to 147 ms |
| `readFrom`, the last 1,000 ops | 0.02 ms | 0.7 ms |

`npm run bench:relay`, first table, 500 ops per frame, ms for the run, three runs each:

| ops | Before | Now |
| --- | --- | --- |
| 20,000 | 71, 53, 58 | 58, 52, 68 |
| 80,000 | 234, 153, 150 | 165, 140, 168 |
| 320,000 | 864, 757, 974 | 1,052, 1,014, 999 |
| 320,000, no snapshots | 278, 350, 308 | 163, 196, 260 |

Second table, the same three runs:

| workload | log | Run ms, before | Run ms, now | Open ms, before | Open ms, now |
| --- | --- | --- | --- | --- | --- |
| paste, 320,000 ops | whole | 944, 726, 995 | 834, 789, 720 | 198, 159, 199 | 90, 98, 103 |
| paste, 320,000 ops | cut | 849, 863, 866 | 769, 900, 946 | 97, 98, 124 | 50, 63, 62 |
| automerge-paper | whole | 970, 1,012, 957 | 652, 676, 663 | 227, 156, 220 | 126, 108, 142 |
| automerge-paper | cut | 657, 1,091, 1,024 | 890, 669, 821 | 86, 152, 145 | 111, 75, 103 |

The sizes on disk are the same as before to the kilobyte: this step changes no file.

Reading it:

- **Memory is the gain: 34 times less for an open log.** The relay keeps the log of every open document in memory, so this is per document.
- **Opening is about twice as fast.** The benchmark opens with a client that already holds every op. Before, the relay looked at each op of the log to find none to send. Now it looks at each run.
- **The large paste with snapshots is about 17 percent slower in the first table** (medians 1,014 against 864 ms) **and not slower in the second**, which runs the same paste with other options. Why the two differ was not found. What is known: without snapshots the run got faster, and each snapshot now makes the ops since the last one anew, 0.3 to 0.6 millionths of a second an op, where it had them ready.
- **Reading the whole log back is the price:** 84 to 147 ms for 259,778 ops, since each op is made from its run. The relay does that only for a `welcome` with no snapshot to build on.
- Two things were found by measuring and fixed before this was written. With no bound on a run, the first table read 1,067 to 1,273 ms for the 320,000 ops: a paste of 320,000 characters was one run in memory, and every snapshot read all of it. Runs in memory now hold at most 4,096 ops. And a client that came back made the relay unpack every op of the log to send none, which made opening take 298 to 390 ms, twice what it took before, until the relay picked by run.
- Unpacking with a plain loop takes 21 to 22 ms for the 259,778 ops of automerge-paper, against 36 to 49 ms through the generator it replaced (medians of 25 runs in one process, twice).
- **Not measured:** many documents open at once. A relay under many writers. Cris's Mac.

### Measured: the cut packs the log

Added with part 4 of B34 (2026-12-23). When a cut writes the log again, it writes the runs the store holds in memory, which are joined across frames. "Before" is the step before, the relay's copy as runs. Same machine as above, Node v22.24.0.

**One edit per frame** (`npm run bench:relay -- --edits`): the automerge-paper trace, 259,778 edits of one op each, each frame synced to disk by itself.

| | Log, never cut | Log, cut | Archive | Bytes per op, log and archive |
| --- | --- | --- | --- | --- |
| Before runs (part 2, first step) | 63,473 KB | 20,721 KB | 42,752 KB | 250.2 |
| Before | 22,689 KB | 7,649 KB | 15,040 KB | 89.4 |
| Now | 22,689 KB | 620 KB | 956 KB | 6.2 |

- **14 times smaller than the step before, 40 times smaller than before runs.** Measured twice, with the same sizes. The run took 29.9 and 32.1 s, nearly all of it the sync of each frame.
- **Against the estimate.** "What the B8 design is estimated to reach" gave 4.7 bytes per op as the floor, with runs joined over the whole history at once (1.23 MB). The plan said "toward 5". Measured: 6.2 bytes per op, 1,576 KB. The difference is what the design named: a relay joins at each cut, not over the whole history, and no line crosses a snapshot.
- **A log that is never cut stays at 89.4.** Only a cut packs. The relay cuts by default.

**500 ops per frame** (`npm run bench:relay`, 3 rounds of the whole script, before and now in turns, each cell is the script's median of 3):

| Workload | Log | Run ms, before | Run ms, now | Log KB, before | Log KB, now | Archive KB, before | Archive KB, now | Open ms, before | Open ms, now |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Paste, 320,000 ops | cut | 1,261, 1,039, 1,317 | 1,141, 958, 1,212 | 156 | 144 | 206 | 184 | 70, 57, 69 | 62, 65, 81 |
| automerge-paper | cut | 1,000, 902, 921 | 860, 807, 733 | 759 | 750 | 638 | 621 | 84, 100, 106 | 86, 104, 82 |

The rows for a log that is never cut have the same sizes as before (361 and 1,398 KB). The first table of the script, 320,000 pasted ops: 866, 851 and 1,039 ms before, 787, 1,034 and 1,061 ms now.

- **Little to gain at 500 ops per frame:** a frame is already one run or a few. The gain is for typing, where a frame is one key press.
- **No difference in time that this machine can show.**
- **A build that was dropped:** unpacking every held op and packing it again at a cut gave the same sizes to within 1 KB (143 and 181 KB for the paste), and the automerge-paper run with cuts took 976, 875 and 870 ms against 728, 792 and 753 ms before.

Not measured: Cris's Mac. How long one cut takes by itself. A document with many writers, where runs stay short and packing gains less.

### Snapshot by bytes, measured again

Added 2026-12-23, after B34. "Snapshot by bytes (B9)" above found the rule by bytes 1.4 to 10.2 times slower than today's rule and named smaller ops as what could change that. Same command, run twice:

```
node packages/server/bench/bulk.ts --rounds 3 --factors 2,4,8
```

| Document | Rule | Run ms, two runs | Snapshots | Last snapshot | Log after it | Log after, in snapshots |
| --- | --- | --- | --- | --- | --- | --- |
| Paste | no snapshots | 204, 183 | 0 | | 361 KB | |
| Paste | by ops (today) | 1,218, 1,134 | 14 | 271 KB | 46 KB | 0.2 |
| Paste | by bytes, k = 2 | 837, 762 | 6 | 224 KB | 95 KB | 0.4 |
| Paste | by bytes, k = 4 | 507, 500 | 4 | 117 KB | 203 KB | 1.7 |
| Paste | by bytes, k = 8 | 582, 350 | 3 | 81 KB | 240 KB | 3.0 |
| automerge-paper | no snapshots | 249, 292 | 0 | | 1,398 KB | |
| automerge-paper | by ops (today) | 1,113, 933 | 13 | 1,218 KB | 490 KB | 0.4 |
| automerge-paper | by bytes, k = 2 | 654, 873 | 5 | 1,408 KB | 320 KB | 0.2 |
| automerge-paper | by bytes, k = 4 | 759, 822 | 4 | 1,749 KB | 70 KB | 0.04 |
| automerge-paper | by bytes, k = 8 | 497, 501 | 3 | 824 KB | 793 KB | 1.0 |

- **The rule by bytes is no longer slower.** It takes 3 to 6 snapshots where today's rule takes 13 or 14. Before B34 it took 19 to 207. Every run under it was faster than the run under today's rule next to it.
- **Today's rule now does what the rule by bytes was built for.** The log after the last snapshot ends at 0.2 and 0.4 times that snapshot under today's rule. It was 35.6 and 13.1 times. The reason is the size of a logged op in this benchmark: about 215 bytes then, 1.2 bytes for the paste and 5.5 for automerge-paper now.
- **The rule by bytes now has a cost of its own, which was not measured.** It bounds bytes, not ops. Under k = 4 the last snapshot of the paste is 117 KB of the 271 KB the document ends at, so by that size more than half of the 320,000 ops come after it. A relay that opens the document, or a client that joins, applies them one by one. That number of ops was read from the snapshot's size and not counted, and the time to open under the rule was not measured.
- **Recommendation:** leave the rule off. What it was for is met without it, and with small ops it trades fewer snapshots for a slower open. The choice is with Cris (`docs/DESIGN.md`, "Snapshot by bytes, measured and left off").

What this does not show: one edit per frame under each rule. There an appended line takes 89 bytes per op until the next cut, so the log after a snapshot is larger in bytes than in this table. One machine, one sender, no sockets.

### Measured: a snapshot in parts, step 1 (the core)

Added with B29, step 1 (2026-12-23). `Intel(R) Xeon(R) Processor @ 2.10GHz`, 4 cores, a virtual machine, Node v22.24.0.

**A document made by a script** (`packages/core/bench/generated.ts`, seed 1): one writer types bursts of 1 to 40 characters and deletes bursts of 1 to 33, each at a random place. 200,000 characters of text, 1,052,994 ops, 58,290 runs in the snapshot. The snapshot as JSON: 10,281,563 bytes, 51.4 bytes per character of text. A one-off script, three runs each:

| Step | qa | Now |
| --- | --- | --- |
| `JSON.parse` of the snapshot | 53 to 62 ms | 43 to 58 ms, not changed by this step |
| `assertSnapshotShape` | 49 to 73 ms | 15 to 23 ms |
| `loadSnapshot`, which checks too | 450 to 593 ms | 317 to 419 ms |
| `text()` | 67 to 79 ms | 3 to 9 ms |

- The check no longer sorts every run at the end. It keeps a set of seqs per agent as bits.
- `text()` joins one string per run. It made one object per character.
- The load itself, one item at a time into the store, is what is left: about 0.5 millionths of a second an item.

**A correction to "Measured: the history as runs".** That section gave 5.92 MB of heap for automerge-paper after all edits, and qa measures 6.04 MB the same way (0.12 MB came with the relay's copy as runs, which gave every list of runs an index). Both numbers hold only after the text was read once: the benchmark compares the text with the trace before it measures, and reading the text item by item made V8 turn each run's text into one piece. A document that nobody read held 7.10 MB. Found here, because the new `text()` does not have that side effect. The tree store now keeps a run's text in one piece itself:

| automerge-paper, Dipper (`npm run bench:yardstick`) | qa, text read before the measurement | This branch before the fix in the store | Now |
| --- | --- | --- | --- |
| Heap after all edits | 6.04 MB | 7.10 MB | 5.99 MB |
| Heap after load | 4.89 MB | not measured | 4.93 MB |

friendsforever, heap after load: 1.23 MB now, 1.07 MB on qa after a read. A loaded run keeps a chain of up to 15 pieces until it grows again or is read.

Typing the whole automerge-paper trace into a document (a one-off script, 10 measured runs a process, three processes each in turns): medians 316, 342 and 408 ms now, 336, 342 and 359 ms on qa. The runs spread more than the two differ.

Not measured: a browser tab. Cris's Mac. The memory of a document under many writers.

### Measured: a snapshot in parts, step 2 (the relay and the page)

Added with B29, step 2 (2026-12-23). Same machine and Node. A one-off script, not in the repo: a real `Relay` over the memory store holds the generated document of 200,000 characters (1,052,994 ops, 58,290 runs), its writer leaves so a snapshot is saved, and a real `SyncClient` joins with nothing. Frames go from one to the other in memory, one at a time, and every step on each side is timed. Three runs each, in turns. Step 3 turns this into a benchmark in the repo, with 1,000,000 characters.

| A join with nothing | One frame (`welcomePartBytes: Infinity`) | In parts (the default, 256 KiB) |
| --- | --- | --- |
| Frames to the client | 1 | 45: the welcome and 44 parts |
| Bytes to the client | 10,281,691 | 10,283,717 |
| Largest frame | 10,281,691 bytes | 239,482 bytes |
| Longest step in the client | 655 to 733 ms | 29 to 44 ms |
| All steps in the client together | 655 to 733 ms | 627 to 714 ms |
| Relay, the document open: the `hello` step | 66 to 71 ms | 5 to 6 ms |
| Relay, the document open: each later step | none | about 1 ms, 43 of them |
| Relay, the document closed: the `hello` step | 423 to 528 ms | 365 to 475 ms |

- The work in the client is the same in sum. It comes in 45 steps, and the page can draw between them.
- A step of the client here is: parse the frame, check its runs, put them into the new document. The last step also lets the document on screen take the new one over.
- The `hello` to a closed document is long with or without parts: the relay reads the whole log to open it. That is not part of this brief.

Not measured in this step: 1,000,000 characters (step 3). A browser tab: the times are from Node, with no editor on the page. A real network. Cris's Mac.

### Measured: a snapshot in parts, step 3 (1,000,000 characters)

Added with B29, step 3 (2026-12-23). Run with `npm run bench:join -- --chars 1000000` (`packages/server/bench/join.ts`). Same machine and Node. The target is NFR24: 1,000,000 characters with a history of about 5,000,000 ops, usable in under 2 s.

**What the script does.** A relay with the real file store holds a document made by a script (`packages/core/bench/generated.ts`, seed 1): 1,000,000 characters, 5,206,066 ops. The writer leaves, comes back, types one word and leaves again, so the document is on disk as any document is that was in use for a while: a snapshot, and a log that was cut. Then a real sync client joins with nothing. It is bound to a CodeMirror editor state, with no view and no browser. Frames go from the relay to the client in memory, one at a time, and every step on each side is timed. Each round makes a new relay and joins twice: once while the document is closed at the relay, once while it is open. "One frame" is the relay with parts switched off, which is how every version before protocol 8 sent a snapshot.

On disk: snapshot 51,917,659 bytes, base 51,917,317 bytes, archive 51,649,157 bytes, log 201 bytes.

Two runs of the script, three rounds each. The machine was busier during the first.

| A join with nothing | One frame, run 1 | One frame, run 2 | In parts, run 1 | In parts, run 2 |
| --- | --- | --- | --- | --- |
| Frames to the client | 1 | 1 | 215 | 215 |
| Bytes to the client | 51,917,709 | 51,917,709 | 51,927,670 | 51,927,670 |
| Largest frame, bytes | 51,917,709 | 51,917,709 | 244,597 | 244,597 |
| Client: longest step | 3,180 to 3,741 ms | 2,754 to 2,895 ms | 47 to 58 ms | 42 to 47 ms |
| Client: all steps together | 3,180 to 3,741 ms | 2,754 to 2,895 ms | 3,009 to 3,429 ms | 2,622 to 3,021 ms |
| Relay, document open: the hello step | 223 to 278 ms | 189 to 222 ms | 12 to 19 ms | 12 to 20 ms |
| Relay, document open: longest later step | none | none | 1.5 to 2.7 ms | 1.6 to 2.3 ms |
| Relay, document closed: the hello step | 1,473 to 1,566 ms | 1,231 to 1,411 ms | 1,296 to 1,499 ms | 1,093 to 1,245 ms |
| Client and relay together, document open | 3,403 to 4,020 ms | 2,971 to 3,103 ms | 3,226 to 3,688 ms | 2,806 to 3,245 ms |
| Client and relay together, document closed | 4,389 to 5,338 ms | 4,109 to 4,273 ms | 4,652 to 4,885 ms | 4,128 to 4,932 ms |

The longest step of the client in parts over all six joins of a run, closed and open: 66 ms in run 1, 54 ms in run 2.

What the table says:

- **The freeze is gone.** In one frame the page did nothing else for about 3 seconds. In parts its longest step is 42 to 58 ms.
- **The brief's 50 ms is not met on every join here.** The longest step is the last one in each join of run 2 (42 to 47 ms): the last part, the ops, the take over, and the editor state gets 1,000,000 characters in one transaction. That last step cannot be cut with this design. In run 1 one join had a step of 66 ms.
- **NFR24 is not met on this machine.** The client alone works for 2.6 to 3.4 s, and the relay needs 1.1 to 1.5 s more when it has to open the document first. Parts do not shorten the work. They cut it into steps.
- **Where the client's time goes** (a one-off script on the same snapshot, three runs): `JSON.parse` 403 to 518 ms, the check 77 to 105 ms, and putting the items into the store 3,045 to 3,413 ms with the check. The store takes the items one at a time, about 3,100,000 of them, live and deleted. That is the next thing to make faster.
- **The join message is 51.9 bytes per character of text.** This document has about two deleted characters for each one that is left, in 288,909 runs, and a deleted character still costs its text and its place. For automerge-paper the snapshot is 20.5 bytes per character, where Yjs saves that document in 3.0 ("Yardsticks" above). A smaller snapshot form would cut the parse and the transfer. It is a change of a stored format and is not built.
- **The relay is free between parts.** With the document open it answers a `hello` in 12 to 20 ms and then sends a part every step of about 2 ms. In one frame the `hello` step took 189 to 278 ms, in which no other client is served.

The same script with 200,000 characters (1,052,994 ops, the default, `npm run bench:join`), one run of three rounds:

| A join with nothing | One frame | In parts |
| --- | --- | --- |
| Frames to the client | 1 | 45 |
| Largest frame, bytes | 10,281,863 | 239,482 |
| Client: longest step | 493 to 594 ms | 15 to 20 ms |
| Client: the last step, where the editor gets the text | 493 to 594 ms | 8 to 9 ms |
| Client: all steps together | 493 to 594 ms | 483 to 593 ms |
| Relay, document open: the hello step | 31 to 38 ms | 3 to 8 ms |
| Relay, document closed: the hello step | 231 to 271 ms | 181 to 233 ms |

Not measured: a browser tab. In a tab the editor also draws, and the page shares the thread with it. A real network: 52 MB take their time on any link, and this script moves them in memory. Cris's Mac. A document made by many writers, whose runs are shorter.

### Measured: a load by runs

Added on 2026-12-23, after B29. Same machine and Node. "Before" is the branch of B29, step 3. "Now" has `ItemStore.append`: a load hands the store whole stretches of a snapshot run, where it handed over one item at a time (`docs/DESIGN.md`, "A load by runs").

**Loading a snapshot that is already parsed** (a one-off script, `Doc.loadSnapshot`, which checks too; three runs in one process, the first includes the warm up of the engine):

| The made up document | Before | Now |
| --- | --- | --- |
| 200,000 characters, 626,497 items in 58,290 runs | 424 to 547 ms | 86 to 193 ms |
| 1,000,000 characters, 3,103,033 items in 288,909 runs | 2,655 to 3,017 ms | 483 to 518 ms |

`JSON.parse` of the 1,000,000 character snapshot takes 354 to 488 ms and the check alone 68 to 117 ms, before and now. So parsing is now about as long as loading.

**The comparison benchmark** (`npm run bench:yardstick`, Dipper only, 2 runs to warm up and 5 measured, three times each in turns; median and range of the three medians):

| | Before | Now |
| --- | --- | --- |
| automerge-paper: load from the saved form | 99.3 to 107.9 ms | 24.0 to 29.1 ms |
| automerge-paper: heap after load, after GC | 5.06 to 5.07 MB | 4.69 to 4.71 MB |
| automerge-paper: heap after all edits, after GC | 5.98 to 5.99 MB | 5.99 MB |
| automerge-paper: apply all edits | 348.9 to 387.2 ms | 342.5 to 399.1 ms |
| friendsforever: load from the saved form, one run | 17.1 ms | 6.7 ms |
| friendsforever: heap after load, one run | 1.24 MB | 1.00 MB |

Yjs loads automerge-paper in 13.2 ms and holds 3.00 MB after load ("Yardsticks" above, measured on 2026-12-22). Dipper was 12 times slower to load when that table was made. It is now about twice as slow, with JSON where Yjs has a binary form. Typing is not touched by this change, and the numbers show none.

**A join to 1,000,000 characters** (`npm run bench:join -- --chars 1000000`, three rounds; "before" is run 2 of "Measured: a snapshot in parts, step 3"):

| A join with nothing, in parts | Before | Now |
| --- | --- | --- |
| Client: longest step | 42 to 47 ms | 34 to 42 ms |
| Client: all steps together | 2,622 to 3,021 ms | 896 to 1,051 ms |
| Relay, document open: the hello step | 12 to 20 ms | 12 to 21 ms |
| Relay, document closed: the hello step | 1,093 to 1,245 ms | 1,211 to 1,360 ms |
| Client and relay together, document open | 2,806 to 3,245 ms | 1,099 to 1,301 ms |
| Client and relay together, document closed | 4,128 to 4,932 ms | 2,231 to 2,496 ms |
| Longest step of the client over all six joins | 54 ms | 44 ms |

| A join with nothing, in one frame | Before | Now |
| --- | --- | --- |
| Client: the one step | 2,754 to 2,895 ms | 856 to 1,082 ms |

And with 200,000 characters (`npm run bench:join`): all steps of the client together 131 to 190 ms, was 483 to 593 ms. The longest step 7 to 9 ms, was 15 to 20 ms.

Against NFR24 (1,000,000 characters, usable in under 2 s), on this machine:

- **Met when the document is open at the relay:** 1.1 to 1.3 s from the `hello` to the whole text in the editor, with no step of the page over 44 ms in this run.
- **Not met when the relay has to open the document first:** 2.2 to 2.5 s. The relay reads and checks 104 MB of JSON, the snapshot and the base, before it answers.
- A run before the last small change (the text of a load is built only for a listener) had one join with a step of 58 ms. So the 50 ms of the brief is close, and not safe, on this machine.

Not measured: a browser tab, a real network, Cris's Mac, a document by many writers.

## The copy in the browser

Added with brief B20 (2026-12-23). Run with `npm run e2e:latency` (`e2e/local-copy.latency.ts`). A page opens automerge-paper (104,852 characters, 182,315 items) from the relay and saves its copy. Then it opens again with every connection refused. Chromium 160 on an Apple M5 with 10 cores, 5 runs each. The second column has the processor slowed 4 times by the browser's developer tools, as a stand-in for a phone. The copy takes 2.5 million characters.

| One step, in which the page can do nothing else | Full speed, median (max) | 4 times slower, median (max) |
| --- | --- | --- |
| Make the snapshot | 13.1 ms (24.7) | 33.8 ms (36.0) |
| Write it out as JSON | 3.2 ms (4.1) | 13.1 ms (14.7) |
| Hand it to the storage | 0.7 ms (0.9) | 2.3 ms (3.0) |
| From the start of the load to the text, no relay | 62 ms (94) | 151 ms (178) |

The first version made the snapshot and the JSON in one step: 31.4 ms (34.9) at full speed and 46.3 ms (50.9) slowed. A frame is 16.7 ms. The save is now two steps, each in an idle moment. Making the snapshot can still take longer than one frame, at most once every 30 seconds and only after 2 seconds with no change.

Not measured: a real phone, Safari, and a press of a key that falls into the longest step.

## What these numbers do not show

- One machine, one Node version, one process, a shared virtual machine. The min and max columns show the noise that was seen. No statistics beyond median, min and max were computed.
- Totals, not latency. A replay of 259,778 edits in 357 ms averages 1.4 microseconds per edit, but the slowest single edit was not measured.
- No concurrency stress. automerge-paper has one author. friendsforever has two, but no concurrent inserts at one position. The cost of the ordering when many concurrent items sit in the same gap is not measured by either trace.
- ASCII only. None of the three traces contains a character above U+FFFF, so the code path for runs that hold surrogate pairs is tested but not benchmarked.
- No network, no disk, no browser. Load is parsing a string that is already in memory.
- `heapUsed` is the JavaScript heap after collection. It is not the process's resident memory and excludes memory outside the heap.
- Only FugueMax was benchmarked. RGA was not.
- Load replays the whole op log. A snapshot format would load faster and is not built.
