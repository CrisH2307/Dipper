import { idEquals, idKey, isValidAgent, nextSeq } from './id.ts'
import { fugueMaxIntegrate } from './integrate/fuguemax.ts'
import type { Integrate } from './integrate/types.ts'
import { TreeStore } from './store/tree.ts'
import type { ItemStore } from './store/types.ts'
import { RunList, runsNotIn, unpackRun } from './run.ts'
import type { OpRun } from './run.ts'
import { RunCheck, SNAPSHOT_FORMAT, assertSnapshotHeadShape, encodeRuns, stretchesOf } from './snapshot.ts'
import type { Snapshot, SnapshotHead, SnapshotRun } from './snapshot.ts'
import type { DeleteOp, Id, InsertOp, Item, Op, Version } from './types.ts'

export interface DocOptions {
  /** Ordering rule. Default FugueMax. */
  readonly integrate?: Integrate
  /** Storage factory. Default the tree store. */
  readonly store?: () => ItemStore
}

/**
 * What one applied op did to the visible text. An editor replays these to
 * keep its own buffer in step. A delete of an already deleted character
 * changes nothing and reports nothing.
 */
export type TextChange =
  | { readonly kind: 'ins'; readonly pos: number; readonly text: string; readonly local: boolean; readonly op: Op }
  | { readonly kind: 'del'; readonly pos: number; readonly local: boolean; readonly op: Op }
  /**
   * The document was filled from a snapshot, or started over from one: `text`
   * is the whole visible text, in place of whatever was shown before. No
   * single op stands behind it.
   */
  | { readonly kind: 'load'; readonly text: string; readonly local: false }

/**
 * A snapshot on its way into a document, some runs at a time (`Doc.beginLoad`).
 * Until `finish` the document is not usable: it holds a part of the text and
 * no version.
 */
export interface SnapshotLoad {
  /**
   * Take the next runs of the snapshot, in document order. Checks them like
   * `assertSnapshotShape` does. After a throw the load is over and the
   * document is empty again.
   */
  add(runs: readonly SnapshotRun[]): void
  /** The last run is in. The document is usable from here. Returns the number of ops applied from the waiting buffer. */
  finish(): number
}

export type ChangeListener = (change: TextChange) => void
export type SettledListener = () => void

/**
 * One replica of a text document.
 *
 * Remote ops may arrive in any order and more than once. An op is applied
 * only when it is causally ready: it is the next op from its agent and all of
 * its parents are applied. Earlier copies are ignored, later ones wait in a
 * buffer. The published convergence proofs assume causal delivery without
 * duplicates, so this buffer is what lets them hold on a real network.
 */
export class Doc {
  readonly agent: string
  readonly algorithm: string
  private readonly options: DocOptions
  private readonly integrate: Integrate
  // What follows down to `base` is the state of the document. `startOver` replaces all of it at once.
  private store: ItemStore
  private next = new Map<string, number>()
  private pending = new Map<string, Op>()
  /** Buffered ops, each filed under the one op it is waiting for right now. */
  private waiting = new Map<string, Op[]>()
  // Keyed by agent: an op follows every earlier op of its own agent, so an
  // agent has at most one head. Keying this map by an ID string built per op
  // cost about a fifth of remote apply time (docs/BENCHMARKS.md).
  private frontier = new Map<string, Id>()
  /**
   * Every op applied here, in the order applied, kept as runs: a stretch one
   * agent typed is one entry, not one object per character
   * (docs/DESIGN.md, "Ops as runs").
   */
  private log = new RunList()
  private readonly listeners = new Set<ChangeListener>()
  private readonly settledListeners = new Set<SettledListener>()
  /** How many calls that can change the text are running, one inside the other. */
  private depth = 0
  /** True when the visible text changed since the settled listeners last ran. */
  private unsettled = false
  private maxLamport = 0
  /** Version of the snapshot this document was loaded from. Ops below it are not in `log`. */
  private base: Version = {}
  /** True between `beginLoad` and the `finish` of that load. */
  private loading = false

