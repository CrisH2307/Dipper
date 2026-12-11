// Editing-trace benchmark: the linear store (before) against the tree store (after).
// Usage (needs --expose-gc for the heap numbers):
//   node --expose-gc packages/core/bench/replay.ts                      automerge-paper and friendsforever
//   node --expose-gc packages/core/bench/replay.ts --trace sveltecomponent
//   node --expose-gc packages/core/bench/replay.ts --stores tree --runs 5 --warmup 1
//   node --expose-gc packages/core/bench/replay.ts --txns 20000         only a prefix of a sequential trace
// Prints markdown tables. docs/BENCHMARKS.md says what each number means.
import os from 'node:os'
import { parseArgs } from 'node:util'
import { Doc } from '../src/doc.ts'
import { LinearStore } from '../src/store/linear.ts'
import { TreeStore } from '../src/store/tree.ts'
import type { ItemStore } from '../src/store/types.ts'
import type { Id, Item, Op } from '../src/types.ts'
import { applyPatches, loadConcurrentTrace, loadSequentialTrace, replayLocal } from './trace.ts'
import type { ConcurrentTrace } from './trace.ts'

const { values } = parseArgs({
  options: {
    trace: { type: 'string', default: 'automerge-paper,friendsforever' },
    stores: { type: 'string', default: 'linear,tree' },
    warmup: { type: 'string', default: '3' },
    runs: { type: 'string', default: '10' },
    // A timing whose first run takes longer than this many seconds is too slow
    // for the full plan. It gets the reduced plan below, and the table says so.
    'slow-after': { type: 'string', default: '30' },
    'slow-warmup': { type: 'string', default: '1' },
    'slow-runs': { type: 'string', default: '3' },
    txns: { type: 'string' },
  },
})

const collect = globalThis.gc
if (collect === undefined) throw new Error('run with node --expose-gc, the heap numbers need a forced collection')

const STORES: Record<string, { label: string; make: () => ItemStore }> = {
  linear: { label: 'linear store (before)', make: () => new LinearStore() },
  tree: { label: 'tree store (after)', make: () => new TreeStore() },
}
const CONCURRENT = new Set(['friendsforever'])

/** One trace turned into the three things the benchmark times. */
interface Workload {
  readonly title: string
  /** What "replay" means for this trace. */
  readonly replayLabel: string
  readonly endContent: string
  /** Replay the trace as local edits. Returns a document that holds every op. */
  readonly replay: (store: () => ItemStore) => Doc
}

/**
 * Replay a concurrent trace with one document per agent. Before an agent's
 * transaction, its document receives exactly the other agents' transactions
 * that the transaction's parents have seen. That is sound when every agent's
 * own transactions are in order and its view of the others only grows, which
 * is checked here for every transaction.
 */
const replayConcurrent = (trace: ConcurrentTrace, store: () => ItemStore): Doc => {
  const agents = Array.from({ length: trace.numAgents }, (_, a) => a)
  const docs = agents.map((a) => new Doc(`agent${a}`, { store }))
  // made[a][k]: ops of the k-th transaction of agent a. seen[a][b]: how many
  // transactions of b the document of a holds.
  const made: Op[][][] = agents.map(() => [])
  const seen = agents.map(() => agents.map(() => 0))
  const sync = (a: number, upTo: readonly number[], why: string): void => {
    for (const b of agents) {
      if (b === a) {
        if (upTo[b] !== made[a]!.length) throw new Error(`${why}: agent ${a} did not see all of its own edits`)
        continue
      }
      if (upTo[b]! < seen[a]![b]!) throw new Error(`${why}: agent ${a} would have to forget edits of agent ${b}`)
      for (let k = seen[a]![b]!; k < upTo[b]!; k++) docs[a]!.applyAll(made[b]![k]!)
      seen[a]![b] = upTo[b]!
    }
  }
  // versions[i][b]: how many transactions of b are in the history of transaction i, itself included.
  const versions: number[][] = []
  trace.txns.forEach((txn, i) => {
    const version = agents.map((b) => Math.max(0, ...txn.parents.map((p) => versions[p]![b]!)))
    const a = txn.agent
    sync(a, version, `transaction ${i}`)
    const doc = docs[a]!
    const before = doc.allOps().length
    applyPatches(doc, txn.patches)
    made[a]!.push(doc.allOps().slice(before))
    version[a] = made[a]!.length
    versions.push(version)
  })
  const all = agents.map((b) => made[b]!.length)
  for (const a of agents) sync(a, all, 'final merge')
  for (const doc of docs) if (doc.text() !== trace.endContent) throw new Error(`${doc.agent} does not end with the trace's endContent`)
  return docs[0]!
}

