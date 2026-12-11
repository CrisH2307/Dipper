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

## M4: Tree store and benchmarks (2026-12-11)

Done.

- `packages/core/src/store/tree.ts`: `TreeStore`, a B-tree whose leaves hold runs of typed characters and whose inner nodes hold two counts per child (all items, visible items). Runs split on a mid-run insert and on a delete, nodes only split. It is now the default store of `Doc`. The public API of `Doc` is unchanged.
- `packages/core/fuzz/checked-store.ts`: a store that forwards every call to the tree and to the linear store and throws on the first difference. `npm run fuzz` uses it by default (`--store linear`, `tree` or `checked`), with a tree of node width 4 and run cap 4 so that every split path runs.
- `packages/core/fuzz/broken-store.ts`: three planted tree bugs, kept out of the library. The fuzzer catches a run that joins across different right origins on seed 0 (RGA) and seed 6 (FugueMax), and stale visible counts and a miscounted inner split on seed 0 for both orderings. With the default node width the last two are missed on 100 seeds, which is why the fuzzer uses width 4 (tested).
- `packages/core/bench/traces/`: `automerge-paper`, `sveltecomponent` and `friendsforever` from josephg/editing-traces, CC BY 4.0, with `ATTRIBUTION.md`.
- `npm test` replays `sveltecomponent` (18,335 transactions, 169,517 ops) through `Doc` on both stores: the text equals the recorded end text, a second document fed the ops ends with the same text and ID sequence, and both stores give the same ID sequence. The tree replay takes about 0.5 s, the linear one 12 to 15 s, so that one test has a 120 s timeout instead of the default 5 s.
- `npm run bench` (`packages/core/bench/replay.ts`), results in `docs/BENCHMARKS.md`. automerge-paper, 259,778 edits, medians of 10 runs after 3 warmup runs:

  | Metric | Linear store (before) | Tree store (after) | Ratio |
  | --- | --- | --- | --- |
  | Local apply | 77,961 ms (3 runs after 1 warmup) | 357 ms | 219x |
  | Remote apply | 13,238 ms | 175 ms | 76x |
  | Load (parse JSON op log, apply) | 13,830 ms | 479 ms | 29x |
  | heapUsed after GC, whole document | 102.3 MB | 79.3 MB | 1.3x |
  | heapUsed after GC, store alone | 47.8 MB | 5.6 MB | 8.5x |

  The linear local apply was run 4 times instead of 13 because one run takes over a minute. It varied between 65 and 101 s over the day. The tree ends with 182,315 items in 13,684 runs, 687 leaves, height 3.
- `npm run fuzz`: seeds 0 to 9999 pass for both orderings on the checked store, with the FugueMax tree oracle on. Measured: RGA 16.6 s, FugueMax 26.0 s, 43 s in total (4 core Intel Xeon at 2.30 GHz, Node 22.23). Every seed ends by comparing the full item sequence of the tree with the linear store's.
- `Doc` keeps its causal frontier keyed by agent instead of by ID string: about a fifth off remote apply time, found by profiling once the store was no longer the bottleneck.
- The linear store now rejects an out of range raw index in `visibleIndexOfRaw` and a repeated ID in `insertAt`. Both were silent before.
- Property tests and regression runs now run on the linear store and on the checked tree. 152 tests pass.

Not proven, not done:

- The tree is tested against the linear store, not proven equal to it. Evidence: 10,000 seeds per ordering, a model test with sessions of up to 1,500 commands, one real trace of 169,517 ops.
- Memory is dominated by the op log, which is still one object per character: about 74 of the 79.3 MB above. Storing the log as runs is future work.
- No tombstone collection and no rebalancing after deletes.
- The benchmark is one machine and one Node version. Neither trace has concurrent inserts at one position, so the cost of the ordering under heavy concurrency is not measured. The published timings of other libraries in `docs/BENCHMARKS.md` are their authors' numbers on other machines.

Next: M5, relay server and browser editor.
