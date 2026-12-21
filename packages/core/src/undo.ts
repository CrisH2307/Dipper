import type { Doc } from './doc.ts'
import { idEquals, idKey } from './id.ts'
import type { Id, Op } from './types.ts'

/** Text a local delete took out, read before the delete. */
export interface Removed {
  /** `Doc.anchorAt(pos)` before the delete: the character left of the removed text, or null at the start. */
  readonly anchor: Id | null
  readonly text: string
}

export interface UndoOptions {
  /** How many actions are kept. Default `UNDO_LIMIT`. */
  readonly limit?: number
}

/** Actions kept by default. The oldest falls off, so a long session does not grow memory without limit. */
export const UNDO_LIMIT = 500

/**
 * Characters an action put in. `ids[i]` holds `chars[i]`. The IDs can change:
 * a character an undo brings back is a new item with a new ID, see `rename`.
 */
interface Inserted {
  readonly kind: 'ins'
  readonly ids: Id[]
  readonly chars: readonly string[]
}

/** One run of text an action took out, with the IDs its characters had. The anchor can change, see `rename`. */
interface Part {
  anchor: Id | null
  readonly text: string
  readonly targets: readonly Id[]
}

interface Deleted {
  readonly kind: 'del'
  readonly parts: readonly Part[]
}

/** One action, as the steps it took, in order. */
type Entry = ReadonlyArray<Inserted | Deleted>

/**
 * Undo and redo for the local edits of one `Doc`.
 *
 * Undo never takes an op back. It makes new ops, like any edit, and finds
 * what to change by ID, not by position: positions move when other replicas
 * edit, IDs do not. So undo touches only what this replica did, and the
 * relay, the protocol and the other replicas see ordinary ops.
 *
 *   undo of an insert: delete each of its characters that is still visible
 *   undo of a delete:  insert the same text again, after the nearest visible character to its left
 *   redo:              the undo of the undo, by the same two rules
 *
 * Only what `record` is given can be undone, and `record` takes local ops
 * only. No clock and no randomness: grouping keystrokes by time is the
 * caller's job.
 */
export class UndoManager {
  private readonly doc: Doc
  private readonly limit: number
  private readonly undone: Entry[] = []
  private readonly done: Entry[] = []

  constructor(doc: Doc, options: UndoOptions = {}) {
    const limit = options.limit ?? UNDO_LIMIT
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError(`undo limit ${limit} out of range`)
    this.doc = doc
    this.limit = limit
  }

  get canUndo(): boolean {
    return this.done.length > 0
  }

  get canRedo(): boolean {
    return this.undone.length > 0
  }

  /**
   * Record one local action: the ops `Doc.insert` and `Doc.delete` returned
   * for it, in the order made. Deletes also need what they took out, one
   * `Removed` per run of deleted text, in the order deleted. The ops do not
   * say it: a delete op names an ID, and the list must not depend on the
   * text of deleted characters staying in the document.
   *
   * A new action clears the redo list, as in every editor.
   */
  record(ops: readonly Op[], removed: readonly Removed[] = []): void {
    const entry: Array<Inserted | Deleted> = []
    let inserted: { ids: Id[]; chars: string[] } | null = null
    let parts: Part[] | null = null
    let next = 0
    let part: (Part & { targets: Id[] }) | null = null
    let left = 0
    for (const op of ops) {
      if (op.id.agent !== this.doc.agent) throw new Error(`only local ops can be recorded, and ${idKey(op.id)} is not`)
      if (op.kind === 'ins') {
        if (left > 0) throw new RangeError('the removed text does not match the delete ops')
        if (inserted === null) {
          inserted = { ids: [], chars: [] }
          entry.push({ kind: 'ins', ...inserted })
          parts = null
        }
        inserted.ids.push(op.id)
        inserted.chars.push(op.content)
        continue
      }
      if (part === null || left === 0) {
        const from = removed[next++]
        if (from === undefined) throw new RangeError('a recorded delete needs the text it removed')
        part = { anchor: from.anchor, text: from.text, targets: [] }
        left = codePoints(from.text)
        if (left === 0) throw new RangeError('removed text cannot be empty')
        if (parts === null) {
          parts = []
          entry.push({ kind: 'del', parts })
          inserted = null
        }
        parts.push(part)
      }
      part.targets.push(op.target)
      left--
    }
    if (left > 0 || next < removed.length) throw new RangeError('the removed text does not match the delete ops')
    if (entry.length === 0) return
    this.push(this.done, entry)
    this.undone.length = 0
  }

