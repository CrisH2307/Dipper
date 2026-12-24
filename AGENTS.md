# Rules for coding agents in this repo

Dipper is a collaborative text editor built on a text CRDT written from scratch, in TypeScript. No Yjs, Automerge or
any other CRDT library. The repo is public.

## Workflow: Research, Plan, Implement

- Research goes in `docs/research/` and `docs/RESEARCH.md`. The plan is `docs/PLAN.md`. No code before Cris approves
  the plan.
- One milestone at a time (M1 to M6 in `docs/PLAN.md`). A milestone is done only when its acceptance tests pass and the
  test output is pasted in the PR. Then update `docs/PROGRESS.md`.
- Every design choice gets a short "why" in `docs/`, good enough to defend in a system design interview.
- Blocked or ambiguous? List the options with trade-offs and a recommendation, then go on with the recommendation
  unless it is hard to undo.

## Branches and PRs

- `main` is the released branch. `qa` is the working branch. Every PR targets `qa`, one branch and one PR per task,
  cut from `origin/qa`. Branch names: `feat/<name>`, `fix/<name>`, `docs/<name>`, `chore/<name>`.
- Only the release PR goes from `qa` to `main`, and only Cris merges it, with a merge commit (never squash).
- Never merge, never push to `qa` or `main`, never force-push a pushed branch.
- Fill in `.github/pull_request_template.md`. Report "ready: #<n>" only when CI is green.

## Commits

- Small commits, one logical change each, with a clear imperative message. Never one big commit.
- Every commit authored and committed as Cris:
  ```bash
  export GIT_AUTHOR_NAME="Cris Huynh" GIT_AUTHOR_EMAIL="119613966+CrisH2307@users.noreply.github.com"
  export GIT_COMMITTER_NAME="Cris Huynh" GIT_COMMITTER_EMAIL="119613966+CrisH2307@users.noreply.github.com"
  ```
  Check before you push: `git log --format='%an <%ae> | %cn <%ce>' origin/qa..HEAD` shows only Cris.
- No co-author lines, no footers, no mention of assistants or tools in code, comments, docs or commit messages.
- No em dashes or en dashes anywhere. Short, plain sentences.

## Build and test

Node 22 or newer, npm workspaces: `packages/core` (the CRDT, no network), `packages/server` (WebSocket relay),
`packages/client` (browser editor).

```bash
npm ci                 # install; never npm install in CI
npm run build          # tsc -b across all packages
npm run typecheck      # tsc --noEmit
npm test               # vitest run: unit and property tests
npm run fuzz           # convergence fuzzer, 10,000 seeded runs (M2 onward)
npm run bench          # editing-trace benchmark, writes numbers for docs/BENCHMARKS.md (M4 onward)
npm run dev            # relay server plus client, for the two-tab demo (M5 onward)
```

- A failing fuzz seed is a bug. Record the seed in a regression test before the fix. Never raise a timeout or skip a
  seed to get green.
- A flaky test is a failure. Fix the cause, no retries.

## Required CI jobs (on every PR to `qa` and `main`, and on push to `qa`)

| Job | What it runs | Blocks merge |
| --- | --- | --- |
| `test` | `npm ci`, `npm run build`, `npm run typecheck`, `npm test` | yes |
| `fuzz` | `npm run fuzz` (10,000 seeded runs, fixed seed range) | yes, from M2 |
| `e2e` | `npm run e2e`: the pages in headless Chromium against the real relay (Playwright), and the phone layout in Chromium and WebKit. Then `npm run walkthrough`, whose video is kept with the run as the artifact `walkthrough` | yes |
| `pr-rules` | every commit is Cris's, no em or en dashes added | yes |

## Code

- No CRDT, OT or sync library in shipped code. `packages/yardstick` may use them to compare. Small utility
  dependencies need Cris's yes first.
- `packages/core` stays pure: no network, no DOM, no clock. Time and randomness come in as arguments, so tests and the
  fuzzer are deterministic.
- Comment only what the code cannot say: why a non-obvious choice was made, or a known limit. No commented-out code,
  no change history in comments.
- No secrets in the repo.
