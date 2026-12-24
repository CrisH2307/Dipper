import { UndoManager, idKey } from '@dipper/core'
import type { DeleteOp, Doc, Id, InsertOp, Op, Removed } from '@dipper/core'

/**
 * Keys typed less than this apart go into one undo step. The same default as
 * Yjs (docs/SYSTEM-DESIGN.md, section 6.9).
 */
export const MERGE_MS = 500

export type HistoryAction = 'undo' | 'redo'

export interface HistoryOptions {
  /** The clock for the pause between keys, in ms. Default `performance.now`. Tests pass their own. */
  readonly now?: () => number
  /** Default `MERGE_MS`. */
  readonly mergeMs?: number
  /** How many steps are kept. Default: what `UndoManager` keeps. */
  readonly limit?: number
  /**
   * Called when `canUndo` or `canRedo` changed, and only then. Read the two
   * answers in it: they are the ones after the change.
   */
  readonly onChange?: () => void
}

/** One run of deleted text in the open step, with the delete ops that are still counted. */
interface Run {
  readonly anchor: Id | null
  readonly chars: string[]
  readonly ops: DeleteOp[]
}

/** The step that is still taking actions. It reaches the `UndoManager` as one `record` when it closes. */
interface Open {
  readonly kind: 'typing' | 'composing'
  /** Inserts and deleted runs in the order they happened. */
  readonly parts: Array<InsertOp | Run>
  /** Keys of the inserts in `parts` that a later delete of this same step took out again. */
  readonly cancelled: Set<string>
  /** Keys of the inserts in `parts` that still stand. */
  readonly inserted: Set<string>
  /** The last character typed, for the check that the next one sits right behind it. */
  last: Id
  at: number
}

const isRun = (part: InsertOp | Run): part is Run => 'chars' in part

/** The ops and the removed text that closing this step records. Reads only: the step is not closed by it. */
const stepOf = (open: Open): { ops: Op[]; removed: Removed[] } => {
  const ops: Op[] = []
  const removed: Removed[] = []
  for (const part of open.parts) {
    if (!isRun(part)) {
      if (!open.cancelled.has(idKey(part.id))) ops.push(part)
    } else if (part.ops.length > 0) {
      for (const op of part.ops) ops.push(op)
      removed.push({ anchor: part.anchor, text: part.chars.join('') })
    }
  }
  return { ops, removed }
}

/** Whether closing this step would record anything. Stops at the first part that counts, so it is cheap while typing. */
const hasOps = (open: Open): boolean =>
  open.parts.some((part) => (isRun(part) ? part.ops.length > 0 : !open.cancelled.has(idKey(part.id))))

/**
 * Undo and redo for one editor: `UndoManager` from the core, plus the two
 * things only an editor knows.
 *
 * Which actions are one step. Each local action is a step, except:
 *
 * - Single characters typed one behind the other, less than `mergeMs` apart,
 *   are one step, so undo takes back a word and not a letter. Anything else
 *   ends that step: a paste, a delete, a caret move (`settle`), a pause.
 * - Everything typed while an input method composes is one step, and only
 *   what is left at the end counts. Composing rewrites its own text ("n"
 *   becomes "に"), and undo must not bring a half typed text back. So a
 *   delete of a character that this same step put in removes both from the step.
 *
 * Where the caret belongs afterwards. `undo` and `redo` return that place.
 *
 * The open step is held here and handed to the `UndoManager` as one `record`
 * when it closes. Every way to look at the list closes it first.
 */
export class History {
  private readonly doc: Doc
  private readonly manager: UndoManager
  private readonly now: () => number
  private readonly mergeMs: number
  private open: Open | null = null
  private locked = false
  private readonly onChange: (() => void) | undefined
  /** The two answers as the last `onChange` reported them. */
  private shownUndo = false
  private shownRedo = false

  constructor(doc: Doc, options: HistoryOptions = {}) {
    this.doc = doc
    this.manager = new UndoManager(doc, options.limit === undefined ? {} : { limit: options.limit })
    this.now = options.now ?? (() => performance.now())
    this.mergeMs = options.mergeMs ?? MERGE_MS
    this.onChange = options.onChange
  }

  /**
   * Whether `undo` would take something back. Counts the open step, without
   * closing it. False while locked.
   */
  get canUndo(): boolean {
    if (this.locked) return false
    return (this.open !== null && hasOps(this.open)) || this.manager.canUndo
  }

  /**
   * Whether `redo` would put something back. A new edit clears it when that
   * edit is recorded, so an open step that would be recorded already clears
   * it here. False while locked.
   */
  get canRedo(): boolean {
    if (this.locked) return false
    if (this.open !== null && hasOps(this.open)) return false
    return this.manager.canRedo
  }

  /**
   * One local action: the ops it made and the text it deleted, as
   * `UndoManager.record` takes them. `composing` is true while an input
   * method is composing.
   */
  record(ops: readonly Op[], removed: readonly Removed[], composing = false): void {
    this.take(ops, removed, composing)
    this.signal()
  }

  /** Close the open step. Call when the caret moves or anything else ends a run of typing. */
  settle(): void {
    this.close()
    this.signal()
  }

  /**
   * Take back the newest step. Returns where the caret belongs, as a position
   * in code points, or null when nothing changed.
   */
  undo(): number | null {
    if (this.locked) return null
    this.close()
    const caret = this.caretAfter(this.manager.undo())
    this.signal()
    return caret
  }

