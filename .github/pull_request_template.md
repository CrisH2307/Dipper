## For Cris (plain words, short sentences)

1. What it does:
2. Why (milestone and its acceptance test, from docs/PLAN.md):
3. What changes for a person using Dipper (or "nothing visible"):
4. How it was checked (commands run, with the pass counts):
5. What Cris needs to do or check (or "nothing"):

<!-- Screenshots or a short clip for any client change. -->

## Technical details

<!-- One or two plain sentences. Link the issue: "Fixes #123" or "Part of #123". -->

Closes #

## Design decision

<!-- If this PR makes a choice someone could ask about in an interview, name it and link the docs/ section that
     explains why. Otherwise write "none". -->

## Tests run (with results)

```
paste the summary lines: test files, tests passed, fuzz runs and seed range, benchmark numbers
```

## Unverified or risky

## Checks

- [ ] `npm run build`, `npm run typecheck` and `npm test` pass locally
- [ ] Touches merge or ordering logic: `npm run fuzz` passes 10,000 seeded runs
- [ ] Touches a hot path: `npm run bench` numbers added to docs/BENCHMARKS.md
- [ ] docs/PROGRESS.md updated if this closes a milestone
- [ ] Every commit is Cris's and small; no em or en dashes added
