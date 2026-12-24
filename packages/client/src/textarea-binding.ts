import type { Doc, Op } from '@dipper/core'
import { codePointToUtf16, toWellFormed, unitsAt } from './text/codepoints.ts'
import { applyRecorded, diffText } from './text/diff.ts'
import type { RecordEdit } from './text/diff.ts'

/**
 * The link between a textarea and a `Doc`, without the DOM: the textarea is
 * reached through `TextareaHost`, so this file runs and is tested in Node.
 * `editor-textarea.ts` plugs in the real element.
 *
 * A textarea reports no change ranges. On every input the new value is
 * diffed against the value last seen, which gives one contiguous edit.
 */
export interface TextareaHost {
  /** Current value and selection, in UTF-16 offsets. */
  read(): { value: string; start: number; end: number }
  /** Replace value and selection. */
  write(value: string, start: number, end: number): void
}

export interface TextareaBinding {
  /** Call on every `input` event. Returns the ops the edit made. */
  input(): Op[]
  /** An input method starts composing. */
  compositionStart(): void
  /** The composition has ended and its last input is over. */
  compositionEnd(): void
  /** Stop following the `Doc`. */
  destroy(): void
}

/**
 * Where a selection edge at `pos` ends up after a change at `at` that
 * removed `removed` units and inserted `inserted`. At a tie, `stick` says
 * which side of the inserted text the edge stays on: -1 before it, 1 after.
 * A caret uses -1, so it keeps the character on its left.
 */
export const mapOffset = (pos: number, at: number, removed: number, inserted: number, stick: -1 | 1): number => {
  if (pos < at || (pos === at && (removed > 0 || stick < 0))) return pos
  if (pos < at + removed) return at
  return pos - removed + inserted
}

/**
 * Bind a textarea to a `Doc`. Writes the document text into the textarea
 * first. `record` is told about each input that changed the `Doc`, for the undo list.
 */
export const bindTextarea = (doc: Doc, host: TextareaHost, record?: RecordEdit): TextareaBinding => {
  /** The value the textarea is known to show. Equal to `doc.text()` between events. */
  let shown = doc.text()
  host.write(shown, 0, 0)
  // True while the textarea's own edit is being written into the `Doc`, so it is not replayed into the textarea.
  let writing = false

  const input = (): Op[] => {
    const { value, start, end } = host.read()
    // Same length, so the selection stays valid.
    const clean = toWellFormed(value)
    if (clean !== value) host.write(clean, start, end)
    const before = shown
    const edit = diffText(before, clean, end)
    shown = clean
    if (edit === null) return []
    const from = codePointToUtf16(before, edit.pos)
    const deleted = edit.deleteCount === 0 ? '' : before.slice(from, from + codePointToUtf16(before.slice(from), edit.deleteCount))
    writing = true
    try {
      const done = applyRecorded(doc, edit, deleted)
      record?.(done.ops, done.removed)
      return done.ops
    } finally {
      writing = false
    }
  }

  // Where the selection will be once the changes of the running call on the `Doc` are written. Null between calls.
  let waiting: { start: number; end: number } | null = null

  const stopChanges = doc.onChange((change) => {
    if (writing) return
    if (waiting === null) {
      const { start, end } = host.read()
      waiting = { start, end }
    }
    // Built from `shown`, not from the textarea: whatever happens, the textarea ends up showing the document.
    const { start, end } = waiting
    if (change.kind === 'load') {
      // A snapshot replaces the whole text. The selection is kept where it still fits.
      shown = change.text
      waiting = { start: Math.min(start, shown.length), end: Math.min(end, shown.length) }
      return
    }
    const at = codePointToUtf16(shown, change.pos)
    const removed = change.kind === 'del' ? unitsAt(shown, at) : 0
    const inserted = change.kind === 'ins' ? change.text : ''
    shown = shown.slice(0, at) + inserted + shown.slice(at + removed)
    // A selection does not grow by text inserted at its edges. A caret stays before it.
    const startStick = start === end ? -1 : 1
    waiting = { start: mapOffset(start, at, removed, inserted.length, startStick), end: mapOffset(end, at, removed, inserted.length, -1) }
  })
  // Setting the value of a textarea lays its whole text out again, so it is set once per call, not once per op.
  const stopSettled = doc.onSettled(() => {
    if (waiting === null) return
    const { start, end } = waiting
    waiting = null
    host.write(shown, start, end)
  })

  return {
    input,
    compositionStart() {},
    compositionEnd() {},
    destroy() {
      stopChanges()
      stopSettled()
    },
  }
}