  /** Put back the step the last `undo` took. Returns the same as `undo`. */
  redo(): number | null {
    if (this.locked) return null
    this.close()
    const caret = this.caretAfter(this.manager.redo())
    this.signal()
    return caret
  }

  /**
   * While locked, `undo` and `redo` do nothing. For a page that may only
   * read: an undo is an edit like any other, and it does not pass through
   * the editor, so a read only editor alone would not stop it. The list is
   * kept, so the steps are there again when the lock is taken off.
   */
  lock(on: boolean): void {
    this.locked = on
    this.signal()
  }

  private take(ops: readonly Op[], removed: readonly Removed[], composing: boolean): void {
    if (ops.length === 0) return
    const now = this.now()
    const first = ops[0]!
    if (composing) {
      if (this.open?.kind !== 'composing') this.close()
      this.open ??= { kind: 'composing', parts: [], cancelled: new Set(), inserted: new Set(), last: first.id, at: now }
      this.add(this.open, ops, removed)
      return
    }
    const typed = ops.length === 1 && first.kind === 'ins' && removed.length === 0 ? first : null
    if (typed === null) {
      this.close()
      this.manager.record(ops, removed)
      return
    }
    const open = this.open
    // The new character is already in the document, so it sits where a caret behind the last one would be.
    const follows = open?.kind === 'typing' && now - open.at < this.mergeMs && this.doc.posOfAnchor(open.last) === typed.pos
    if (!follows) this.close()
    this.open ??= { kind: 'typing', parts: [], cancelled: new Set(), inserted: new Set(), last: typed.id, at: now }
    this.add(this.open, ops, removed)
    this.open.last = typed.id
    this.open.at = now
  }

  /** Close the open step into the manager. Does not signal: the caller does, once, after its whole change. */
  private close(): void {
    const open = this.open
    if (open === null) return
    this.open = null
    const { ops, removed } = stepOf(open)
    if (ops.length > 0) this.manager.record(ops, removed)
  }

  /** Tell the listener once if either answer changed since it was last told. */
  private signal(): void {
    if (this.onChange === undefined) return
    const undo = this.canUndo
    const redo = this.canRedo
    if (undo === this.shownUndo && redo === this.shownRedo) return
    this.shownUndo = undo
    this.shownRedo = redo
    this.onChange()
  }

  private add(open: Open, ops: readonly Op[], removed: readonly Removed[]): void {
    let next = 0
    let run: Run | null = null
    let chars: string[] = []
    let taken = 0
    for (const op of ops) {
      if (op.kind === 'ins') {
        open.parts.push(op)
        open.inserted.add(idKey(op.id))
        continue
      }
      if (run === null || taken === chars.length) {
        const from = removed[next++]
        if (from === undefined) throw new RangeError('a recorded delete needs the text it removed')
        run = { anchor: from.anchor, chars: [], ops: [] }
        chars = Array.from(from.text)
        taken = 0
        open.parts.push(run)
      }
      const char = chars[taken++]
      if (char === undefined) throw new RangeError('the removed text does not match the delete ops')
      const target = idKey(op.target)
      if (open.inserted.delete(target)) {
        // Put in and taken out within this step: neither is kept.
        open.cancelled.add(target)
        continue
      }
      run.chars.push(char)
      run.ops.push(op)
    }
  }

  /** Behind the rightmost character the ops put in. With none, where the last deleted character was. */
  private caretAfter(ops: readonly Op[]): number | null {
    let caret: number | null = null
    let inserted = false
    for (const op of ops) {
      if (op.kind === 'ins') {
        const pos = this.doc.posOfAnchor(op.id) ?? 0
        if (!inserted || caret === null || pos > caret) caret = pos
        inserted = true
      } else if (!inserted) {
        caret = this.doc.posOfAnchor(op.target) ?? 0
      }
    }
    return caret
  }
}

/** The parts of a key event that say whether it asks for undo or redo. */
export interface KeyLike {
  readonly key: string
  readonly code: string
  readonly ctrlKey: boolean
  readonly metaKey: boolean
  readonly shiftKey: boolean
  readonly altKey: boolean
}

/**
 * Undo for Ctrl+Z or Cmd+Z, redo for Ctrl+Shift+Z, Cmd+Shift+Z or Ctrl+Y,
 * null for any other key. Exactly one of Ctrl and Cmd, and no Alt: AltGr
 * arrives as Ctrl+Alt and types a character.
 *
 * The letter comes from `key`. On a layout with no Latin letters (Cyrillic,
 * Greek) the same physical key still means undo, so there `code` decides.
 */
export const historyKey = (event: KeyLike): HistoryAction | null => {
  if (event.altKey || event.ctrlKey === event.metaKey) return null
  const latin = /^[a-z]$/i.test(event.key)
  const letter = latin ? event.key.toLowerCase() : event.code === 'KeyZ' ? 'z' : event.code === 'KeyY' ? 'y' : ''
  if (letter === 'z') return event.shiftKey ? 'redo' : 'undo'
  if (letter === 'y' && !event.shiftKey) return 'redo'
  return null
}

/**
 * Undo or redo for the event a browser sends before it would run its own:
 * the Edit menu, the right click menu or a gesture asked for it. Null for
 * any other input.
 */
export const historyInput = (event: { readonly inputType?: string }): HistoryAction | null =>
  event.inputType === 'historyUndo' ? 'undo' : event.inputType === 'historyRedo' ? 'redo' : null
