import { Annotation, EditorState, Text, Transaction } from '@codemirror/state'
import type { Extension, TransactionSpec } from '@codemirror/state'
import type { Doc, Op, TextChange } from '@dipper/core'
import { codePointCount, codePointToUtf16, isLoneSurrogate, splitsPair, unitsAt } from './text/codepoints.ts'
import type { TextEdit } from './text/diff.ts'

/**
 * The link between a CodeMirror state and a `Doc`, in both directions. It
 * uses `@codemirror/state` only, so it runs and is tested in Node with no
 * DOM. `editor-cm.ts` adds the view on top.
 *
 *   local:  transaction -> code point edits -> `doc.delete` and `doc.insert`
 *   remote: `TextChange` from the `Doc` -> CodeMirror change, tagged `fromDoc`
 *
 * The invariant both directions keep: the editor text equals `doc.text()`
 * after every transaction and after every applied op.
 */

/** Tags a transaction that replays a change the `Doc` already holds, so it is not sent back into the `Doc`. */
export const fromDoc = Annotation.define<boolean>()

/**
 * Text for CodeMirror with `\n` as the only line break. Handing CodeMirror a
 * plain string would also turn `\r` into a line break, and the editor would
 * no longer hold the same characters as the `Doc`.
 */
export const toText = (text: string): Text => Text.of(text.split('\n'))

export const countCodePoints = (text: Text, from: number, to: number): number => {
  let count = 0
  // Chunks are whole lines or line breaks, so a pair is never cut by a chunk edge unless `from` or `to` cut it.
  for (const cursor = text.iterRange(from, to); !cursor.next().done; ) count += codePointCount(cursor.value)
  return count
}

const splitsPairAt = (text: Text, offset: number): boolean =>
  offset > 0 && offset < text.length && splitsPair(text.sliceString(offset - 1, offset + 1), 1)

/** UTF-16 offset of the code point with this index. Scans from the start: O(document). */
export const offsetOfCodePoint = (text: Text, index: number): number => {
  let offset = 0
  let left = index
  for (const cursor = text.iter(); left > 0 && !cursor.next().done; ) {
    const count = codePointCount(cursor.value)
    if (left <= count) return offset + codePointToUtf16(cursor.value, left)
    left -= count
    offset += cursor.value.length
  }
  if (left > 0) throw new RangeError(`code point ${index} is past the end of the editor text`)
  return offset
}

/**
 * The changes of one transaction as code point edits, in ascending order and
 * in the coordinates of the document before the transaction. Apply them from
 * last to first: then each edit lands at the position it names.
 *
 * A change that starts or ends inside a surrogate pair is widened to take the
 * whole pair, on either side of the change, so an edit never deletes or
 * inserts half a character.
 */
export const localEdits = (tr: Transaction): TextEdit[] => {
  const before = tr.startState.doc
  const after = tr.newDoc
  const edits: TextEdit[] = []
  let offset = 0
  let index = 0
  tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    // The unit before a change is the same unit in both documents, and so is the unit after it.
    if (splitsPairAt(before, fromA) || splitsPairAt(after, fromB)) {
      fromA--
      fromB--
    }
    if (splitsPairAt(before, toA) || splitsPairAt(after, toB)) {
      toA++
      toB++
    }
    index += countCodePoints(before, offset, fromA)
    const deleteCount = countCodePoints(before, fromA, toA)
    edits.push({ pos: index, deleteCount, insert: after.sliceString(fromB, toB) })
    index += deleteCount
    offset = toA
  })
  return edits
}

/**
 * The CodeMirror transaction for one change reported by the `Doc`. `text` is
 * the editor document before the change. The selection is left to CodeMirror,
 * which maps it through the change: a caret keeps the character on its left,
 * so a remote insert exactly at the caret lands after it.
 */
export const remoteSpec = (change: TextChange, text: Text): TransactionSpec => {
  const annotations = [fromDoc.of(true), Transaction.remote.of(true), Transaction.addToHistory.of(false)]
  // A snapshot replaces whatever the editor shows with the whole document text.
  if (change.kind === 'load') return { changes: { from: 0, to: text.length, insert: toText(change.text) }, annotations, filter: false }
  const from = offsetOfCodePoint(text, change.pos)
  if (change.kind === 'del' && from >= text.length) throw new RangeError(`code point ${change.pos} is past the end of the editor text`)
  return {
    changes: change.kind === 'ins' ? { from, insert: toText(change.text) } : { from, to: from + unitsAt(text.sliceString(from, Math.min(from + 2, text.length)), 0) },
    annotations,
    // No filter may drop or rewrite a change the `Doc` has already applied.
    filter: false,
  }
}

/**
 * Keeps lone surrogates out of the editor, and so out of the `Doc`. When a
 * local transaction leaves half a pair behind (a paste of broken text, or a
 * change that cuts an emoji in two), a follow-up change replaces that half
 * with U+FFFD in the same transaction.
 */
const noLoneSurrogates = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || tr.annotation(fromDoc) === true) return tr
  const doc = tr.newDoc
  const fixes: Array<{ from: number; to: number; insert: string }> = []
  let checked = -1
  tr.changes.iterChangedRanges((_fromA, _toA, fromB, toB) => {
    // Only the new text and the one unit on each side of it can have lost a partner.
    const first = Math.max(fromB - 1, checked + 1, 0)
    const last = Math.min(toB, doc.length - 1)
    if (first > last) return
    const base = Math.max(first - 1, 0)
    const slice = doc.sliceString(base, Math.min(last + 2, doc.length))
    for (let pos = first; pos <= last; pos++) {
      if (isLoneSurrogate(slice, pos - base)) fixes.push({ from: pos, to: pos + 1, insert: '�' })
    }
    checked = last
  })
  return fixes.length === 0 ? tr : [tr, { changes: fixes, sequential: true }]
})

/** Extensions every bound editor state needs. */
export const bindingExtension: Extension = [noLoneSurrogates]

/** What the binding needs from the editor: `EditorView` in the browser, a bare `EditorState` in tests. */
export interface BindingHost {
  state(): EditorState
  dispatch(spec: TransactionSpec): void
}

export interface Binding {
  /**
   * Feed every transaction the editor has applied, in order. Document changes
   * made in the editor go into the `Doc`. Returns the ops that made.
   */
  handle(tr: Transaction): Op[]
  /** Stop following the `Doc`. */
  destroy(): void
}

/**
 * Bind an editor to a `Doc`. The editor must already show `doc.text()` (use
 * `toText`) and include `bindingExtension`.
 */
export const bindDoc = (doc: Doc, host: BindingHost): Binding => {
  if (host.state().doc.toString() !== doc.text()) throw new Error('the editor must start with the text of the document')
  // True while the editor's own change is being written into the `Doc`, so it is not replayed into the editor.
  let writing = false

  const stop = doc.onChange((change) => {
    if (!writing) host.dispatch(remoteSpec(change, host.state().doc))
  })

  return {
    handle(tr) {
      if (!tr.docChanged || tr.annotation(fromDoc) === true) return []
      const edits = localEdits(tr)
      const ops: Op[] = []
      writing = true
      try {
        for (let i = edits.length - 1; i >= 0; i--) {
          const edit = edits[i]!
          if (edit.deleteCount > 0) ops.push(...doc.delete(edit.pos, edit.deleteCount))
          if (edit.insert !== '') ops.push(...doc.insert(edit.pos, edit.insert))
        }
      } finally {
        writing = false
      }
      return ops
    },
    destroy: stop,
  }
}