  constructor(agent: string, options: DocOptions = {}) {
    if (!isValidAgent(agent)) throw new Error(`invalid agent ${JSON.stringify(agent)}`)
    this.agent = agent
    this.options = options
    this.integrate = options.integrate ?? fugueMaxIntegrate
    this.algorithm = this.integrate.algorithm
    this.store = (options.store ?? (() => new TreeStore()))()
  }

  // ----- reading -----

  get length(): number {
    return this.store.visibleLength
  }

  text(): string {
    return this.store.text()
  }

  /** IDs of every item in document order, tombstones included. */
  itemIds(): Id[] {
    return Array.from(this.store.items(), (item) => item.id)
  }

  /** IDs of the visible items in order. */
  visibleIds(): Id[] {
    const out: Id[] = []
    for (const item of this.store.items()) if (!item.deleted) out.push(item.id)
    return out
  }

  version(): Version {
    return Object.fromEntries(this.next)
  }

  /** Current causal frontier: the ops nothing else applied here depends on. */
  heads(): Id[] {
    return [...this.frontier.values()]
  }

  /** Ops applied here that a replica at `version` has not seen, in causal order. Made anew from the history on every call. */
  opsSince(version: Version): Op[] {
    const ops: Op[] = []
    for (const run of this.runsSince(version)) unpackRun(run, ops)
    return ops
  }

  /**
   * What `opsSince` gives, as runs: what a replica at `version` has not seen,
   * in causal order. A run that replica holds the first part of is cut, and
   * only the rest is given.
   */
  runsSince(version: Version): OpRun[] {
    const lost = this.notKeptFor(version)
    if (lost !== null) throw new Error(`ops of ${lost.agent} below ${lost.seq} are not kept: this document was loaded from a snapshot`)
    return runsNotIn(this.log, version)
  }

  /**
   * Null when this document holds, one by one, every op that a replica at
   * `version` lacks. Otherwise an agent whose ops below `seq` it holds only
   * inside the snapshot it was loaded from, and that replica lacks some.
   */
  private notKeptFor(version: Version): Id | null {
    for (const [agent, seq] of Object.entries(this.base)) if (nextSeq(version, agent) < seq) return { agent, seq }
    return null
  }

  /** The document as it stands, without the ops that led here. See `Snapshot`. */
  snapshot(): Snapshot {
    this.notLoading('make a snapshot')
    return {
      format: SNAPSHOT_FORMAT,
      algorithm: this.algorithm,
      version: this.version(),
      heads: this.heads(),
      maxLamport: this.maxLamport,
      runs: encodeRuns(this.store.items()),
    }
  }

  /** A new, empty document for the same agent, with the same ordering rule and store: what `startOverFrom` takes once it is loaded. */
  blank(): Doc {
    return new Doc(this.agent, this.options)
  }

  private notLoading(what: string): void {
    if (this.loading) throw new Error(`a document cannot ${what} while a snapshot is being loaded into it`)
  }

  /**
   * Fill this document from a snapshot. Only a document that has applied
   * nothing may do this. Ops that arrived early and are waiting for their
   * parents are applied afterwards if the snapshot covers what they need.
   *
   * Afterwards `allOps` and `opsSince` hold only ops newer than the snapshot.
   * Returns the number of ops applied from the waiting buffer. Throws, and
   * changes nothing, for a snapshot that is malformed.
   */
  loadSnapshot(snapshot: Snapshot): number {
    const load = this.beginLoad(snapshot)
    load.add(snapshot.runs)
    return load.finish()
  }

