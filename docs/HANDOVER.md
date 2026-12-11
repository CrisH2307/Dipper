# Handover: state of the work on 2026-12-11

Written on 2026-12-11 at about 19:45 UTC. It is for whoever picks up the work next, with no other context. Every
state below was read from the repo and from GitHub at that time. Where something was not checked, it says so.

Read `AGENTS.md` first. Its rules hold for every change. The plan is `docs/PLAN.md`, the reasons for each design
choice are in `docs/DESIGN.md`, the record of each piece of work is `docs/PROGRESS.md`, and the measured numbers are
in `docs/BENCHMARKS.md`.

## Branches

| Branch | State |
| --- | --- |
| `main` | `8c524fb`. Only the pull request template. Nothing was released. No PR from `qa` to `main` exists. |
| `qa` | `01fffb9`. Milestones M1 to M6 and the README are merged here (PRs 2 to 8). CI on `qa` was green after the merge. |
| Open work | Seven branches, one PR each, stacked. See the next table. |

Nothing is left only on one machine: every branch below is pushed and its working tree was clean.

## Open pull requests

All seven target `qa`. Each branch contains the one above it, so they are meant to be merged in this order, top to
bottom, with a merge commit. Cris merges them. Nobody else does.

| PR | Branch | Head | What it does | CI on the head |
| --- | --- | --- | --- | --- |
| 9 | `test/browser-e2e` | `759ec1f` | Playwright tests of the pages in headless Chromium (7 tests) and a recorded walkthrough. | green |
| 10 | `refactor/remove-redundant-code` | `c37c108` | Removes the little code that was repeated. Fixes two faults found on the way. | green |
| 11 | `perf/causal-buffer` | `4352324` | Indexes the buffer of ops that wait for their causes. Out of order delivery becomes linear. | green |
| 12 | `perf/editor-positions` | `3fca406` | The editor binding skips its position scan when the text has no emoji. | green |
| 13 | `test/browser-coverage` | `be490fb` | 12 browser tests: dropped connection, clipboard, large paste, undo keys. Both editors now ignore the undo keys. | green |
| 14 | `perf/relay-snapshots` | `0bbef58` | The relay takes snapshots less often as the document grows. | green |
| 15 | `docs/handover` | this file | Adds this file only. | see the PR |

"Green" means the jobs `test`, `fuzz`, `e2e` and `pr-rules` ended in success on that commit, read on 2026-12-11.
The Greptile check reports neutral on every PR and GitGuardian reports success. All six were mergeable without
conflict at that time.

The walkthrough video of PR 9 is kept as a CI artifact for 30 days. Cris watched it and said it looks good.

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

On the head of PR 14: `npm run typecheck` passes, `npm test` runs 38 files and 515 tests and all pass, and the fuzzer
passes in CI. The honest summary of the cleanup: little of the code was redundant. The larger gains came from three
slow paths that the benchmarks showed.

## Where the work stopped

The work stopped in the middle of one question. Nothing is half written in the code.

The large paste test (129,999 characters, two tabs, in CI) prints two times. On PR 13: at the relay and back after
10,404 ms, end drawn in the other tab after 10,479 ms. On PR 14: at the relay and back after 6,011 ms, end drawn in
the other tab after 12,922 ms. So the way through the relay got faster, and the second tab finished later. This is
one CI run each on a shared runner. The cause is not known.

What was read in the code, but not measured: `packages/client/src/binding.ts` sends one editor change per remote op,
so 130,000 ops are 130,000 changes. `packages/client/src/offline-queue.ts` writes every local op to IndexedDB. Either
one may be the slow part. Neither was profiled.

This result is in the text of PR 14. It is not yet in `docs/PROGRESS.md`.

## What is left, in order

1. Cris merges PRs 9 to 15 into `qa`, in order.
2. Measure the two tabs during the large paste, each on its own: the sender (IndexedDB writes) and the receiver (one
   editor change per op). Then group remote ops into one editor change per batch or per frame, and group the
   IndexedDB writes. Show before and after from CI, and add a client benchmark if one can be run without a browser.
3. Record the PR 14 browser numbers and the result of step 2 in `docs/PROGRESS.md`.
4. Emoji texts in the editor binding: keep a sorted list of the pair positions, so a text with emoji is as fast as one
   without. It is described in `docs/DESIGN.md` and not built.
5. A snapshot that cannot be saved (full disk) is rebuilt with every batch of ops. Add a wait before the next try.
6. A link that goes silent without closing: the sync client has no timer that notices it. Add one and test it.
7. Optional: Firefox and WebKit projects for the browser tests. A compact op format for the log and the wire.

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
npm test                  # unit and property tests (515 on the head of PR 14)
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
