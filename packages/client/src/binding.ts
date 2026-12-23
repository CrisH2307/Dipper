import { Annotation, ChangeSet, Compartment, EditorState, Text, Transaction } from '@codemirror/state'
import type { ChangeSpec, EditorSelection, Extension, StateEffect, TransactionSpec } from '@codemirror/state'
import type { Doc, Op, Removed, TextChange } from '@dipper/core'
import { codePointCount, codePointToUtf16, isLoneSurrogate, splitsPair, unitsAt } from './text/codepoints.ts'
import { applyRecorded } from './text/diff.ts'
import type { RecordEdit, TextEdit } from './text/diff.ts'
import { PairIndex } from './text/pairs.ts'

/**
 * The link between a CodeMirror state and a `Doc`, in both directions. It
 * uses `@codemirror/state` only, so it runs and is tested in Node with no
 * DOM. `editor-cm.ts` adds the view on top.
 *
 *   local:  transaction -> code point edits -> `doc.delete` and `doc.insert`
 *   remote: `TextChange`s of one call on the `Doc` -> one CodeMirror transaction, tagged `fromDoc`
 *
 * The invariant both directions keep: the editor text equals `doc.text()`
 * after every transaction and after every call on the `Doc`.
 */

/** Tags a transaction that replays a change the `Doc` already holds, so it is not sent back into the `Doc`. */
export const fromDoc = Annotation.define<boolean>()

/**
 * Text for CodeMirror with `\n` as the only line break. Handing CodeMirror a
 * plain string would also turn `\r` into a line break, and the editor would
 * no longer hold the same characters as the `Doc`.
 */
export const toText = (text: string): Text => Text.of(text.split('\n'))

/**
 * Code points between two offsets. With `pairs`, the pair positions of the
 * whole text, no text is read. Neither offset may cut a pair in half.
 */
export const countCodePoints = (text: Text, from: number, to: number, pairs?: PairIndex): number => {
  if (pairs !== undefined) return pairs.indexOf(to) - pairs.indexOf(from)
  let count = 0
  // Chunks are whole lines or line breaks, so a pair is never cut by a chunk edge unless `from` or `to` cut it.
  for (const cursor = text.iterRange(from, to); !cursor.next().done; ) count += codePointCount(cursor.value)
  return count
}

const splitsPairAt = (text: Text, offset: number): boolean =>
  offset > 0 && offset < text.length && splitsPair(text.sliceString(offset - 1, offset + 1), 1)

/**
 * UTF-16 offset of the code point with this index. With `pairs`, the pair
 * positions of the whole text, no text is read: the offset is the index plus
 * the pairs before it. Without, it scans from the start: O(document).
 */
export const offsetOfCodePoint = (text: Text, index: number, pairs?: PairIndex): number => {
  if (pairs !== undefined) {
    const offset = pairs.offsetOf(index)
    if (offset > text.length) throw new RangeError(`code point ${index} is past the end of the editor text`)
    return offset
  }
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
 *
 * `pairs` holds the pair positions of the document before the transaction.
 */
export const localEdits = (tr: Transaction, pairs?: PairIndex): TextEdit[] => {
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
    index += countCodePoints(before, offset, fromA, pairs)
    const deleteCount = countCodePoints(before, fromA, toA, pairs)
    edits.push({ pos: index, deleteCount, insert: after.sliceString(fromB, toB) })
    index += deleteCount
    offset = toA
  })
  return edits
}

/**
 * One change reported by the `Doc` as a CodeMirror change. `text` is the
 * editor document before the change and `pairs` its pair positions.
 */
export const remoteChange = (change: TextChange, text: Text, pairs?: PairIndex): ChangeSpec => {
  // A snapshot replaces whatever the editor shows with the whole document text.
  if (change.kind === 'load') return { from: 0, to: text.length, insert: toText(change.text) }
  const from = offsetOfCodePoint(text, change.pos, pairs)
  if (change.kind === 'ins') return { from, insert: toText(change.text) }
  if (from >= text.length) throw new RangeError(`code point ${change.pos} is past the end of the editor text`)
  return { from, to: from + unitsAt(text.sliceString(from, Math.min(from + 2, text.length)), 0) }
}

/**
 * The changes one call on the `Doc` reported, collected until the call ends
 * and then given to the editor as one transaction. A view redraws once per
 * transaction, so 500 ops that arrive in one message cost one redraw, not 500.
 *
 * Each change names a position in the text as it is after the changes before
 * it. So the text is carried along change by change, and so is the selection:
 * the caret ends up where it would if each change were a transaction of its own.
 */
export class RemoteBatch {
  /** The editor document the first change applies to. */
  readonly base: Text
  /** Text and selection after every change in `sets` but `ahead`. */
  private text: Text
  private selection: EditorSelection
  private readonly sets: ChangeSet[] = []
  /** The newest change while `text` and `selection` do not count it yet. Most calls report one change, and then they never have to. */
  private ahead: ChangeSet | null = null

  constructor(state: EditorState) {
    this.base = state.doc
    this.text = state.doc
    this.selection = state.selection
  }

  private catchUp(): void {
    if (this.ahead === null) return
    this.text = this.ahead.apply(this.text)
    // A caret keeps the character on its left, so an insert exactly at the caret lands after it.
    this.selection = this.selection.map(this.ahead)
    this.ahead = null
  }

  /** `pairs` holds the pair positions of the text before this change. */
  add(change: TextChange, pairs?: PairIndex): void {
    this.catchUp()
    this.ahead = ChangeSet.of(remoteChange(change, this.text, pairs), this.text.length)
    this.sets.push(this.ahead)
  }