const count = (n: number): string => n.toLocaleString('en-US')

const workload = (name: string): Workload => {
  if (CONCURRENT.has(name)) {
    const trace = loadConcurrentTrace(name)
    return {
      title: `${name} (concurrent, ${trace.numAgents} agents, ${count(trace.txns.length)} transactions)`,
      replayLabel: `Local apply with merging (${trace.numAgents} replicas, every op applied on each)`,
      endContent: trace.endContent,
      replay: (store) => replayConcurrent(trace, store),
    }
  }
  const trace = loadSequentialTrace(name)
  const txns = values.txns === undefined ? trace.txns.length : Math.min(Number(values.txns), trace.txns.length)
  const prefix = txns < trace.txns.length
  let endContent = trace.endContent
  if (prefix) {
    // A prefix has no recorded end text, so compute it with a plain string.
    // The traces hold no character above U+FFFF, so UTF-16 slicing is exact.
    endContent = ''
    for (let i = 0; i < txns; i++) for (const [pos, del, ins] of trace.txns[i]!.patches) endContent = endContent.slice(0, pos) + ins + endContent.slice(pos + del)
  }
  return {
    title: prefix
      ? `${name}, PREFIX ONLY: first ${count(txns)} of ${count(trace.txns.length)} transactions`
      : `${name} (${count(trace.txns.length)} transactions)`,
    replayLabel: 'Local apply',
    endContent,
    replay: (store) => {
      const doc = new Doc('ann', { store })
      replayLocal(doc, trace, txns)
      return doc
    },
  }
}

interface Stat {
  readonly median: number
  readonly min: number
  readonly max: number
  readonly warmup: number
  readonly runs: number
}

const summarize = (samples: number[], warmup: number): Stat => {
  const sorted = [...samples].sort((x, y) => x - y)
  const mid = sorted.length >> 1
  const median = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
  return { median, min: sorted[0]!, max: sorted.at(-1)!, warmup, runs: sorted.length }
}

const heapAfterGc = (): number => {
  for (let i = 0; i < 3; i++) collect()
  return process.memoryUsage().heapUsed
}

const WARMUP = Number(values.warmup)
const RUNS = Number(values.runs)
const SLOW_MS = Number(values['slow-after']) * 1000

/**
 * Time `run` over warmup and measured runs. `run` returns its own duration,
 * so it can keep setup and checks out of the timing.
 */
const time = (what: string, run: () => number): Stat => {
  const first = run()
  const slow = first > SLOW_MS
  const warmup = slow ? Number(values['slow-warmup']) : WARMUP
  const runs = slow ? Number(values['slow-runs']) : RUNS
  console.error(`  ${what}: first run ${first.toFixed(0)} ms, plan ${warmup} warmup + ${runs} measured${slow ? ' (reduced: slow)' : ''}`)
  // The first run counts as warmup when there is any, otherwise it is the first sample.
  const samples: number[] = warmup === 0 ? [first] : []
  for (let i = 1; i < warmup; i++) run()
  while (samples.length < runs) samples.push(run())
  return summarize(samples, warmup)
}

/** Forwards to a store and writes down every change made to it. */
class Recorder implements ItemStore {
  readonly calls: Array<[number, Item] | [Id]> = []
  private readonly inner: ItemStore

