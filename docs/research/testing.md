# R3: Testing and benchmarks

Sources checked 2026-12-11.

## How production CRDTs are verified

Seeded fuzzing is the main tool.

- Yjs (`applyRandomTests`): 5 users, seeded `lib0/prng`. Per iteration: 2% disconnect or reconnect, 1% flush all, 50% flush one random message, then one random edit. `compare` reconnects, flushes and compares all users [1].
- diamond-types (`src/listmerge/fuzzer.rs`): one `u64` seed, 3 branches, 300 iterations of 2 random edits plus a random pair merge that must match. A single-document test checks against a plain rope. A panic prints `*** CRASHED ON SEED n ***` [2].
- Automerge: a libFuzzer target (`fuzz/fuzz_targets/load.rs`) feeds arbitrary bytes to `Automerge::load`, and `proptest` regression files are committed. A keyword search found no multi-replica random convergence fuzzer in the Rust crate [3].

**Differential testing.** reference-crdts reimplements the Yjs, Automerge and Sync9 orderings simply, and `reference_test.ts` fuzzes 3 documents against the real libraries [4]. The author "ran a fuzzer all day simulating 3 peers" and the output matched real Yjs "at every step" [5].

**Property-based tests.** fast-check defaults to 100 runs and `xorshift128plus`. A failure logs `seed` and `path`, and replaying them goes straight to the shrunk counterexample [6][7].

**Proofs.** Gomes et al. proved convergence of RGA in Isabelle/HOL because "many published algorithms have later been shown to be incorrect". The model does assume causal delivery: "We model the network using the axioms of asynchronous unreliable causal broadcast". It also excludes duplicate delivery [8]. The Fugue paper proves FugueMax maximally non-interleaving [9]. TLA+: a search found no specification of RGA, Yjs or Fugue, only TLC-checked Jupiter (OT) list protocols [10], a framework covering only counters and sets [11], and MET, which model-checks a remove-win list CRDT [12].

## Public traces (josephg/editing-traces)

Measured from the files at commit `762fa6c` [13]:

| Trace | Txns | Final chars | gz / raw | Notes |
| --- | --- | --- | --- | --- |
| automerge-paper | 259,778 | 104,852 | 0.9 / 16.1 MB | one char per txn, ASCII |
| seph-blog1 | 137,154 | 56,769 | 0.7 / 8.6 MB | some non-ASCII |
| rustcode | 36,981 | 65,218 | 0.36 / 2.9 MB | multi-cursor |
| sveltecomponent | 18,335 | 18,451 | 0.14 / 1.2 MB | ASCII |
| friendsforever (concurrent) | 26,078 | 21,362 | 0.2 / 2.8 MB | 2 agents |
| clownschool (concurrent) | 23,136 | 21,148 | 0.2 / 2.5 MB | `numAgents` is 3 |

Also present: two `json-crdt-*` traces and flattened concurrent ones. The concurrent README's prose counts ("nearly 4000" and 5380 transactions) do not match the files [14].

Sequential format: `{startContent, endContent, txns: [{patches: [[pos, delCount, insText]]}]}`. Replay with `splice`, then assert `endContent`. Positions are code points, but no trace has characters above U+FFFF, so JavaScript string indexing works and `ascii_only/` is optional [15]. Concurrent traces add `agent` and `parents` and need `fork` and `merge`. They never insert concurrently at one position, so the README calls them "unsuitable for correctness testing" [14].

Licence: no top-level LICENSE file. The READMEs state CC BY 4.0 for every trace except automerge-paper [14][15], copied from automerge-perf, whose README puts "the editing trace" under CC BY 4.0 [16].

## Recommended setup

**PRNG.** Hand-written mulberry32 (about 6 lines), one 32-bit seed per run [17].

**Fuzzer (M2).** Per run: 2 to 5 replicas (default 3), 40 to 80 ops, 70% inserts. Each step: local edit, deliver a random queued message, deliver a duplicate, cut or heal a link. Out-of-causal-order and duplicate delivery are outside the proof's model [8], so the library must buffer and deduplicate. End with heal and flush, then assert equal text and ID sequences.

