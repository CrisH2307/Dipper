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

Next: M3, FugueMax ordering.
