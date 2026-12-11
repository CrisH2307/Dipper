/**
 * What the CodeMirror binding costs per op as the document grows.
 *
 * An editor state is bound to a `Doc` with no view and no browser, the way
 * the binding tests do it. Then 2,000 single characters arrive from another
 * replica at the end of the text, and 2,000 are typed at the end. Each is one
 * transaction, as in a live session. The same is done with one emoji at the
 * start of the text, which forces every position to be found by a scan.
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
  doc.applyAll(incoming)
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
