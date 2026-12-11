// Convergence fuzzer. Usage:
//   node packages/core/fuzz/run.ts                 seeds 0 to 9999, once per ordering
//   node packages/core/fuzz/run.ts --seeds 500 --start 1000
//   node packages/core/fuzz/run.ts --seed 42       one seed, prints its steps and texts
//   node packages/core/fuzz/run.ts --algorithm fuguemax
//   node packages/core/fuzz/run.ts --store linear  linear, tree or checked (see config.ts)
// The default store is `checked`: every replica runs on a small tree store and
// each store call is compared with the linear store, so a passing run also
// means tree and linear list held equal items after every run.
// On failure it prints the seed, shrinks the run, prints the shrunk steps and exits 1.
import { parseArgs } from 'node:util'
import { check, generate, shrink } from '../src/sim/fuzz.ts'
import { configFor, orderings, stores } from './config.ts'

const { values } = parseArgs({
  options: {
    seeds: { type: 'string', default: '10000' },
    start: { type: 'string', default: '0' },
    seed: { type: 'string' },
    replicas: { type: 'string' },
    algorithm: { type: 'string', default: 'all' },
    store: { type: 'string', default: 'checked' },
  },
})

const algorithms = values.algorithm === 'all' ? orderings : [values.algorithm]

const runOne = (algorithm: string, seed: number, verbose: boolean): boolean => {
  const docOptions = configFor(algorithm, values.store)
  // The steps of a run depend on document lengths and queued ops, never on
  // how the store works, so they are made on the linear store. A broken store
  // then fails inside `check`, which reports the seed and shrinks the run.
  const fuzzConfig = { ...docOptions, store: stores.linear!, ...(values.replicas === undefined ? {} : { replicas: Number(values.replicas) }) }
  const run = generate(seed, fuzzConfig)
  const verdict = check(run.replicas, run.events, docOptions)
  if (verbose) {
    console.log(JSON.stringify({ seed, algorithm, replicas: run.replicas, steps: run.events.length }))
    for (const e of run.events) console.log(JSON.stringify(e))
    console.log(JSON.stringify({ ok: verdict.ok, texts: verdict.texts }))
  }
  if (verdict.ok) return true
  console.error(`FAIL seed ${seed} (${algorithm}, ${values.store}, ${run.replicas} replicas): ${verdict.reason}`)
  const small = shrink(run.replicas, run.events, docOptions)
  console.error(`shrunk from ${run.events.length} to ${small.length} steps:`)
  for (const e of small) console.error(JSON.stringify(e))
  console.error(`replay with: node packages/core/fuzz/run.ts --seed ${seed} --algorithm ${algorithm} --store ${values.store}`)
  return false
}

if (values.seed !== undefined) {
  const seed = Number(values.seed)
  const results = algorithms.map((algorithm) => runOne(algorithm, seed, true))
  process.exit(results.every(Boolean) ? 0 : 1)
}

const start = Number(values.start)
const count = Number(values.seeds)
for (const algorithm of algorithms) {
  const t0 = performance.now()
  let failed = 0
  for (let seed = start; seed < start + count; seed++) {
    if (!runOne(algorithm, seed, false)) failed++
    if (failed >= 3) break
  }
  const seconds = ((performance.now() - t0) / 1000).toFixed(1)
  if (failed > 0) {
    console.error(`fuzz: ${failed} failing seed(s) for ${algorithm}, stopped after the first 3`)
    process.exit(1)
  }
  console.log(`fuzz: ${count} seeds passed (${start} to ${start + count - 1}, ${algorithm}, ${values.store}) in ${seconds} s`)
}
