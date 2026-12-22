/**
 * How long a document takes to start over (`Doc.startOver`), next to loading
 * the same snapshot into an empty document.
 *
 * The relay holds the whole automerge-paper trace. The client saw the first
 * half of it, then typed some characters of its own while away. It starts
 * over from the relay's snapshot and keeps what it typed. A change listener
 * is attached, as an editor would have one.
 *
 *   node packages/core/bench/start-over.ts [--kept 0,100,1000,10000]
 */
import { Doc } from '../src/index.ts'
import type { Op, Snapshot } from '../src/index.ts'
import { loadSequentialTrace, replayLocal } from './trace.ts'

const arg = process.argv.indexOf('--kept')
const kept = (arg > 0 ? process.argv[arg + 1]! : '0,100,1000,10000').split(',').map(Number)

const trace = loadSequentialTrace('automerge-paper')
const relay = new Doc('relay')
replayLocal(relay, trace)
const all = relay.allOps()
const half = all.slice(0, all.length >> 1)
// Through JSON, as it arrives.
const snapshot = JSON.parse(JSON.stringify(relay.snapshot())) as Snapshot

/** A client that saw the first half of the trace and then typed `own` characters at its end. */
const away = (own: number): Doc => {
  const doc = new Doc('ann')
  doc.applyAll(half as Op[])
  if (own > 0) doc.insert(doc.length, 'k'.repeat(own))
  doc.onChange(() => {})
  return doc
}

const timed = (run: () => void): number => {
  const start = performance.now()
  run()
  return performance.now() - start
}

/** Median of five runs, each on a document made for it by `make`. */
const median = <T>(make: () => T, run: (made: T) => void): string => {
  const times = Array.from({ length: 5 }, () => {
    const made = make()
    return timed(() => run(made))
  }).sort((x, y) => x - y)
  return times[2]!.toFixed(1).padStart(12)
}

console.log(`automerge-paper: ${all.length} ops, ${relay.length} characters shown, snapshot of ${JSON.stringify(snapshot).length} bytes, Node ${process.version}`)
console.log(`${'kept ops'.padStart(10)} ${'start over ms'.padStart(14)}`)
for (const own of kept) {
  const ms = median(
    () => away(own),
    (doc) => {
      doc.startOver(snapshot, [])
      if (doc.length !== relay.length + own) throw new Error(`expected ${relay.length + own} characters, got ${doc.length}`)
    },
  )
  console.log(`${String(own).padStart(10)} ${ms.padStart(14)}`)
}
const load = median(
  () => new Doc('new'),
  (doc) => {
    doc.loadSnapshot(snapshot)
  },
)
console.log(`\nloading the same snapshot into an empty document: ${load.trim()} ms`)
