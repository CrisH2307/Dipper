// What the text of deleted characters costs (brief B7, docs/SYSTEM-DESIGN.md section 6.4, option B).
// Usage (needs --expose-gc for the heap numbers):
//   node --expose-gc packages/core/bench/tombstones.ts
//   node --expose-gc packages/core/bench/tombstones.ts --trace automerge-paper
// Counts and byte sizes are the same on every run. Heap numbers are not: they are a median of five.
// docs/BENCHMARKS.md says what each number means.
import { parseArgs } from 'node:util'
import { gzipSync } from 'node:zlib'
import { Doc } from '../src/doc.ts'
import { PROTOCOL_VERSION, encode } from '../src/protocol.ts'
import { decodeRuns } from '../src/snapshot.ts'
import type { Snapshot, SnapshotRun } from '../src/snapshot.ts'
import { TreeStore } from '../src/store/tree.ts'
import type { Id, Item, Version } from '../src/types.ts'
import { loadConcurrentTrace, loadSequentialTrace, replayConcurrent, replayLocal } from './trace.ts'

const { values } = parseArgs({ options: { trace: { type: 'string', default: 'automerge-paper,friendsforever' } } })
const CONCURRENT = new Set(['friendsforever'])
const HEAP_RUNS = 5

const collect = globalThis.gc
if (collect === undefined) {
  console.error('Run with --expose-gc: the heap numbers need a forced collection.')
  process.exit(1)
}
const heapAfterGc = (): number => {
  collect()
  return process.memoryUsage().heapUsed
}

const count = (n: number): string => n.toLocaleString('en-US')
const share = (part: number, whole: number): string => `${((100 * part) / whole).toFixed(1)}%`
const mb = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(2)} MB`
const median = (samples: number[]): number => [...samples].sort((a, b) => a - b)[Math.floor(samples.length / 2)]!
const bytesOf = (text: string): number => Buffer.byteLength(text, 'utf8')
const line = (name: string, value: string): void => console.log(`  ${name.padEnd(58)} ${value}`)

/** A tree store that writes down every change made to it, so the same store can be built again with nothing else alive. */
class Recording extends TreeStore {
  readonly calls: Array<[number, Item] | [Id]> = []

  override insertAt(rawIndex: number, item: Item): void {
    this.calls.push([rawIndex, { ...item }])
    super.insertAt(rawIndex, item)
  }

  override markDeleted(id: Id): boolean {
    this.calls.push([id])
    return super.markDeleted(id)
  }
}

// The runs inside a tree store. They are private to the store: a benchmark may look, the library may not.
interface RunView {
  len: number
  content: string
  deleted: boolean
}
interface LeafView {
  next: LeafView | null
  runs: RunView[]
}
const runsOf = function* (store: TreeStore): Generator<RunView> {
  for (let leaf: LeafView | null = (store as unknown as { first: LeafView }).first; leaf !== null; leaf = leaf.next) yield* leaf.runs
}

/** The same store that the edits of the trace built, from the written down calls. The parsed list dies with this function. */
const fromCalls = (calls: string): TreeStore => {
  const store = new TreeStore()
  for (const call of JSON.parse(calls) as Array<[number, Item] | [Id]>) {
    if (call.length === 2) store.insertAt(call[0], call[1])
    else store.markDeleted(call[0])
  }
  return store
}

/** The store of a tab that joined from a snapshot: every item put in from left to right, as `Doc.loadSnapshot` does. */
const fromSnapshot = (saved: string): TreeStore => {
  const store = new TreeStore()
  let raw = 0
  for (const item of decodeRuns((JSON.parse(saved) as Snapshot).runs)) {
    const deleted = item.deleted
    item.deleted = false
    store.insertAt(raw++, item)
    if (deleted) store.markDeleted(item.id)
  }
  return store
}

// The store being measured. Held here and not in a local variable, so that it is alive for certain while the heap is read.
const measured: TreeStore[] = []

/** Heap that the store made by `build` keeps alive. Every sample builds a new store, and the one before it is let go first. */
const heapOf = (build: () => TreeStore): number => {
  const samples: number[] = []
  for (let i = 0; i < HEAP_RUNS; i++) {
    measured.length = 0
    const before = heapAfterGc()
    measured.push(build())
    samples.push(heapAfterGc() - before)
  }
  measured.length = 0
  return median(samples)
}

/**
 * Throw away the text of every deleted run. What is left is what option B would keep in this store:
 * the run objects, their IDs and their origins. The store cannot be read after this. It is only weighed.
 */
const dropDeletedText = (store: TreeStore): TreeStore => {
  for (const run of runsOf(store)) if (run.deleted) run.content = ''
  return store
}

/** The snapshot with the characters of deleted items taken out of `text`. `deleted` still says how many there were. */
const withoutDeletedText = (snapshot: Snapshot): Snapshot => ({
  ...snapshot,
  runs: snapshot.runs.map((run): SnapshotRun => {
    if (run.deleted.length === 0) return run
    const chars = [...run.text]
    let text = ''
    let at = 0
    run.deleted.forEach((n, i) => {
      if (i % 2 === 0) text += chars.slice(at, at + n).join('')
      at += n
    })
    return { ...run, text }
  }),
})

const sizes = (snapshot: Snapshot): { json: number; gzip: number } => {
  const json = JSON.stringify(snapshot)
  return { json: bytesOf(json), gzip: gzipSync(json).length }
}

/** Bytes of the `hello` a client sends when it holds `version`. The ID and the document name have the length the page uses. */
const helloBytes = (algorithm: string, version: Version): number =>
  bytesOf(encode({ v: PROTOCOL_VERSION, algorithm, t: 'hello', doc: 'a1b2c3d4e5f6a7b8', agent: 'a1b2c3d4e5f6', version }))

const replay = (name: string, store: () => TreeStore): { doc: Doc; title: string } => {
  if (CONCURRENT.has(name)) {
    const trace = loadConcurrentTrace(name)
    return { doc: replayConcurrent(trace, store), title: `${name} (${trace.numAgents} agents, ${count(trace.txns.length)} transactions)` }
  }
  const trace = loadSequentialTrace(name)
  const doc = new Doc('ann', { store })
  replayLocal(doc, trace)
  if (doc.text() !== trace.endContent) throw new Error(`${name} does not end with the trace's endContent`)
  return { doc, title: `${name} (1 agent, ${count(trace.txns.length)} transactions)` }
}