  /**
   * Begin to fill this document from a snapshot whose runs come in steps:
   * `head` now, the runs through `add` in document order, then `finish`. A
   * large snapshot can so be loaded a part at a time, with other work in
   * between (docs/DESIGN.md, "A snapshot in parts").
   *
   * Only a document that has applied nothing may do this. Between this call
   * and `finish` the document takes no edit and no op, and makes no snapshot:
   * those calls throw. Listeners hear one `load` change, at `finish`.
   */
  beginLoad(head: SnapshotHead): SnapshotLoad {
    assertSnapshotHeadShape(head)
    if (head.algorithm !== this.algorithm) throw new Error(`cannot load a ${head.algorithm} snapshot into a ${this.algorithm} document`)
    this.notLoading('load a snapshot')
    if (this.next.size > 0) throw new Error('only an empty document can load a snapshot')
    // A copy, so that nothing the caller does to `head` later changes what is loaded.
    const own: SnapshotHead = {
      format: head.format,
      algorithm: head.algorithm,
      version: { ...head.version },
      heads: head.heads.map((id) => ({ agent: id.agent, seq: id.seq })),
      maxLamport: head.maxLamport,
    }
    const check: RunCheck = new RunCheck(own)
    /** Whether anything loaded so far is visible text. */
    let visible = false
    let open = true
    this.loading = true
    const giveUp = (): void => {
      open = false
      this.loading = false
      this.store = (this.options.store ?? (() => new TreeStore()))()
    }
    return {
      add: (runs) => {
        if (!open) throw new Error('this load is over')
        try {
          check.add(runs)
        } catch (e) {
          giveUp()
          throw e
        }
        // The store takes each run as stretches: its parts that are all visible or all deleted. No item is made.
        try {
          for (const run of runs) {
            for (const stretch of stretchesOf(run)) {
              this.store.append(stretch)
              if (!stretch.deleted) visible = true
            }
          }
        } catch (e) {
          // The check lets nothing through that a store refuses. If one does refuse, the load ends as for a wrong part.
          giveUp()
          throw e
        }
      },
      finish: () => {
        if (!open) throw new Error('this load is over')
        open = false
        this.loading = false
        this.depth++
        try {
          for (const [agent, seq] of Object.entries(own.version)) if (seq > 0) this.next.set(agent, seq)
          for (const head of own.heads) this.frontier.set(head.agent, head)
          this.maxLamport = own.maxLamport
          this.base = this.version()
          // Ops the snapshot already covers may sit in the buffer. They will never be ready, so drop them.
          for (const [key, op] of this.pending) if (this.hasSeen(op.id)) this.pending.delete(key)
          if (visible) {
            this.unsettled = true
            // The text is put together only when someone listens. A page loads a large document into one that nobody listens to.
            if (this.listeners.size > 0) this.emit({ kind: 'load', text: this.store.text(), local: false })
          }
          return this.refile()
        } finally {
          this.settle()
        }
      },
    }
  }

  /**
   * Start over from what a relay holds, `snapshot` and the `ops` after it,
   * and keep everything this document holds beyond that. For a replica that
   * was away so long that the relay can no longer send it the ops it lacks
   * one by one (docs/DESIGN.md, "Start over").
   *
   * Afterwards the document is what a replica is that applied the relay's ops
   * and this document's ops: nothing made or received here is lost, the agent
   * goes on with its next seq, and every ID it knew still names the same
   * character. `opsSince` of the relay's version gives what the relay lacks.
   * Listeners stay, and hear one `load` change if the visible text changed.
   *
   * Returns false, and changes nothing, when this document was itself loaded
   * from a snapshot and holds ops below it that `snapshot` and `ops` lack:
   * those cannot be taken out of it one by one, and starting over without
   * them would lose them. Throws, and changes nothing, for a snapshot or ops
   * that cannot be applied.
   */
  startOver(snapshot: Snapshot, ops: Iterable<Op>): boolean {
    if (this.depth > 0) throw new Error('a document cannot start over while it is changing')
    this.notLoading('start over')
    const fresh = this.blank()
    fresh.loadSnapshot(snapshot)
    fresh.applyAll(ops)
    return this.startOverFrom(fresh)
  }

