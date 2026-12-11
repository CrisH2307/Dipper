# Editing traces: source, licence and attribution

The three files in this folder are recordings of real editing sessions. They are used as test and benchmark input and are not part of Dipper's own code.

All three were downloaded on 2026-12-11 from [josephg/editing-traces](https://github.com/josephg/editing-traces), branch `master`, at commit `762fa6c51605c88a05ebe5c4b9d4540caca30b97`. They are committed unchanged, in the gzipped JSON form the repository publishes. No changes were made.

| File | Path in editing-traces | SHA-256 |
| --- | --- | --- |
| `automerge-paper.json.gz` | `sequential_traces/automerge-paper.json.gz` | `42c0ff1720c0cad77077e190e36135c9cab9f7bbc266351c0a7fe4981c6a1546` |
| `sveltecomponent.json.gz` | `sequential_traces/sveltecomponent.json.gz` | `0393353a1ff0281f4a2adad080b0843bffa7988f9a4869ed04faf0984f78a234` |
| `friendsforever.json.gz` | `concurrent_traces/friendsforever.json.gz` | `c80f9ee71bb2f063d58d1db8513d60145f0f7e209f6c72c8600b22eee73a2769` |

Licence for all three: [Creative Commons Attribution 4.0 International (CC BY 4.0)](https://creativecommons.org/licenses/by/4.0/). Where each licence statement comes from is listed per trace below.

## automerge-paper

- What it is: the character by character editing trace of the LaTeX source of the paper "A Conflict-Free Replicated JSON Datatype" by Martin Kleppmann and Alastair R. Beresford ([arXiv 1608.03960](https://arxiv.org/abs/1608.03960)).
- Credit: prepared by Martin Kleppmann, published in [automerge/automerge-perf](https://github.com/automerge/automerge-perf). The editing-traces README says the data set "is copied from the automerge-perf repository, prepared by Martin Kleppmann". The file here is the editing-traces copy, in the editing-traces JSON format.
- Licence: the editing-traces README states no licence for this trace. The licence comes from the automerge-perf README (read at commit `da212e984c777d31ee7d888f82637288aa4c61d3`), section "License": "All material in this repository, including the editing trace, is made available under a Creative Commons Attribution 4.0 International License (CC-BY)." The same section says the authors believe the copyright assignment of the final paper to the IEEE does not cover the editing trace, and that all authors of the paper agreed to publish it.

## sveltecomponent

- What it is: edits to a Svelte component (`src/App.svelte` of [josephg/glassbeadtimer](https://github.com/josephg/glassbeadtimer)), including multi-cursor edits and refactoring operations.
- Credit: recorded by Joseph Gentle with [vscode-tracker](https://github.com/josephg/vscode-tracker/), published in editing-traces.
- Licence: the sequential traces README says of `rustcode` and `sveltecomponent`: "These data sets are provided under the CC BY 4.0 license."

## friendsforever

- What it is: two users typing into one document at the same time, with one second of artificial network latency, according to the concurrent traces README.
- Credit: published by Joseph Gentle in editing-traces. The README does not name the two writers.
- Licence: the concurrent traces README says: "This data set is provided under the CC BY 4.0 license."

## What the files contain

Counted from the files in this folder with a script on 2026-12-11. The counts for `automerge-paper` match the README (182,315 inserts and 77,463 deletes). The concurrent traces README describes `friendsforever` as having "nearly 4000 transactions". The file holds 26,078, one per keystroke.

| Trace | Transactions | Characters inserted | Characters deleted | Final length | Unzipped size |
| --- | --- | --- | --- | --- | --- |
| automerge-paper | 259,778 | 182,315 | 77,463 | 104,852 | 16.1 MB |
| sveltecomponent | 18,335 | 93,984 | 75,533 | 18,451 | 1.2 MB |
| friendsforever | 26,078 | 23,720 | 2,358 | 21,362 | 2.8 MB |

All three are pure ASCII. Positions in the traces count Unicode code points, which is also how Dipper counts positions.