const report = (name: string): void => {
  // The first store made is the one of the document that is returned.
  const stores: Recording[] = []
  const { doc, title } = replay(name, () => {
    const store = new Recording()
    stores.push(store)
    return store
  })
  const store = stores[0]!
  const snapshot = doc.snapshot()
  console.log(`\n${title}`)

  let items = 0
  let dead = 0
  for (const item of decodeRuns(snapshot.runs)) {
    items++
    if (item.deleted) dead++
  }
  line('items', count(items))
  line('tombstones (deleted items)', `${count(dead)} (${share(dead, items)})`)

  let storeRuns = 0
  let deadStoreRuns = 0
  let deadUnits = 0
  for (const run of runsOf(store)) {
    storeRuns++
    if (run.deleted) {
      deadStoreRuns++
      deadUnits += run.content.length
    }
  }
  line('runs in the store', count(storeRuns))
  line('runs in the store that are deleted', `${count(deadStoreRuns)} (${share(deadStoreRuns, storeRuns)})`)
  line('UTF-16 units of text in deleted runs of the store', count(deadUnits))

  const allDead = snapshot.runs.filter((run) => run.deleted.length === 2 && run.deleted[0] === 0).length
  const someDead = snapshot.runs.filter((run) => run.deleted.length > 0).length - allDead
  line('runs in the snapshot', count(snapshot.runs.length))
  line('runs in the snapshot that are all deleted', `${count(allDead)} (${share(allDead, snapshot.runs.length)})`)
  line('runs in the snapshot that are partly deleted', `${count(someDead)} (${share(someDead, snapshot.runs.length)})`)

  const full = sizes(snapshot)
  const lean = sizes(withoutDeletedText(snapshot))
  line('snapshot JSON, with the deleted text', `${count(full.json)} bytes`)
  line('snapshot JSON, without it', `${count(lean.json)} bytes (${share(full.json - lean.json, full.json)} smaller)`)
  line('snapshot gzip, with the deleted text', `${count(full.gzip)} bytes`)
  line('snapshot gzip, without it', `${count(lean.gzip)} bytes (${share(full.gzip - lean.gzip, full.gzip)} smaller)`)

  const agents = Object.keys(snapshot.version).length
  line('agents in the version vector', count(agents))
  line('bytes of a hello that carries it', count(helloBytes(doc.algorithm, snapshot.version)))

  // Heap last, and only strings kept from above: the documents and the first store are garbage by now.
  const calls = JSON.stringify(store.calls)
  const saved = JSON.stringify(snapshot)
  stores.length = 0
  const edited = heapOf(() => fromCalls(calls))
  const editedLean = heapOf(() => dropDeletedText(fromCalls(calls)))
  const joined = heapOf(() => fromSnapshot(saved))
  const joinedLean = heapOf(() => dropDeletedText(fromSnapshot(saved)))
  console.log(`  Heap, median of ${HEAP_RUNS} (changes a little from run to run):`)
  line('store built by the edits, with the deleted text', mb(edited))
  line('store built by the edits, without it', `${mb(editedLean)} (${share(edited - editedLean, edited)} smaller)`)
  line('store loaded from the snapshot, with the deleted text', mb(joined))
  line('store loaded from the snapshot, without it', `${mb(joinedLean)} (${share(joined - joinedLean, joined)} smaller)`)
}

console.log('Dipper: what the text of deleted characters costs')
console.log(`Node ${process.version}`)
for (const name of values.trace.split(',')) report(name)

// The traces have one and two agents. A document that people open in a browser gets one agent for every page load
// that edited, so its version vector is much longer. This shows how the hello grows with it.
console.log('\nA hello by the number of agents in the version vector (IDs of 12 hex digits, as the page makes them):')
for (const agents of [1, 100, 1_000, 10_000, 50_000]) {
  const version: Record<string, number> = {}
  for (let i = 0; i < agents; i++) version[i.toString(16).padStart(12, '0')] = 1_000
  line(`${count(agents)} ${agents === 1 ? 'agent' : 'agents'}`, `${count(helloBytes('fuguemax', version))} bytes`)
}