**Shrinking.** Log each run as an event array naming ops by ID. On failure, delete chunks and re-run until nothing more can go.

**Speed (estimate, not measured on Dipper).** Budget 30 seconds for 10,000 runs in CI, ceiling 60. Basis: a throwaway naive array RGA written for this check (3 replicas, 40 to 80 ops, random delivery, duplicates) ran 10,000 seeds in about 0.8 s on Node 22. That leaves about 35x headroom.

**fast-check**, 200 to 500 runs: duplicate apply is a no-op, concurrent ops commute, causal permutations converge.

**Interleaving test (M3).** Table 1 of the Fugue paper marks RGA as proven free of forward interleaving but interleaving on backward insertion (example in Appendix A.1.8) [9]. Test: A builds "abc" by inserting c, b, a at index 0 while B concurrently builds "xyz" likewise. Assert FugueMax yields "abcxyz" or "xyzabc" and RGA yields neither.

**Benchmarks (M4).** A Node script using `performance.now()`: local apply, remote apply, load time, `heapUsed` after forced GC. 3 warmup and 10 measured runs, report median, min, max. Yardstick on automerge-paper: reference-crdts 31 s, Yjs 0.97 s, diamond-types native 0.056 s [18].

## Decisions this changes in the plan

- M3 test uses backward (prepend) inserts. Forward typing cannot show RGA interleaving.
- M1 buffers out-of-order ops and ignores duplicates, or the M2 fuzzer cannot reorder.
- M2 adds duplicates, partitions and a shrinkable event log.
- The M1 linear implementation stays as the oracle for the M4 tree.
- M4 headline is automerge-paper. Licence no longer blocks committing it (CC BY 4.0 [16], add attribution). `sveltecomponent` (138 KB) is the CI smoke trace.
- Concurrent traces are benchmarks only, not a correctness gate.
- The 30 second CI budget is an estimate. Record the measured number in M2.

## Sources

1. Yjs test helper and text tests: https://github.com/yjs/yjs/blob/main/tests/testHelper.js and https://github.com/yjs/yjs/blob/main/tests/y-text.tests.js
2. diamond-types fuzzers: https://github.com/josephg/diamond-types/blob/master/src/listmerge/fuzzer.rs and https://github.com/josephg/diamond-types/blob/master/src/list_fuzzer_tools.rs
3. Automerge fuzz target, crashers and `Cargo.toml`: https://github.com/automerge/automerge/tree/main/rust/automerge/fuzz and https://github.com/automerge/automerge/tree/main/rust/automerge/tests
4. reference-crdts README and `reference_test.ts`: https://github.com/josephg/reference-crdts
5. Yjs forum post: https://discuss.yjs.dev/t/yjs-in-200loc-i-made-a-tiny-reference-implementation/517
6. fast-check `Parameters`: https://fast-check.dev/api-reference/interfaces/Parameters.html
7. fast-check model-based testing: https://fast-check.dev/docs/advanced/model-based-testing/
8. Gomes et al., "Verifying Strong Eventual Consistency in Distributed Systems", sections 1, 5.2, 5.3: https://arxiv.org/abs/1707.01747
9. Weidner and Kleppmann, "The Art of the Fugue", Table 1, section 5, Appendix A.1.8: https://arxiv.org/abs/2305.00583
10. Jupiter TLA+ project: https://github.com/hengxin/jupiter-refinement-project
11. CRDT-TLA: https://github.com/JYwellin/CRDT-TLA
12. Zhang et al., "MET: Model Checking-Driven Explorative Testing of CRDT Designs and Implementations": https://arxiv.org/abs/2204.14129
13. editing-traces: https://github.com/josephg/editing-traces
14. Concurrent traces README: https://github.com/josephg/editing-traces/blob/master/concurrent_traces/README.md
15. Sequential traces README: https://github.com/josephg/editing-traces/blob/master/sequential_traces/README.md
16. automerge-perf README, "License": https://github.com/automerge/automerge-perf
17. mulberry32: https://github.com/bryc/code/blob/master/jshash/PRNGs.md
18. "5000x faster CRDTs": https://josephg.com/blog/crdts-go-brrr