  /** The one transaction that applies every change added. `selection` is the editor's selection before it. */
  spec(selection: EditorSelection): TransactionSpec {
    const annotations = [fromDoc.of(true), Transaction.remote.of(true), Transaction.addToHistory.of(false)]
    // No filter may drop or rewrite a change the `Doc` has already applied.
    if (this.sets.length === 1) return { changes: this.sets[0]!, annotations, filter: false }
    this.catchUp()
    const changes = composeAll(this.sets)
    return {
      changes,
      // CodeMirror maps the selection through the changes as a whole. Where that differs from change by change, say where it goes.
      ...(this.selection.eq(selection.map(changes)) ? {} : { selection: this.selection }),
      annotations,
      filter: false,
    }
  }
}

/**
 * One change set equal to applying `sets` in order. Joined in pairs, then
 * pairs of pairs: joining two sets costs their sizes, so adding them one by
 * one to a growing set would cost the square of their number when each
 * touches a different place.
 */
const composeAll = (sets: ChangeSet[]): ChangeSet => {
  while (sets.length > 1) {
    const joined: ChangeSet[] = []
    for (let i = 0; i < sets.length; i += 2) joined.push(i + 1 < sets.length ? sets[i]!.compose(sets[i + 1]!) : sets[i]!)
    sets = joined
  }
  return sets[0]!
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

/**
 * Drops every local change of the text. Changes from the document never
 * come by here: they are dispatched past all filters (`filter: false` in
 * `spec` above), so a reader's page goes on showing what the others write.
 */
const noLocalEdits = EditorState.transactionFilter.of((tr) => (tr.docChanged ? [] : tr))

/**
 * One slot in the editor state that holds "read only" or nothing, so it can
 * be switched while the editor runs. `EditorState.readOnly` makes CodeMirror
 * itself ignore typing, paste and cut. `noLocalEdits` is the second lock,
 * for anything else that tries to change the text: a change that got through
 * would exist in this page alone, never reach the relay, and show a reader
 * a document nobody else has.
 */
const readOnlySlot = new Compartment()
const readOnlyOr = (on: boolean): Extension => (on ? [EditorState.readOnly.of(true), noLocalEdits] : [])

/** The effect that makes a bound editor read only, or lets it take edits again. */
export const setReadOnly = (on: boolean): StateEffect<unknown> => readOnlySlot.reconfigure(readOnlyOr(on))

/** Extensions every bound editor state needs. */
export const bindingExtension: Extension = [noLoneSurrogates, readOnlySlot.of(readOnlyOr(false))]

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
  /** Where the surrogate pairs sit in the editor text, kept in step with it. To read, not to change. */
  readonly pairs: PairIndex
  /** Stop following the `Doc`. */
  destroy(): void
}

/**
 * Bind an editor to a `Doc`. The editor must already show `doc.text()` (use
 * `toText`) and include `bindingExtension`. `record` is told about each
 * transaction that changed the `Doc`, once, for the undo list.
 */
export const bindDoc = (doc: Doc, host: BindingHost, record?: RecordEdit): Binding => {
  const start = doc.text()
  if (host.state().doc.toString() !== start) throw new Error('the editor must start with the text of the document')
  // Follows every change below, local or remote, so no position has to be found by reading the text.
  const pairs = PairIndex.of(start)
  // Each pair is one unit more than its one code point. Both lengths are O(1) to read, so this costs nothing.
  const check = (text: Text): void => {
    if (text.length !== doc.length + pairs.size) throw new Error('the pair positions do not match the editor text')
  }
  // True while the editor's own change is being written into the `Doc`, so it is not replayed into the editor.
  let writing = false
  // The changes of the call on the `Doc` that is running now, which the editor has not been given yet.
  let batch: RemoteBatch | null = null

  const stopChanges = doc.onChange((change) => {
    if (writing) return
    batch ??= new RemoteBatch(host.state())
    batch.add(change, pairs)
    if (change.kind === 'load') pairs.load(change.text)
    else if (change.kind === 'ins') pairs.splice(change.pos, 0, change.text)
    else pairs.splice(change.pos, 1, '')
  })
  const stopSettled = doc.onSettled(() => {
    if (batch === null) return
    const done = batch
    batch = null
    const state = host.state()
    if (state.doc !== done.base) throw new Error('the editor text changed while changes from the document were waiting')
    host.dispatch(done.spec(state.selection))
    check(host.state().doc)
  })

  return {
    handle(tr) {
      if (!tr.docChanged || tr.annotation(fromDoc) === true) return []
      // Neither the `Doc` nor the pair positions have taken this transaction yet.
      const edits = localEdits(tr, pairs)
      const before = tr.startState.doc
      const made: Op[][] = []
      const removed: Removed[] = []
      writing = true
      try {
        for (let i = edits.length - 1; i >= 0; i--) {
          const edit = edits[i]!
          // The pair positions have taken only the edits behind this one, so offsets up to its end are still those of `before`.
          const deleted =
            edit.deleteCount === 0
              ? ''
              : before.sliceString(offsetOfCodePoint(before, edit.pos, pairs), offsetOfCodePoint(before, edit.pos + edit.deleteCount, pairs))
          const done = applyRecorded(doc, edit, deleted)
          made.push(done.ops)
          for (const run of done.removed) removed.push(run)
          pairs.splice(edit.pos, edit.deleteCount, edit.insert)
        }
      } finally {
        writing = false
      }
      check(tr.newDoc)
      const ops = made.flat()
      // One transaction is one action, however many places it changed.
      if (ops.length > 0) record?.(ops, removed)
      return ops
    },
    pairs,
    destroy() {
      stopChanges()
      stopSettled()
    },
  }
}
