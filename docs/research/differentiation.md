# R4 Differentiation: what would make Dipper stand out

## Survey: what exists, and where each stops

1. **josephg/crdt-from-scratch** [1]: FugueMax in one 8 KB `crdt.ts` over a flat array, plus two textareas with manual merge buttons. Source read: no tests, benchmark or network code.
2. **josephg/reference-crdts** [2]: readable Yjs, Automerge, Sync9 and Fugue/FugueMax orderings in TypeScript. It ships a seeded fuzzer (`reference_test.ts`, `SEED` env var) that cross-checks against the real libraries, and a sequential `bench.ts` (about 30 s on the automerge-perf trace, real Yjs about 1 s). No encoding, network or editor.
3. **"CRDTs go brrr"** [3]: benchmarks on a 260k edit trace (Automerge 291 s, reference-crdts flat array 31 s, Yjs 0.97 s, Diamond Types native 0.056 s). Single-user trace: no concurrent edits, network or editor.
4. **Jake Lazaroff, "An Interactive Intro to CRDTs"** [4]: LWW register and LWW map; playgrounds add latency and switch the network off. No sequence CRDT.
5. **Evan Wallace, "CRDT: Text Buffer"** [5]: parent-pointer tree text CRDT, one peer per quadrant, simulated delay and a pause button. No drop or reorder; tombstones persist forever; no measurements.
6. **Conclave** [6]: LSEQ positions over WebRTC with a version vector and remote cursors. One timing comparison, manual network testing (automation is future work), no offline or persistence.
7. **Weidner's CMU post** [7] and **CRDT Survey** [12]: design theory (semantics, sync strategies, vector clocks, optimized list CRDTs), no runnable code or demo. The **Fugue paper** [8] has the interleaving proofs; its repo [18] holds benchmarks, not a tutorial editor.
8. **Small builds:** an RGA + Monaco + WebSocket + SQLite post [9] (hand-written convergence tests; no fuzzing, benchmarks or tombstone GC) and Drincann/tiny-text-crdt [10] (RGA-like list, seven hand-written tests, no network or UI).
9. **Recent from-scratch RGA portfolio editors** (READMEs only): crdt-collab [13] (fast-check properties, offline merge, in-browser simulated network with latency, jitter, partitions and a chaos monkey), weave [14] (fast-check, offline toggle, SQLite, live inspector of tombstones and clocks, synthetic benchmarks), collabkit [15] (40 seeded random convergence runs per replica count, offline log).

## What they skip, after checking

- **Convergence testing.** Seeded or property-based tests are common ([2], [13], [14], [15]). Not found: a failing seed that opens as a visual, steppable replay.
- **Network faults in the browser.** Delay and pause exist in [4] and [5]; latency, jitter and partitions in [13]. Not found: drop and duplicate controls, or a link from the fault UI to fuzzer seeds.
- **Real-trace benchmarks.** Found in [2], [3] and the paper repo [18], all on sequential traces; [14] uses synthetic workloads. Concurrent traces exist in [11], but no surveyed build replays them.
- **Tombstone GC.** [13] and [14] never collect tombstones; [9] does not discuss it.
- **Seeing the algorithm choice.** [14] argues RGA vs Fugue in prose only. No demo found that runs RGA and FugueMax on one input.

Offline merge, property tests and an internals view are now table stakes ([13], [14]), so the standout features must go past them.

## Proposed standout features, ranked

### 1. RGA vs FugueMax side by side (now the clearest differentiator)

- **What:** Appendix A.1.8 of [8] as a scripted scenario: replica A inserts `b`, then prepends `a`; replica B concurrently inserts `x`. With A ordered before B, RGA merges to `axb`. FugueMax is proven free of backward interleaving [8], so `a` and `b` stay adjacent. Figure 2 of [8] (prepended shopping list items) is the longer version.
- **Why it impresses:** no surveyed project shows it, and it justifies M3.
- **Effort (estimate):** 1 to 2 days once a two-replica harness exists. **Builds on:** M1, M3.
- **Risk:** the result depends on replica id order, so fix the ids. Both orderings must stay swappable after M4.

### 2. Fault lab with fuzz-seed replay

- **What:** three replicas, an in-memory network with delay, drop, reorder, duplicate, split-brain and heal, a flat item strip (ids, tombstones), and a seed box that loads any M2 fuzzer seed and steps through it.
- **Why it impresses:** a partition simulator alone is not unique ([13] has one, [14] has an inspector). The differentiator is seed replay: a failing seed becomes a visual debugging session.
- **Effort (estimate):** 3 to 4 days. **Builds on:** M2, M5.
- **Risk:** the fuzzer network must be a deterministic, reusable module.

### 3. Time-travel slider

- **What:** scrub through the persisted op log.
- **Why it impresses:** not novel in libraries (Loro documents version checkout and suggests a slider [16], and ships an inspector with time travel [17]), but absent from every from-scratch build surveyed.
- **Effort (estimate):** 2 to 3 days. **Builds on:** M6.
- **Risk:** slow without checkpoints. Cut this first.

## Decisions this changes in the plan

- M2: build the simulated network as a standalone seeded module that runs in the browser, and record a replayable schedule per seed.
- M3: keep RGA and FugueMax behind one ordering interface; encode A.1.8 (`b`, prepend `a`, concurrent `x`, expect RGA `axb`) as a named test and demo scenario with fixed replica ids.
- M4: add a concurrent trace from josephg/editing-traces [11].
- M5: ship the side-by-side scenario first, then the fault lab with seed replay.
- M6: persist the op log so it supports checkpointed replay.
- README: lead with the RGA vs FugueMax GIF, then seed replay, then the benchmark table. Do not call the partition simulator unique.

## Sources

1. https://github.com/josephg/crdt-from-scratch
2. https://github.com/josephg/reference-crdts
3. https://josephg.com/blog/crdts-go-brrr
4. https://jakelazaroff.com/words/an-interactive-intro-to-crdts/
5. https://madebyevan.com/algos/crdt-text-buffer/
6. https://conclave-team.github.io/conclave-site
7. https://www.cs.cmu.edu/~csd-phd-blog/2023/collaborative-data-design
8. https://arxiv.org/pdf/2305.00583 (v3: Table 1, Figure 2, Appendix A.1.8)
9. https://anubhav-portfolio-kappa.vercel.app/blog/building-crdts
10. https://github.com/Drincann/tiny-text-crdt
11. https://github.com/josephg/editing-traces
12. https://mattweidner.com/2023/09/26/crdt-survey-1.html (part 3: https://mattweidner.com/2023/09/26/crdt-survey-3.html, part 4: https://mattweidner.com/2023/09/26/crdt-survey-4.html)
13. https://github.com/HOFFMAN-ALTERNATIVE/crdt-collab
14. https://github.com/insertfahim/weave
15. https://github.com/asim-09stack/collabkit
16. https://loro.dev/docs/tutorial/time_travel
17. https://loro.dev/changelog/inspector-v0.1.0
18. https://github.com/mweidner037/fugue

Unverified: (a) the live widgets in [4] and [5] were checked from page text only, since the demos did not render in the fetch; (b) [13], [14] and [15] were read at README level only, source files not opened (fetch limits); (c) every "not found" reflects searches on 2026-12-11, not proof of absence; (d) CRDT Survey part 2 was not opened (parts 1, 3 and 4 were); (e) effort figures are estimates.