  /**
   * `startOver`, from a document that already holds what the relay holds:
   * `fresh` was made for the same agent with the same ordering rule, loaded
   * the relay's snapshot (at once or in parts) and applied the relay's ops
   * after it. `fresh` is used up by this call, whatever it returns: do not
   * use it afterwards.
   */
  startOverFrom(fresh: Doc): boolean {
    if (this.depth > 0) throw new Error('a document cannot start over while it is changing')
    this.notLoading('start over')
    if (fresh === this) throw new Error('a document cannot start over from itself')
    if (fresh.agent !== this.agent || fresh.algorithm !== this.algorithm) throw new Error('a document can only start over from one of the same agent and ordering rule')
    if (fresh.loading || fresh.depth > 0) throw new Error('a document cannot start over from one that is still being loaded or changed')
    if (this.notKeptFor(fresh.version()) !== null) return false
    // Every op here that the relay lacks. Its causes are in the relay's ops or in this list, so all of it applies.
    fresh.applyAll(this.opsSince(fresh.version()))
    // Ops that waited here wait on, unless the relay brought what they need or holds them itself.
    fresh.applyAll(this.pending.values())
    const before = this.text()
    this.store = fresh.store
    this.next = fresh.next
    this.pending = fresh.pending
    this.waiting = fresh.waiting
    this.frontier = fresh.frontier
    this.log = fresh.log
    this.maxLamport = fresh.maxLamport
    this.base = fresh.base
    const text = this.text()
    if (text === before) return true
    this.depth++
    try {
      this.unsettled = true
      this.emit({ kind: 'load', text, local: false })
    } finally {
      this.settle()
    }
    return true
  }

  /**
   * Every applied op, in the order applied here (a causal order). The ops are
   * made anew from the history on every call, so this costs time and memory
   * in step with the history. For the number of ops alone, use `opCount`.
   */
  allOps(): readonly Op[] {
    const ops: Op[] = []
    for (const run of this.log) unpackRun(run, ops)
    return ops
  }

  /** How many ops were applied here since the document was made or loaded from a snapshot. */
  get opCount(): number {
    return this.log.ops
  }

  get pendingCount(): number {
    return this.pending.size
  }

  hasSeen(id: Id): boolean {
    return id.seq < (this.next.get(id.agent) ?? 0)
  }

  /** True when the character with this ID has arrived here and is not deleted. */
  isVisible(id: Id): boolean {
    return this.store.byId(id)?.deleted === false
  }

  /**
   * A caret at visible position `pos`, as the ID of the character to its
   * left, or null for the start of the document. Stored this way a caret
   * keeps its place while other replicas insert and delete around it.
   */
  anchorAt(pos: number): Id | null {
    if (!Number.isInteger(pos) || pos < 0 || pos > this.length) throw new RangeError(`position ${pos} out of range`)
    return pos === 0 ? null : this.store.get(this.store.rawIndexOfVisible(pos - 1)).id
  }

  /**
   * The visible position of a caret made by `anchorAt`: just right of its
   * character, or where that character was if it has been deleted since.
   * Undefined when the character has not arrived at this replica yet.
   */
  posOfAnchor(anchor: Id | null): number | undefined {
    if (anchor === null) return 0
    const raw = this.store.indexOfId(anchor)
    if (raw < 0) return undefined
    return this.store.visibleIndexOfRaw(raw) + (this.store.get(raw).deleted ? 0 : 1)
  }

