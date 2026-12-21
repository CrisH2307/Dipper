/**
 * How long one undo and one redo take, for a paste and for a cut, next to
 * the paste and the cut themselves.
 *
 * Undo makes one op per character, so its cost grows with the size of the
 * action it takes back. The target is one frame, 16 ms, for 10,000
 * characters (NFR12). The document holds 100,000 characters before the
 * action, and a change listener is attached, as an editor would have one.
 *
 *   node packages/core/bench/undo.ts [--sizes 1000,10000,50000]
 */
import { Doc, UndoManager } from '../src/index.ts'

const arg = process.argv.indexOf('--sizes')
const sizes = (arg > 0 ? process.argv[arg + 1]! : '1000,10000,50000').split(',').map(Number)
const BASE = 100_000

const fresh = (): { doc: Doc; undo: UndoManager } => {
  const doc = new Doc('ann')
  doc.insert(0, 'x'.repeat(BASE))
  doc.onChange(() => {})
  return { doc, undo: new UndoManager(doc) }
}

const timed = (run: () => void): number => {
  const start = performance.now()
  run()
  return performance.now() - start
}

/** Median of five runs, each on a fresh document. */
const median = (run: () => number): string => {
  const times = Array.from({ length: 5 }, run).sort((x, y) => x - y)
  return times[2]!.toFixed(2).padStart(10)
}

type Timed = 'edit' | 'undo' | 'redo'

const paste = (size: number, what: Timed): number => {
  const { doc, undo } = fresh()
  const text = 'p'.repeat(size)
  if (what === 'edit') return check(doc, BASE + size, timed(() => doc.insert(BASE / 2, text)))
  undo.record(doc.insert(BASE / 2, text))
  if (what === 'undo') return check(doc, BASE, timed(() => undo.undo()))
  undo.undo()
  return check(doc, BASE + size, timed(() => undo.redo()))
}

const cut = (size: number, what: Timed): number => {
  const { doc, undo } = fresh()
  if (what === 'edit') return check(doc, BASE - size, timed(() => doc.delete(BASE / 2, size)))
  const removed = [{ anchor: doc.anchorAt(BASE / 2), text: 'x'.repeat(size) }]
  undo.record(doc.delete(BASE / 2, size), removed)
  if (what === 'undo') return check(doc, BASE, timed(() => undo.undo()))
  undo.undo()
  return check(doc, BASE - size, timed(() => undo.redo()))
}

const check = (doc: Doc, length: number, ms: number): number => {
  if (doc.length !== length) throw new Error(`expected ${length} characters, found ${doc.length}`)
  return ms
}

console.log(`node ${process.version}, document of ${BASE} characters, median of 5, in ms`)
console.log('characters      paste  undo paste  redo paste        cut   undo cut   redo cut')
for (const size of sizes) {
  const row = (['edit', 'undo', 'redo'] as const).map((what) => median(() => paste(size, what)))
  row.push(...(['edit', 'undo', 'redo'] as const).map((what) => median(() => cut(size, what))))
  console.log(`${String(size).padStart(10)}  ${row.join('  ')}`)
}
