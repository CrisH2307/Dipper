# Handover: state of the work on 2026-12-13

Written on 2026-12-11 at about 19:25 UTC and brought up to date on 2026-12-13. It is for whoever picks up the work
next, with no other context. Every state below was read from the repo and from GitHub. Where something was not
checked, it says so.

Read `AGENTS.md` first. Its rules hold for every change. The plan is `docs/PLAN.md`, the reasons for each design
choice are in `docs/DESIGN.md`, the record of each piece of work is `docs/PROGRESS.md`, and the measured numbers are
in `docs/BENCHMARKS.md`.

## Branches

| Branch | State |
| --- | --- |
| `main` | `8c524fb`. Only the pull request template. Nothing was released. No PR from `qa` to `main` exists. |
| `qa` | `06104ec` on 2026-12-13. Milestones M1 to M6, the README and PRs 9 to 15 are merged here. CI on `qa` was green after the last merge. |
| Open work | PR 16, `perf/batch-remote-ops`: the editor redraws once per message. See "Where the work stands". On top of it, the PR from `perf/textarea-one-write`: the textarea editor writes its value once per message. |

## Merged pull requests

Cris merged PRs 9 to 15 into `qa` on 2026-12-12, in this order. Cris merges every PR. Nobody else does.

| PR | Branch | What it does |
| --- | --- | --- |
| 9 | `test/browser-e2e` | Playwright tests of the pages in headless Chromium (7 tests) and a recorded walkthrough. |
| 10 | `refactor/remove-redundant-code` | Removes the little code that was repeated. Fixes two faults found on the way. |
| 11 | `perf/causal-buffer` | Indexes the buffer of ops that wait for their causes. Out of order delivery becomes linear. |
| 12 | `perf/editor-positions` | The editor binding skips its position scan when the text has no emoji. |
| 13 | `test/browser-coverage` | 12 browser tests: dropped connection, clipboard, large paste, undo keys. Both editors now ignore the undo keys. |
| 14 | `perf/relay-snapshots` | The relay takes snapshots less often as the document grows. |
| 15 | `docs/handover` | Added this file. |

The walkthrough video of PR 9 was kept as a CI artifact for 30 days. Cris watched it and said it looks good.

## What the cleanup and the speed work did

Cris asked for this order: remove redundant code, then measure and make it fast, then widen the tests and keep the
docs true. The numbers are from one machine. The full tables and how each was run are in `docs/BENCHMARKS.md`.

| PR | Measured | Before | After | Command |
| --- | --- | --- | --- | --- |
| 10 | Repeated code | A scan found 8 small repeated blocks. They are gone. Two real faults were fixed: a paste above about 120,000 characters threw, and the pending count was stale after a reload with restored offline ops. | 497 tests pass | `npm test` |
| 11 | 80,000 ops delivered in reverse order | 43,875 ms (one run) | 194 ms (median) | `npm run bench:order` |
| 12 | 2,000 remote ops into a 400,000 character text with no emoji | 2,993 ms | 13 ms | `npm run bench:editor` |
| 12 | The same with one emoji in the text | unchanged, still scans | unchanged | `npm run bench:editor` |
| 14 | Relay, one run of 320,000 ops, snapshots on | 28,385 ms | 1,975 ms | `npm run bench:relay` |
| 14 | Relay, one run of 80,000 ops | 1,677 ms | 389 ms | `npm run bench:relay` |
| 14 | First join with nothing after 320,000 ops | 1 ms | 308 ms | `npm run bench:relay` |

On the head of PR 14, before it was merged: `npm run typecheck` passes, `npm test` runs 38 files and 515 tests and all pass, and the fuzzer
passes in CI. The honest summary of the cleanup: little of the code was redundant. The larger gains came from three
slow paths that the benchmarks showed.

## Where the work stands

The question the first version of this note stopped at is answered. After PR 14 the large paste (129,999
characters, two tabs, in CI) passed the relay in about 6 s, and the second tab showed its end 3.7 to 6.9 s later
(three CI runs). The second tab gave the editor one transaction per op, so it redrew 130,000 times. PR 16 gives the
editor one transaction per call on the `Doc`, which is one per message of up to 500 ops. The record with the numbers
is in `docs/PROGRESS.md`, "One redraw per message".

One guess in the first version of this note was wrong: the offline queue does not write to IndexedDB once per op. It
already stores all ops of one tick with one call. The sender was not changed.

## What is left, in order

1. Cris merges PR 16 into `qa`, then the PR from `perf/textarea-one-write`, which is built on top of it.
2. Emoji texts in the editor binding: keep a sorted list of the pair positions, so a text with emoji is as fast as one
   without. It is described in `docs/DESIGN.md` and not built. A paste of 130,000 characters into a text with one
   emoji takes 22 s in the benchmark.
3. A snapshot that cannot be saved (full disk) is rebuilt with every batch of ops. Add a wait before the next try.
4. A link that goes silent without closing: the sync client has no timer that notices it. Add one and test it.
5. Optional: Firefox and WebKit projects for the browser tests. A compact op format for the log and the wire.

Not to be started unless Cris asks: the eg-walker stretch goal, a real undo feature, the release PR from `qa` to
`main`, an architecture write-up, a demo GIF, any new research track, any new dependency.

## Not verified

- Browser tests ran only in headless Chromium, and only in CI. They were never run on a local machine.
- Nobody is known to have tried the pages by hand in a browser.
- The walkthrough video was recorded in CI. Only Cris has watched it.
- The dropped connection test was not checked by breaking the retry code.
- The tightened undo test was never run against code without the fix. An earlier CI run showed the fault it guards.
- The relay with no snapshots at all takes about 250,000 ops per second here. Where that time goes was not profiled.
- All benchmark numbers are from one machine. The browser paste times are one sample per CI run.

## Commands

Node 22.18 or newer.

```bash
npm ci                    # install
npm run typecheck         # all packages and the browser tests
npm test                  # unit and property tests (529 with both open PRs)
npm run fuzz              # convergence fuzzer, 10,000 seeded runs per ordering
npm run bench             # editing traces, about 13 minutes
npm run bench:order       # ops delivered out of order
npm run bench:editor      # editor binding on a large document
npm run bench:relay       # relay under one long run of ops
npm run dev               # relay on port 8787 plus the client pages, for two tabs
npm run build:client      # production build of the pages
npx playwright install chromium   # once per machine, before the next two
npm run e2e               # 12 browser tests
npm run walkthrough       # the recorded walkthrough
```

Before a push, the same check that CI runs on commits and added lines:

```bash
BASE_SHA=$(git merge-base origin/qa HEAD) HEAD_SHA=$(git rev-parse HEAD) node scripts/pr-rules.mjs
```

The relay reads `PORT` (default 8787) and `DATA_DIR` (default `data`). The pages read `?doc=`, `?algorithm=`,
`?relay=` and `?editor=` from the address.

## Rules that are easy to miss

- Research, plan, implement. One small PR into `qa` per piece of work, with the test output in the PR.
- Small commits, one logical change each, authored and committed as Cris (see `AGENTS.md` for the exact lines).
- Dependencies Cris has approved: CodeMirror 6, fast-check, ws, vite, Playwright. Any other needs his yes first.
- No CRDT, OT or sync library.
- When a choice is open, list the options with trade-offs and a recommendation in `docs/DESIGN.md`, then go on with
  the recommendation unless it is hard to undo.
- State only what was checked. Say what was not.