  /**
   * Call `listener` for every change to the visible text, local or remote,
   * in the order applied. Returns a function that stops the calls.
   */
  onChange(listener: ChangeListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /**
   * Call `listener` once at the end of every call that changed the visible
   * text: `insert`, `delete`, `apply`, `applyAll`, `mergeFrom` and
   * `loadSnapshot`. By then `onChange` has reported each change of the call.
   * An editor collects the changes and redraws here, once for 500 ops
   * instead of 500 times. Returns a function that stops the calls.
   */
  onSettled(listener: SettledListener): () => void {
    this.settledListeners.add(listener)
    return () => this.settledListeners.delete(listener)
  }

  /** The end of a call that can change the text. Only the outermost call tells the listeners. */
  private settle(): void {
    if (--this.depth > 0 || !this.unsettled) return
    this.unsettled = false
    for (const listener of this.settledListeners) listener()
  }

  // ----- local edits -----

  /** Insert `text` at visible position `pos`. Returns the ops to broadcast. */
  insert(pos: number, text: string): InsertOp[] {
    this.notLoading('edit')
    if (!Number.isInteger(pos) || pos < 0 || pos > this.length) throw new RangeError(`insert position ${pos} out of range`)
    const ops: InsertOp[] = []
    this.depth++
    try {
      // One op per code point keeps every op the same shape. The tree store
      // joins the items of a typing burst back into one run.
      for (const ch of text) {
        const raw = pos === 0 ? 0 : this.store.rawIndexOfVisible(pos - 1) + 1
        const originLeft = raw === 0 ? null : this.store.get(raw - 1).id
        const originRight = raw < this.store.size ? this.store.get(raw).id : null
        const op: InsertOp = {
          kind: 'ins',
          ...this.nextMeta(pos),
          content: ch,
          originLeft,
          originRight,
        }
        this.applyReady(op, true)
        ops.push(op)
        pos++
      }
    } finally {
      this.settle()
    }
    return ops
  }

  /** Delete `count` visible characters starting at `pos`. Returns the ops to broadcast. */
  delete(pos: number, count = 1): DeleteOp[] {
    this.notLoading('edit')
    if (!Number.isInteger(pos) || !Number.isInteger(count) || pos < 0 || count < 0 || pos + count > this.length) {
      throw new RangeError(`delete range ${pos}+${count} out of range`)
    }
    const ops: DeleteOp[] = []
    this.depth++
    try {
      for (let n = 0; n < count; n++) {
        const target = this.store.get(this.store.rawIndexOfVisible(pos)).id
        const op: DeleteOp = { kind: 'del', ...this.nextMeta(pos), target }
        this.applyReady(op, true)
        ops.push(op)
      }
    } finally {
      this.settle()
    }
    return ops
  }

  private nextMeta(pos: number): { id: Id; parents: Id[]; lamport: number; pos: number } {
    return {
      id: { agent: this.agent, seq: this.next.get(this.agent) ?? 0 },
      parents: this.heads(),
      lamport: this.maxLamport + 1,
      pos,
    }
  }

  // ----- remote ops -----

  /**
   * Apply a remote op. Duplicates are ignored and ops that are not causally
   * ready are buffered. Returns the number of ops applied by this call,
   * including buffered ones it unblocked.
   */
  apply(op: Op): number {
    this.notLoading('take an op')
    this.depth++
    try {
      return this.applyOne(op)
    } finally {
      this.settle()
    }
  }

  applyAll(ops: Iterable<Op>): number {
    this.notLoading('take ops')
    this.depth++
    try {
      let n = 0
      for (const op of ops) n += this.applyOne(op)
      return n
    } finally {
      this.settle()
    }
  }

  private applyOne(op: Op): number {
    assertOpShape(op)
    if (this.hasSeen(op.id) || (this.pending.size > 0 && this.pending.has(idKey(op.id)))) return 0
    const blocker = this.blockerOf(op)
    if (blocker !== null) {
      this.pending.set(idKey(op.id), op)
      this.waitFor(blocker, op)
      return 0
    }
    // Nothing is buffered, so nothing can be released: the usual case, ops in causal order.
    if (this.pending.size === 0) {
      this.applyReady(op)
      return 1
    }
    return this.applyAndRelease(op)
  }

  /** Pull everything `other` has that this replica lacks. */
  mergeFrom(other: Doc): number {
    if (other.algorithm !== this.algorithm) throw new Error(`cannot merge ${other.algorithm} into ${this.algorithm}`)
    return this.applyAll(other.opsSince(this.version()))
  }

  /**
   * The first op that must be applied before `op` can be, or null when `op` is ready.
   * An op needs the op before it from the same agent, and all of its parents.
   */
  private blockerOf(op: Op): Id | null {
    if (op.id.seq > (this.next.get(op.id.agent) ?? 0)) return { agent: op.id.agent, seq: op.id.seq - 1 }
    for (const p of op.parents) if (!this.hasSeen(p)) return p
    return null
  }

  private waitFor(blocker: Id, op: Op): void {
    const key = idKey(blocker)
    const list = this.waiting.get(key)
    if (list === undefined) this.waiting.set(key, [op])
    else list.push(op)
  }

  /**
   * Apply a ready op, then every buffered op this unblocks, and so on.
   *
   * Only the ops filed under the op just applied are looked at, so a buffered
   * op is visited once per op it waits for. A loop with a stack, not
   * recursion: a long chain received backwards unblocks one op per step.
   */
  private applyAndRelease(first: Op): number {
    let applied = 0
    const ready: Op[] = [first]
    while (ready.length > 0) {
      const op = ready.pop()!
      this.applyReady(op)
      applied++
      const key = idKey(op.id)
      const released = this.waiting.get(key)
      if (released === undefined) continue
      this.waiting.delete(key)
      for (const waiter of released) {
        // Cannot happen while `pending` holds one op per id. If it ever did, applying it twice would corrupt the store.
        if (this.hasSeen(waiter.id)) throw new Error(`op ${idKey(waiter.id)} was buffered and applied`)
        const blocker = this.blockerOf(waiter)
        if (blocker !== null) {
          this.waitFor(blocker, waiter)
          continue
        }
        this.pending.delete(idKey(waiter.id))
        ready.push(waiter)
      }
    }
    return applied
  }

  /**
   * File every buffered op again. Needed when the version moved without ops
   * being applied one by one, which only a snapshot load does.
   */
  private refile(): number {
    const held = [...this.pending.values()]
    this.pending.clear()
    this.waiting.clear()
    let applied = 0
    for (const op of held) applied += this.applyOne(op)
    return applied
  }

  private emit(change: TextChange): void {
    for (const listener of this.listeners) listener(change)
  }

  private applyReady(op: Op, local = false): void {
    let change: TextChange | null = null
    if (op.kind === 'ins') {
      const item: Item = {
        id: op.id,
        content: op.content,
        originLeft: op.originLeft,
        originRight: op.originRight,
        lamport: op.lamport,
        deleted: false,
      }
      for (const ref of [op.originLeft, op.originRight]) {
        if (ref !== null && this.store.byId(ref) === undefined) throw new Error(`op ${idKey(op.id)} refers to unknown ${idKey(ref)}`)
      }
      const raw = this.integrate(this.store, item)
      this.store.insertAt(raw, item)
      this.unsettled = true
      if (this.listeners.size > 0) change = { kind: 'ins', pos: this.store.visibleIndexOfRaw(raw), text: op.content, local, op }
    } else {
      if (this.store.byId(op.target) === undefined) throw new Error(`op ${idKey(op.id)} deletes unknown ${idKey(op.target)}`)
      // The position must be read before the character is hidden.
      const pos = this.listeners.size > 0 ? this.store.visibleIndexOfRaw(this.store.indexOfId(op.target)) : 0
      if (this.store.markDeleted(op.target)) {
        this.unsettled = true
        if (this.listeners.size > 0) change = { kind: 'del', pos, local, op }
      }
    }
    this.next.set(op.id.agent, op.id.seq + 1)
    this.maxLamport = Math.max(this.maxLamport, op.lamport)
    for (const p of op.parents) if (this.frontier.get(p.agent)?.seq === p.seq) this.frontier.delete(p.agent)
    this.frontier.set(op.id.agent, op.id)
    this.log.push(op)
    // Listeners run last, so they see the op in the version, the heads and the log.
    if (change !== null) this.emit(change)
  }
}

const isId = (v: unknown): v is Id =>
  typeof v === 'object' && v !== null && isValidAgent((v as Id).agent) && Number.isInteger((v as Id).seq) && (v as Id).seq >= 0

// An insert carries exactly one character. Positions count items, so a longer
// string would shift every index an editor derives from the document.
const isOneCodePoint = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 2 && [...v].length === 1

/** Reject ops that could corrupt state. Ops come from the network, so check the shape. */
export function assertOpShape(op: unknown): asserts op is Op {
  const o = op as Record<string, unknown> | null
  const ok =
    typeof o === 'object' &&
    o !== null &&
    isId(o.id) &&
    Array.isArray(o.parents) &&
    o.parents.every(isId) &&
    Number.isInteger(o.lamport) &&
    (o.lamport as number) > 0 &&
    Number.isInteger(o.pos) &&
    (o.kind === 'ins'
      ? isOneCodePoint(o.content) &&
        (o.originLeft === null || isId(o.originLeft)) &&
        (o.originRight === null || isId(o.originRight))
      : o.kind === 'del' && isId(o.target))
  if (!ok) throw new TypeError('malformed op')
}

export const sameIds = (a: readonly Id[], b: readonly Id[]): boolean =>
  a.length === b.length && a.every((id, i) => idEquals(id, b[i] ?? null))