  constructor(inner: ItemStore) {
    this.inner = inner
  }

  get size(): number {
    return this.inner.size
  }

  get visibleLength(): number {
    return this.inner.visibleLength
  }

  get(rawIndex: number): Item {
    return this.inner.get(rawIndex)
  }

  byId(id: Id): Item | undefined {
    return this.inner.byId(id)
  }

  indexOfId(id: Id): number {
    return this.inner.indexOfId(id)
  }

  rawIndexOfVisible(pos: number): number {
    return this.inner.rawIndexOfVisible(pos)
  }

  visibleIndexOfRaw(rawIndex: number): number {
    return this.inner.visibleIndexOfRaw(rawIndex)
  }

  insertAt(rawIndex: number, item: Item): void {
    this.calls.push([rawIndex, { ...item }])
    this.inner.insertAt(rawIndex, item)
  }

  markDeleted(id: Id): boolean {
    this.calls.push([id])
    return this.inner.markDeleted(id)
  }

  items(): Iterable<Item> {
    return this.inner.items()
  }
}

/** A bare store after the recorded calls. The parsed call list dies with this function. */
const build = (make: () => ItemStore, calls: string): ItemStore => {
  const store = make()
  for (const call of JSON.parse(calls) as Array<[number, Item] | [Id]>) {
    if (call.length === 2) store.insertAt(call[0], call[1])
    else store.markDeleted(call[0])
  }
  return store
}

interface Result {
  readonly store: string
  readonly replay: Stat
  readonly remote: Stat
  readonly load: Stat
  readonly docHeap: Stat
  readonly storeHeap: Stat
  readonly shape: string
}

const measure = (work: Workload, ops: readonly Op[], saved: string, calls: string, storeName: string): Result => {
  const { label, make } = STORES[storeName]!
  console.error(`${label}`)

  const replay = time('local apply', () => {
    const t0 = performance.now()
    const doc = work.replay(make)
    const ms = performance.now() - t0
    if (doc.text() !== work.endContent) throw new Error(`${storeName}: replay does not end with the expected text`)
    return ms
  })

  const remote = time('remote apply', () => {
    const doc = new Doc('zed', { store: make })
    const t0 = performance.now()
    doc.applyAll(ops)
    const ms = performance.now() - t0
    if (doc.text() !== work.endContent) throw new Error(`${storeName}: remote apply does not end with the expected text`)
    return ms
  })

  // Load: parse the saved op log from JSON and apply it to a new document.
  // The same runs give the heap a loaded document keeps alive.
  const docHeaps: number[] = []
  const load = time('load', () => {
    const before = heapAfterGc()
    const t0 = performance.now()
    const doc = new Doc('zed', { store: make })
    doc.applyAll(JSON.parse(saved) as Op[])
    const ms = performance.now() - t0
    docHeaps.push(heapAfterGc() - before)
    if (doc.length !== [...work.endContent].length) throw new Error(`${storeName}: load does not end with the expected length`)
    return ms
  })
  const docHeap = summarize(docHeaps.slice(load.warmup), load.warmup)

  // Store alone: feed a bare store the same inserts and deletes the document
  // made, parsed fresh so that nothing else holds on to the items. `held` is
  // the only reference to the store, and it is dropped before each baseline.
  const storeHeaps: number[] = []
  let held: ItemStore | null = null
  for (let i = 0; i < docHeap.warmup + docHeap.runs; i++) {
    held = null
    const before = heapAfterGc()
    held = build(make, calls)
    storeHeaps.push(heapAfterGc() - before)
  }
  const shape =
    held instanceof TreeStore
      ? `${count(held.size)} items (${count(held.visibleLength)} visible) in ${count(held.stats().runs)} runs, ${count(held.stats().leaves)} leaves, height ${held.stats().height}`
      : `${count(held?.size ?? 0)} items (${count(held?.visibleLength ?? 0)} visible), one object each`
  const storeHeap = summarize(storeHeaps.slice(docHeap.warmup), docHeap.warmup)
  return { store: storeName, replay, remote, load, docHeap, storeHeap, shape }
}

