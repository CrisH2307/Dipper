# Progress

## M1: RGA core library (2026-12-11)

Done.

- `packages/core`: `Doc` with local insert and delete, remote apply, causal buffering, deduplication, version vectors, `opsSince` for sync.
- RGA ordering behind the `Integrate` function, linear array behind the `ItemStore` interface.
- 16 unit tests and 3 fast-check properties (300 runs each): duplicate apply is a no-op, any delivery order converges, concurrent ops commute.
- CI: `test` (build, typecheck, test) and `pr-rules` (commit authors, trailers, dashes).
- Design notes in `docs/DESIGN.md`.

Next: M2, the convergence fuzzer.
