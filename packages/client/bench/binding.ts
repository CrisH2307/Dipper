/**
 * What the CodeMirror binding costs per op as the document grows.
 *
 * An editor state is bound to a `Doc` with no view and no browser, the way
 * the binding tests do it. Then 2,000 single characters arrive from another
 * replica at the end of the text, and 2,000 are typed at the end. Each is one
 * transaction, as in a live session. The same is done with one emoji at the
 * start of the text, which forces every position to be found by a scan.
 *
 * A second table measures a large paste as the other tab receives it: 130,000
 * characters from another replica, handed to the document 500 ops at a time,
 * which is how the sync client receives them. It counts the transactions the
 * editor is given, because in a browser each one is also a redraw.
 *
 * A third table is the hard case for a text with emoji: one emoji on every
 * line, and the ops land in the middle of the text, so half of the emoji are
 * before them and half are after.
 *
 *   node packages/client/bench/binding.ts [--sizes 20000,100000,400000]
 */
import { EditorState } from '@codemirror/state'
import { Doc } from '@dipper/core'
import { bindDoc, bindingExtension, toText } from '../src/binding.ts'

const arg = process.argv.indexOf('--sizes')
const sizes = (arg > 0 ? process.argv[arg + 1]! : '20000,100000,400000').split(',').map(Number)
const OPS = 2000
// Lines of 80 characters, as in a text file. One line of 400,000 characters would measure how CodeMirror stores a long line.
const LINE = 'x'.repeat(79) + '\n'

const run = (size: number, first: string): { remote: number; typed: number } => {
  const source = new Doc('source')
  source.insert(0, first + LINE.repeat(Math.ceil(size / LINE.length)).slice(0, size - 1))
  const doc = new Doc('editor')
  doc.applyAll(source.allOps())
  let state = EditorState.create({ doc: toText(doc.text()), extensions: [bindingExtension] })
  const binding = bindDoc(doc, {
    state: () => state,
    dispatch: (spec) => {
      state = state.update(spec).state
    },
  })
  const incoming = source.insert(source.length, 'y'.repeat(OPS))

  let start = performance.now()
  // One call per op, as when another person types: each op arrives in a message of its own.
  for (const op of incoming) doc.apply(op)
  const remote = performance.now() - start

  start = performance.now()
  for (let i = 0; i < OPS; i++) {
    const tr = state.update({ changes: { from: state.doc.length, insert: 'z' } })
    state = tr.state
    binding.handle(tr)
  }
  const typed = performance.now() - start

  if (state.doc.toString() !== doc.text()) throw new Error('editor and document differ')
  binding.destroy()
  return { remote, typed }
}

/** Median of three runs. */
const median = (size: number, first: string): { remote: string; typed: string } => {
  const runs = [run(size, first), run(size, first), run(size, first)]
  const mid = (pick: (r: { remote: number; typed: number }) => number): string =>
    runs.map(pick).sort((a, b) => a - b)[1]!.toFixed(0).padStart(6)
  return { remote: mid((r) => r.remote), typed: mid((r) => r.typed) }
}

const MIDDLE = 100_000

/** `OPS` characters arrive in the middle of `MIDDLE` characters with an emoji on every line, then `OPS` are typed there. */
const runMiddle = (): { remote: number; typed: number } => {
  const lines = MIDDLE / 80
  const source = new Doc('source')
  source.insert(0, ('😀' + 'x'.repeat(78) + '\n').repeat(lines))
  const doc = new Doc('editor')
  doc.applyAll(source.allOps())
  let state = EditorState.create({ doc: toText(doc.text()), extensions: [bindingExtension] })
  const binding = bindDoc(doc, {
    state: () => state,
    dispatch: (spec) => {
      state = state.update(spec).state
    },
  })
  // The start of the middle line: 80 characters per line in the document, 81 units per line in the editor.
  const incoming = source.insert((lines / 2) * 80, 'y'.repeat(OPS))

  let start = performance.now()
  for (const op of incoming) doc.apply(op)
  const remote = performance.now() - start

  start = performance.now()
  for (let i = 0; i < OPS; i++) {
    const tr = state.update({ changes: { from: (lines / 2) * 81, insert: 'z' } })
    state = tr.state
    binding.handle(tr)
  }
  const typed = performance.now() - start

  if (state.doc.toString() !== doc.text()) throw new Error('editor and document differ')
  binding.destroy()
  return { remote, typed }
}

const PASTE = 130_000
const BATCH = 500

/** A paste of `PASTE` characters into an empty document, received `BATCH` ops at a time. */
const receivePaste = (text: string): { ms: number; transactions: number } => {
  const source = new Doc('source')
  const incoming = source.insert(0, text)
  const doc = new Doc('editor')
  let state = EditorState.create({ doc: toText(''), extensions: [bindingExtension] })
  let transactions = 0
  const binding = bindDoc(doc, {
    state: () => state,
    dispatch: (spec) => {
      state = state.update(spec).state
      transactions++
    },
  })
  const start = performance.now()
  for (let at = 0; at < incoming.length; at += BATCH) doc.applyAll(incoming.slice(at, at + BATCH))
  const ms = performance.now() - start
  if (state.doc.toString() !== doc.text()) throw new Error('editor and document differ')
  binding.destroy()
  return { ms, transactions }
}

console.log(`${OPS} ops at the end of the text, ms, median of 3`)
console.log('characters  text          remote   typed')
for (const size of sizes) {
  run(Math.min(size, 20000), 'x')
  for (const [label, first] of [
    ['no emoji', 'x'],
    ['one emoji', '😀'],
  ] as const) {
    const { remote, typed } = median(size, first)
    console.log(`${String(size).padEnd(11)} ${label.padEnd(12)} ${remote}  ${typed}`)
  }
}

console.log(`\na paste of ${PASTE} characters received ${BATCH} ops at a time, ms, median of 3`)
console.log('text          transactions      ms')
const line = (i: number): string => `${String(i).padStart(5, '0')} ${'abcdefghij'.repeat(8).slice(0, 73)}\n`
const plain = Array.from({ length: PASTE / 80 }, (_, i) => line(i)).join('')
for (const [label, text] of [
  ['no emoji', plain],
  ['one emoji', '😀' + plain.slice(1)],
] as const) {
  receivePaste(text.slice(0, 4000))
  const runs = [receivePaste(text), receivePaste(text), receivePaste(text)].sort((a, b) => a.ms - b.ms)
  console.log(`${label.padEnd(12)} ${String(runs[1]!.transactions).padStart(13)}  ${runs[1]!.ms.toFixed(0).padStart(6)}`)
}

console.log(`\n${OPS} ops in the middle of ${MIDDLE} characters with an emoji on every line (${MIDDLE / 80} emoji), ms, median of 3`)
console.log('remote   typed')
const middle = [runMiddle(), runMiddle(), runMiddle()]
const mid = (pick: (r: { remote: number; typed: number }) => number): string =>
  middle.map(pick).sort((a, b) => a - b)[1]!.toFixed(0).padStart(6)
console.log(`${mid((r) => r.remote)}  ${mid((r) => r.typed)}`)