const ms = (x: number): string => `${x >= 100 ? count(Math.round(x)) : x.toFixed(1)} ms`
const mb = (x: number): string => `${(x / 1024 / 1024).toFixed(1)} MB`
const row = (name: string, s: Stat, unit: (x: number) => string): string =>
  `| ${name} | ${unit(s.median)} | ${unit(s.min)} | ${unit(s.max)} | ${s.warmup} + ${s.runs} |`

const report = (work: Workload, opCount: number, results: Result[]): void => {
  console.log(`\n## ${work.title}\n`)
  console.log(`${count(opCount)} ops, one per inserted or deleted character.\n`)
  for (const r of results) {
    console.log(`### ${STORES[r.store]!.label}\n`)
    console.log('| Metric | Median | Min | Max | Runs (warmup + measured) |')
    console.log('| --- | --- | --- | --- | --- |')
    console.log(row(work.replayLabel, r.replay, ms))
    console.log(row('Remote apply', r.remote, ms))
    console.log(row('Load (parse JSON op log, apply)', r.load, ms))
    console.log(row('heapUsed after GC, whole document', r.docHeap, mb))
    console.log(row('heapUsed after GC, store alone', r.storeHeap, mb))
    console.log(`\nStore contents: ${r.shape}.\n`)
  }
  const before = results.find((r) => r.store === 'linear')
  const after = results.find((r) => r.store === 'tree')
  if (before !== undefined && after !== undefined) {
    const ratio = (b: Stat, a: Stat): string => `${(b.median / a.median).toFixed(b.median / a.median >= 10 ? 0 : 1)}x`
    console.log('### Linear median divided by tree median\n')
    console.log('| Metric | Ratio |')
    console.log('| --- | --- |')
    console.log(`| ${work.replayLabel} | ${ratio(before.replay, after.replay)} |`)
    console.log(`| Remote apply | ${ratio(before.remote, after.remote)} |`)
    console.log(`| Load | ${ratio(before.load, after.load)} |`)
    console.log(`| heapUsed, whole document | ${ratio(before.docHeap, after.docHeap)} |`)
    console.log(`| heapUsed, store alone | ${ratio(before.storeHeap, after.storeHeap)} |`)
  }
}

/** One replay on the tree gives the op log and the store calls that every run reuses. */
const prepare = (work: Workload): { ops: readonly Op[]; saved: string; calls: string } => {
  const ops = work.replay(STORES.tree!.make).allOps()
  const recorder = new Recorder(new TreeStore())
  new Doc('zed', { store: () => recorder }).applyAll(ops)
  return { ops, saved: JSON.stringify(ops), calls: JSON.stringify(recorder.calls) }
}

const started = performance.now()
console.log('# Dipper editing-trace benchmark\n')
console.log(`- Date: ${new Date().toISOString()}`)
console.log(`- Node: ${process.version}`)
console.log(`- CPU: ${os.cpus()[0]?.model ?? 'unknown'}, ${os.cpus().length} cores`)
console.log(`- RAM: ${(os.totalmem() / 1024 ** 3).toFixed(1)} GB`)
console.log(`- OS: ${os.type()} ${os.release()}`)
console.log(`- Plan: ${WARMUP} warmup + ${RUNS} measured runs per number. A timing whose first run takes more than ${values['slow-after']} s gets ${values['slow-warmup']} warmup + ${values['slow-runs']} measured runs instead.`)

for (const name of values.trace.split(',')) {
  const work = workload(name)
  console.error(`\n${work.title}`)
  const { ops, saved, calls } = prepare(work)
  const results = values.stores.split(',').map((storeName) => {
    if (STORES[storeName] === undefined) throw new Error(`unknown store ${storeName}`)
    return measure(work, ops, saved, calls, storeName)
  })
  report(work, ops.length, results)
}
console.log(`\nTotal benchmark time: ${((performance.now() - started) / 1000).toFixed(0)} s.`)