  /**
   * Take back the newest recorded action. Returns the ops that made, to send
   * like any local edit, or `[]` when there is nothing to undo. An action
   * whose text is already gone still counts as one step and returns `[]`.
   */
  undo(): Op[] {
    return this.revert(this.done, this.undone)
  }

  /** Put back the action the last `undo` took. Returns the ops that made, or `[]` when there is nothing to redo. */
  redo(): Op[] {
    return this.revert(this.undone, this.done)
  }

  private push(list: Entry[], entry: Entry): void {
    list.push(entry)
    if (list.length > this.limit) list.shift()
  }

  /** Undo the newest entry of `from`, and file what that did under `to`, so the other key can take it back. */
  private revert(from: Entry[], to: Entry[]): Op[] {
    const entry = from[from.length - 1]
    if (entry === undefined) return []
    const out: Op[] = []
    const inverse: Array<Inserted | Deleted> = []
    // The entry stays in its list until the end, so IDs that change on the way are also replaced in its own steps.
    for (let i = entry.length - 1; i >= 0; i--) {
      const step = entry[i]!
      inverse.push(step.kind === 'ins' ? this.takeOut(step, out) : this.putBack(step, out))
    }
    from.pop()
    this.push(to, inverse)
    return out
  }

  /** Delete the characters of an insert that are still visible. Returns what that removed, run by run. */
  private takeOut(step: Inserted, out: Op[]): Deleted {
    const { doc } = this
    const { ids, chars } = step
    const parts: Part[] = []
    let i = 0
    while (i < ids.length) {
      const id = ids[i]!
      if (!doc.isVisible(id)) {
        i++
        continue
      }
      const pos = doc.posOfAnchor(id)! - 1
      // The next IDs that sit right behind this one go in the same delete. A typed word or a paste is one run.
      let count = 1
      while (i + count < ids.length && pos + count < doc.length && idEquals(doc.anchorAt(pos + count + 1), ids[i + count]!)) count++
      const anchor = doc.anchorAt(pos)
      for (const op of doc.delete(pos, count)) out.push(op)
      parts.push({ anchor, text: chars.slice(i, i + count).join(''), targets: ids.slice(i, i + count) })
      i += count
    }
    return { kind: 'del', parts }
  }

  /** Insert the text of a delete again, each run at its anchor. Returns the characters that put in. */
  private putBack(step: Deleted, out: Op[]): Inserted {
    const { doc } = this
    const ids: Id[] = []
    const chars: string[] = []
    const renamed = new Map<string, Map<number, Id>>()
    // Last run first: a run's anchor was read with the earlier runs already gone.
    for (let p = step.parts.length - 1; p >= 0; p--) {
      const part = step.parts[p]!
      // An anchor is always known here: it was read from this document. Should that ever fail, the start is the safe place.
      const ops = doc.insert(doc.posOfAnchor(part.anchor) ?? 0, part.text)
      ops.forEach((op, k) => {
        out.push(op)
        ids.push(op.id)
        chars.push(op.content)
        const old = part.targets[k]!
        let seqs = renamed.get(old.agent)
        if (seqs === undefined) renamed.set(old.agent, (seqs = new Map()))
        seqs.set(old.seq, op.id)
      })
    }
    if (renamed.size > 0) this.rename(renamed)
    return { kind: 'ins', ids, chars }
  }

  /**
   * A character brought back by `putBack` is a new item with a new ID. The
   * steps still listed may name the old one, in two ways, and both must
   * follow it or a later undo lands in the wrong place:
   *
   * - an insert step lists it: type "abc", delete "b", undo the delete, undo
   *   the typing. The second undo must also take the new "b".
   * - a deleted run is anchored on it: from "apqs" delete "q", then delete
   *   "ps", then undo both. The "q" must come back after the new "p", not
   *   after the new "s".
   *
   * Costs one pass over the IDs both lists hold. `renamed` is keyed by agent,
   * then seq, so the pass builds no strings.
   */
  private rename(renamed: ReadonlyMap<string, ReadonlyMap<number, Id>>): void {
    const now = (id: Id): Id | undefined => renamed.get(id.agent)?.get(id.seq)
    for (const list of [this.done, this.undone]) {
      for (const entry of list) {
        for (const step of entry) {
          if (step.kind === 'ins') {
            const { ids } = step
            for (let i = 0; i < ids.length; i++) ids[i] = now(ids[i]!) ?? ids[i]!
          } else {
            for (const part of step.parts) if (part.anchor !== null) part.anchor = now(part.anchor) ?? part.anchor
          }
        }
      }
    }
  }
}

const codePoints = (text: string): number => {
  let n = 0
  for (const _ of text) n++
  return n
}
