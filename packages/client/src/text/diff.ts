import type { Doc, Op, Removed } from '@dipper/core'
import { codePointCount, splitsPair } from './codepoints.ts'

/** One edit in code points: delete `deleteCount` characters at `pos`, then insert `insert` there. */
export interface TextEdit {
  readonly pos: number
  readonly deleteCount: number
  readonly insert: string
}

/**
 * The one contiguous edit that turns `before` into `after`, found by
 * stripping the longest common prefix and then the longest common suffix. A
 * textarea reports no change ranges, only its new value, so this is how the
 * fallback editor recovers what the user did. Returns null when nothing
 * changed.
 *
 * With repeated characters the answer is ambiguous: typing an `a` anywhere
 * inside `aaa` gives the same new value. `caret` (the UTF-16 caret offset
 * after the input) settles it. Typing and deleting both leave the caret at
 * the end of the changed span, so the span is slid left until it ends at the
 * caret, when that still explains the change. The edit stays minimal: the
 * hint only picks among equally small answers.
 *
 * The edit never cuts a surrogate pair in half: a boundary that would is
 * moved outward by one unit.
 */
export const diffText = (before: string, after: string, caret?: number): TextEdit | null => {
  if (before === after) return null
  const max = Math.min(before.length, after.length)
  let prefix = 0
  while (prefix < max && before.charCodeAt(prefix) === after.charCodeAt(prefix)) prefix++
  let suffix = 0
  while (suffix < max - prefix && before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)) suffix++

  if (caret !== undefined) {
    const wanted = after.length - caret
    if (wanted > suffix && wanted <= prefix + suffix && before.endsWith(after.slice(caret))) {
      prefix -= wanted - suffix
      suffix = wanted
    }
  }

  if (splitsPair(before, prefix) || splitsPair(after, prefix)) prefix--
  if (splitsPair(before, before.length - suffix) || splitsPair(after, after.length - suffix)) suffix--

  return {
    pos: codePointCount(before.slice(0, prefix)),
    deleteCount: codePointCount(before.slice(prefix, before.length - suffix)),
    insert: after.slice(prefix, after.length - suffix),
  }
}

/**
 * Write one edit into `doc`: the delete first, then the insert at the same
 * place. Both editor bindings go through here, so they cannot disagree on
 * the order. Returns the ops that made.
 */
export const applyEdit = (doc: Doc, edit: TextEdit): Op[] => {
  const deleted: Op[] = edit.deleteCount > 0 ? doc.delete(edit.pos, edit.deleteCount) : []
  if (edit.insert === '') return deleted
  // Joined with `concat`, not `push(...ops)`: a paste is one op per character, and spreading
  // more than about 120,000 arguments overflows the call stack.
  return deleted.concat(doc.insert(edit.pos, edit.insert))
}

/** Told about every local action: the ops it made and the text it deleted, as an undo list needs them. */
export type RecordEdit = (ops: Op[], removed: Removed[]) => void

/**
 * `applyEdit`, and with it what an undo list has to know about the delete.
 * `deleted` is the text the edit takes out. The caller reads it from the
 * editor, which still shows it. The place is read here, before the delete.
 */
export const applyRecorded = (doc: Doc, edit: TextEdit, deleted: string): { ops: Op[]; removed: Removed[] } => {
  const removed: Removed[] = edit.deleteCount > 0 ? [{ anchor: doc.anchorAt(edit.pos), text: deleted }] : []
  return { ops: applyEdit(doc, edit), removed }
}
