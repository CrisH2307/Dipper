# Progress

## M1: RGA core library (2026-12-11)

Done.

- `packages/core`: `Doc` with local insert and delete, remote apply, causal buffering, deduplication, version vectors, `opsSince` for sync.
- RGA ordering behind the `Integrate` function, linear array behind the `ItemStore` interface.
- 16 unit tests and 3 fast-check properties (300 runs each): duplicate apply is a no-op, any delivery order converges, concurrent ops commute.
- CI: `test` (build, typecheck, test) and `pr-rules` (commit authors, trailers, dashes).
- Design notes in `docs/DESIGN.md`.

## M2: convergence fuzzer (2026-12-11)

Done.

- `SimNetwork`: seeded runs with reordering, duplicates, cut links, and heal with a version-vector handshake.
- `generate`, `check` and `shrink` in `packages/core/src/sim/fuzz.ts`. Runs are step lists that replay exactly.
- `npm run fuzz`: seeds 0 to 9999 pass with RGA on the linear store. Measured 6.5 s on a 4 core Intel Xeon at 2.30 GHz, Node 22.23. The plan's 30 s was an estimate.
- `npm run fuzz -- --seed N` replays one seed and prints its steps.
- Four orderings with planted bugs (`packages/core/fuzz/broken.ts`). The fuzzer fails on seed 0 for each and shrinks the run to 2 or 3 steps. A test requires a failure within 50 seeds.
- Shrunk runs from those bugs are recorded in `packages/core/test/regressions.test.ts`. No seed has failed against the real ordering so far.
- 36 tests pass. CI now runs the `fuzz` job.

## M3: FugueMax ordering (2026-12-11)

Done.

- `packages/core/src/integrate/fuguemax.ts`: FugueMax in list form. It is now the default ordering. RGA stays selectable.
- `packages/core/fuzz/oracle-tree.ts`: FugueMax in tree form, from Algorithm 1 and Definition 6 of the Fugue paper (arXiv 2305.00583v3). The fuzzer compares the list form against it on every replica of every seed.
- `packages/core/src/scenarios.ts`: scripted cases shared by the tests and the M5 compare page.
- Interleaving results, executed (replicas `ann` and `bob`):

  | Case | RGA | FugueMax |
  | --- | --- | --- |
  | Typing forward (`abc` and `xyz`) | `xyzabc` | `abcxyz` |
  | Typing backward (`c`, `b`, `a` and `z`, `y`, `x` at index 0) | `xaybzc` | `abcxyz` |
  | A.1.8 (`b` then `a` in front, and `x`) | `axb` | `abx` |

  The hand-derived strings in the plan and the research notes all match what the code produces.
- `npm run fuzz` now runs seeds 0 to 9999 once per ordering. Measured: RGA 6.5 s, FugueMax 13 s (4 core Intel Xeon at 2.30 GHz, Node 22.23). The list form equals the tree form on all 10,000 seeds.
- Two wrong but convergent variants of the list form are rejected by the oracle on seed 0 (tested).
- Property tests, regression runs and fuzz tests now run under both orderings. 63 tests pass.

Not proven: that the list form equals the tree form in general. The paper states it as a conjecture. The 10,000 seed comparison is evidence only.

Next: M4, balanced tree store and benchmarks.
