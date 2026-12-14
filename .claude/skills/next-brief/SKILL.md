---
name: next-brief
description: Build the next brief from docs/BRIEFS.md in Dipper, one small PR into qa, test first, then stop for Cris's review. Use when asked to work on the next brief, a brief by number (B1 to B12), or "the next task" in this repo.
---

# Build the next brief

Dipper's work after M6 is split into briefs in `docs/BRIEFS.md`, built in the phase order at the top of that file.
The design behind them is `docs/SYSTEM-DESIGN.md`. This skill builds one brief as one PR into `qa`, then stops.

## 1. Read the rules again

Read `AGENTS.md` and `.github/pull_request_template.md` in full before anything else, every time. If they disagree
with this file, they win, and say so in the PR.

## 2. Pick the brief

1. `git fetch origin` and read `docs/BRIEFS.md` on `origin/qa`, not a local copy.
2. Walk the build order, Phase 1 first, then Phase 2. Skip a brief when its branch name (the **Branch** line) already
   has a merged PR into `qa` or an open PR (`gh api "repos/CrisH2307/Dipper/pulls?state=all&head=CrisH2307:<branch>"`).
3. Skip a brief whose **Depends on** names a brief that is not merged yet.
4. Never pick a brief marked future, and never pick past the end of Phase 2.
5. If Cris named a brief, use that one, and still check that its dependencies are merged.
6. Before writing any code, tell Cris which brief you picked and why the earlier ones were skipped, and wait for his
   yes. No code before he says yes to that brief.

## 3. Branch

```bash
git switch -c <branch from the brief> origin/qa
export GIT_AUTHOR_NAME="Cris Huynh" GIT_AUTHOR_EMAIL="119613966+CrisH2307@users.noreply.github.com"
export GIT_COMMITTER_NAME="Cris Huynh" GIT_COMMITTER_EMAIL="119613966+CrisH2307@users.noreply.github.com"
```

Use the branch name in the brief exactly. It must start with `feat/`, `fix/`, `docs/` or `chore/`.

## 4. Test first

1. Write the tests listed under **Test that proves it**, all of them, in the files the brief names.
2. Run them and see them fail for the right reason (the behavior is missing, not a typo or an import error).
3. Commit the tests alone: `test: <what the tests check>`.

A brief that only measures (B7, B10) writes the script and its own check instead, and says so in the PR.

## 5. Build in small commits

- One logical change per commit, imperative message, under 72 characters in the first line.
- Stay inside **Files likely touched**. If you must touch another file, say why in the PR.
- Read **What could break** and **Risk** before you start, and cover each point with a test or a sentence in the PR.
- Respect **Out of scope**. Anything found there goes in the PR under "Unverified or risky", not in the code.
- `packages/core` stays pure: no network, no DOM, no clock. No CRDT, OT or sync library. A new dependency needs
  Cris's yes first.
- Comments only for why. No secrets. No em or en dashes anywhere.

## 6. Check before you push

Run all of these and keep the summary lines for the PR:

```bash
npm ci
npm run build
npm run typecheck
npm test
npm run fuzz          # when the brief touches merge, ordering, the relay or undo
npm run e2e           # when the brief touches the client or the protocol
BASE_SHA=$(git merge-base origin/qa HEAD) HEAD_SHA=HEAD node scripts/pr-rules.mjs
git log --format='%an <%ae> | %cn <%ce>' origin/qa..HEAD
```

- A failing fuzz seed goes into a regression test before the fix. Never skip a seed or raise a timeout.
- A flaky test is a failing test.
- The last command must show only Cris on every line.
- Every item under **Done when** must be true. Tick them one by one.

## 7. Open the PR and stop

1. `git push -u origin <branch>`. Never push to `qa` or `main`. Never force-push a pushed branch.
2. Open the PR into `qa` with the template filled in. "For Cris" in plain, short sentences. Paste the test summary
   lines. Name the brief (for example "Brief B11") in "Why".
3. The PR body, commits, code and docs carry no co-author line, no generated-by footer and no mention of any
   assistant or tool. If your tool adds a footer by default, remove it before you open the PR.
4. Wait for CI. Report `ready: #<n>` only when every required job is green. If a job fails, fix it with a new small
   commit and push again.
5. Stop. Do not start the next brief. Do not merge. Only Cris merges.
