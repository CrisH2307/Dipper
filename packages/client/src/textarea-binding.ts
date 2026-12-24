import type { Doc, Id, Op, Removed } from '@dipper/core'
import { codePointToUtf16, toWellFormed, unitsAt, utf16ToCodePoint } from './text/codepoints.ts'
import { applyRecorded, diffText } from './text/diff.ts'
import type { RecordEdit, TextEdit } from './text/diff.ts'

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
  /** An input method starts composing. Remote changes wait until `compositionEnd`. */
  compositionStart(): void
  /** The composition has ended. Call it after its last `input`, which some browsers send after `compositionend`. */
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
 * `applyRecorded` for an edit of the text the textarea shows, when that text
 * differs from the `Doc` by held remote changes. `ids` holds the ID of every
 * character the textarea shows, so the edit lands on its characters and not
 * on offsets that a remote change in between has moved. A character that a
 * remote delete already took is skipped: the `Doc` has no copy to take out.
 */
const editById = (doc: Doc, ids: readonly Id[], edit: TextEdit, deleted: string): { ops: Op[]; removed: Removed[] } => {
  const left = edit.pos === 0 ? null : ids[edit.pos - 1]!
  const chars = Array.from(deleted)
  const ops: Op[] = []
  const gone: string[] = []
  for (let i = 0; i < edit.deleteCount; i++) {
    const id = ids[edit.pos + i]!
    if (!doc.isVisible(id)) continue
    // `posOfAnchor` gives the place just after the character, so the character itself is one place before.
    ops.push(...doc.delete(doc.posOfAnchor(id)! - 1, 1))
    gone.push(chars[i]!)
  }
  // Just after the character on the left, so a remote insert that sits there stays behind the new text.
  // With an unknown character (a snapshot replaced the text) the offset is the best guess.
  const at = left === null ? 0 : (doc.posOfAnchor(left) ?? Math.min(edit.pos, doc.length))
  if (edit.insert !== '') ops.push(...doc.insert(at, edit.insert))
  return { ops, removed: gone.length === 0 ? [] : [{ anchor: left, text: gone.join('') }] }
}

/** The IDs after an edit: the characters it took out are gone, and the ones it put in stand at `pos`. */
const spliceIds = (ids: readonly Id[], pos: number, count: number, ops: readonly Op[]): Id[] => {
  const fresh: Id[] = []
  for (const op of ops) if (op.kind === 'ins') fresh.push(op.id)
  return ids.slice(0, pos).concat(fresh, ids.slice(pos + count))
}

/**
 * Bind a textarea to a `Doc`. Writes the document text into the textarea
 * first. `record` is told about each input that changed the `Doc`, for the undo list.
 *
 * During a composition the textarea keeps the text it showed, with the
 * composed text in it. A change from the `Doc` that arrives then is held,
 * and written once when the composition ends. Local input is not held: it
 * goes into the `Doc` at once, so the other tabs see the letters form.
 */
export const bindTextarea = (doc: Doc, host: TextareaHost, record?: RecordEdit): TextareaBinding => {
  /** The value the textarea shows. Equal to `doc.text()` between events, except while a composition holds changes. */
  let shown = doc.text()
  host.write(shown, 0, 0)
  // True while the textarea's own edit is being written into the `Doc`, so it is not replayed into the textarea.
  let writing = false
  // True between `compositionStart` and `compositionEnd`.
  let composing = false
  // True when a change from the `Doc` arrived during a composition, and the textarea does not show it yet.
  let held = false
  // The ID of every character the textarea shows, one per code point. Kept only while composing.
  let shownIds: Id[] | null = null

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
      // The edit's positions count the textarea's text. They are the `Doc`'s own only when no held change waits.
      const done = held && shownIds !== null ? editById(doc, shownIds, edit, deleted) : applyRecorded(doc, edit, deleted)
      if (shownIds !== null) shownIds = spliceIds(shownIds, edit.pos, edit.deleteCount, done.ops)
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
    // Nothing is written into the textarea while it composes. `compositionEnd` writes the held text.
    if (composing) {
      held = true
      return
    }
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
    compositionStart() {
      // The editor may cancel the end of the last composition and start a new one before it is done: the held text stays held.
      if (composing) return
      composing = true
      shownIds = doc.visibleIds()
    },
    compositionEnd() {
      if (!composing) return
      // Read while still composing, so the last input belongs to the composition's undo step.
      input()
      composing = false
      const ids = shownIds ?? []
      shownIds = null
      if (!held) return
      held = false
      const text = doc.text()
      const { start, end } = host.read()
      // The caret keeps the character on its left. A selection keeps the characters it covers, so text put at its edges stays out.
      const leftOf = (index: number): number => (index === 0 ? 0 : (doc.posOfAnchor(ids[index - 1]!) ?? Math.min(index, doc.length)))
      const rightOf = (index: number): number => {
        if (index >= ids.length) return doc.length
        const id = ids[index]!
        const at = doc.posOfAnchor(id) ?? Math.min(index, doc.length)
        return doc.isVisible(id) ? at - 1 : at
      }
      const startIndex = utf16ToCodePoint(shown, start)
      const endIndex = utf16ToCodePoint(shown, end)
      const from = start === end ? leftOf(startIndex) : rightOf(startIndex)
      const to = start === end ? from : Math.max(from, leftOf(endIndex))
      shown = text
      host.write(text, codePointToUtf16(text, from), codePointToUtf16(text, to))
    },
    destroy() {
      stopChanges()
      stopSettled()
    },
  }
}
