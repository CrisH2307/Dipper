import { isValidAgent, nextSeq } from './id.ts'
import { continuesStretch } from './run.ts'
import type { ItemStretch } from './store/types.ts'
import type { Id, Item, Version } from './types.ts'

export const SNAPSHOT_FORMAT = 1

/**
 * A stretch of items that sit side by side in the document and were typed in
 * one go: same agent, seq and lamport both counting up by one, every item
 * after the first has the one before it as its left origin, and all share one
 * right origin. Typing produces exactly this, so a run of 40 characters costs
 * one object and not 40.
 */
export interface SnapshotRun {
  readonly agent: string
  /** Seq of the first item. */
  readonly seq: number
  /** Lamport timestamp of the first item. */
  readonly lamport: number
  /** One code point per item. */
  readonly text: string
  /** Left origin of the first item. */
  readonly originLeft: Id | null
  /** Right origin of every item. */
  readonly originRight: Id | null
  /** Run lengths, visible first: `[3, 2, 5]` is 3 visible, 2 deleted, 5 visible. Empty when nothing is deleted. */
  readonly deleted: readonly number[]
}

/**
 * Everything a replica needs in order to carry on from a point in history
 * without the ops that led there: the items in document order (tombstones
 * included, they are still origins of later ops), the version vector, the
 * causal frontier and the highest lamport timestamp seen.
 *
 * It is derived data. The op log stays the truth, and a snapshot can always
 * be thrown away and rebuilt by replaying the log.
 */
export interface Snapshot {
  readonly format: typeof SNAPSHOT_FORMAT
  readonly algorithm: string
  readonly version: Version
  readonly heads: readonly Id[]
  readonly maxLamport: number
  readonly runs: readonly SnapshotRun[]
}

/** Pack items, given in document order, into runs. */
export const encodeRuns = (items: Iterable<Readonly<Item>>): SnapshotRun[] => {
  const runs: SnapshotRun[] = []
  let run: { agent: string; seq: number; lamport: number; text: string; originLeft: Id | null; originRight: Id | null; deleted: number[] } | null = null
  let count = 0
  let lastDeleted = false
  for (const item of items) {
    const extends_ = run !== null && continuesStretch(run, count, item.id.agent, item.id.seq, item.lamport, item.originLeft, item.originRight)
    if (run === null || !extends_) {
      run = { agent: item.id.agent, seq: item.id.seq, lamport: item.lamport, text: '', originLeft: item.originLeft, originRight: item.originRight, deleted: [] }
      runs.push(run)
      count = 0
      lastDeleted = false
    }
    run.text += item.content
    count++
    // `deleted` alternates visible, deleted, visible, starting with visible. A leading 0 says the first item is deleted.
    if (run.deleted.length === 0) run.deleted.push(0)
    if (item.deleted !== lastDeleted) {
      run.deleted.push(0)
      lastDeleted = item.deleted
    }
    run.deleted[run.deleted.length - 1] = (run.deleted[run.deleted.length - 1] ?? 0) + 1
  }
  // A run with nothing deleted holds one count, its own length. Dropped, since the text already says it.
  return runs.map((r) => (r.deleted.length === 1 ? { ...r, deleted: [] } : r))
}

/** Unpack runs into items, in document order. */
export function* decodeRuns(runs: readonly SnapshotRun[]): Generator<Item> {
  for (const run of runs) {
    const flags: boolean[] = []
    run.deleted.forEach((n, i) => {
      for (let k = 0; k < n; k++) flags.push(i % 2 === 1)
    })
    let i = 0
    for (const content of run.text) {
      yield {
        id: { agent: run.agent, seq: run.seq + i },
        content,
        originLeft: i === 0 ? run.originLeft : { agent: run.agent, seq: run.seq + i - 1 },
        originRight: run.originRight,
        lamport: run.lamport + i,
        deleted: flags[i] ?? false,
      }
      i++
    }
  }
}

/**
 * A run as stretches, in document order: one for each part of it that is all
 * visible or all deleted. Together they hold the items `decodeRuns` gives for
 * the run, and a store takes each one whole (`ItemStore.append`). Only for a
 * run that passed the check: its text has no lone surrogate, and its
 * `deleted` counts are none or add up to its items.
 */
export function* stretchesOf(run: SnapshotRun): Generator<ItemStretch> {
  const { agent, seq, lamport, text, originRight } = run
  if (run.deleted.length === 0) {
    yield { agent, seq, lamport, originLeft: run.originLeft, originRight, content: text, len: codePoints(text), deleted: false }
    return
  }
  // No surrogate pairs: one UTF-16 unit per item, so a part is cut out by its item numbers.
  const plain = codePoints(text) === text.length
  let items = 0
  let at = 0
  for (let i = 0; i < run.deleted.length; i++) {
    const len = run.deleted[i]!
    if (len === 0) continue
    let to = at + len
    if (!plain) {
      to = at
      for (let k = 0; k < len; k++) {
        const unit = text.charCodeAt(to)
        to += unit >= 0xd800 && unit <= 0xdbff ? 2 : 1
      }
    }
    yield {
      agent,
      seq: seq + items,
      lamport: lamport + items,
      originLeft: items === 0 ? run.originLeft : { agent, seq: seq + items - 1 },
      originRight,
      content: text.slice(at, to),
      len,
      // `deleted` alternates visible, deleted, visible, starting with visible.
      deleted: i % 2 === 1,
    }
    items += len
    at = to
  }
}

const isId = (v: unknown): v is Id =>
  typeof v === 'object' && v !== null && isValidAgent((v as Id).agent) && Number.isInteger((v as Id).seq) && (v as Id).seq >= 0

const isCount = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0

/** How many code points `text` holds. Only for text with no lone surrogate. */
const codePoints = (text: string): number => {
  let n = text.length
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i)
    if (unit >= 0xd800 && unit <= 0xdbff) n--
  }
  return n
}

const isRun = (v: unknown): v is SnapshotRun => {
  const r = v as Record<string, unknown> | null
  if (typeof r !== 'object' || r === null) return false
  if (!isValidAgent(r.agent) || !isCount(r.seq) || !Number.isInteger(r.lamport) || (r.lamport as number) <= 0) return false
  // With the u flag a surrogate pair is one code point, so this matches lone surrogates only.
  if (typeof r.text !== 'string' || r.text === '' || /\p{Surrogate}/u.test(r.text)) return false
  if (!(r.originLeft === null || isId(r.originLeft)) || !(r.originRight === null || isId(r.originRight))) return false
  if (!Array.isArray(r.deleted) || !r.deleted.every(isCount)) return false
  return r.deleted.length === 0 || (r.deleted as number[]).reduce((a, b) => a + b, 0) === codePoints(r.text)
}

/** A snapshot without its runs: what a loader needs before the first run arrives. */
export type SnapshotHead = Omit<Snapshot, 'runs'>

const fail = (why: string): never => {
  throw new TypeError(`malformed snapshot: ${why}`)
}

/** Check the shape of the part of a snapshot that is not its runs. Extra fields, such as the runs, are not looked at. */
export function assertSnapshotHeadShape(value: unknown): asserts value is SnapshotHead {
  const s = value as Record<string, unknown> | null
  if (typeof s !== 'object' || s === null) return fail('not an object')
  if (s.format !== SNAPSHOT_FORMAT) return fail(`expected format ${SNAPSHOT_FORMAT}`)
  if (typeof s.algorithm !== 'string' || s.algorithm === '') return fail('no algorithm')
  const version = s.version as Version
  if (typeof version !== 'object' || version === null || Array.isArray(version)) return fail('no version')
  for (const [agent, seq] of Object.entries(version)) if (!isValidAgent(agent) || !isCount(seq)) return fail('bad version entry')
  if (!Array.isArray(s.heads) || !s.heads.every(isId)) return fail('bad heads')
  for (const head of s.heads as Id[]) if (head.seq >= nextSeq(version, head.agent)) return fail('a head is ahead of the version')
  if (!isCount(s.maxLamport)) return fail('bad maxLamport')
}

const WORDS = 1024

/**
 * A set of whole numbers that are added as ranges, kept as bits in blocks
 * that are made when first touched. It answers one question while it grows:
 * was any number of this range added before. The check of a snapshot needs
 * that for the seqs of each agent, one run at a time, without sorting all
 * runs at the end.
 */
export class SeqSet {
  private blocks = new Map<number, Uint32Array>()

  /** Add the numbers `from` up to, not including, `to`. False when one of them was in the set already. The set is then of no more use. */
  add(from: number, to: number): boolean {
    let seq = from
    while (seq < to) {
      const word = Math.floor(seq / 32)
      const bit = seq % 32
      const n = Math.min(32 - bit, to - seq)
      const mask = n === 32 ? -1 : ((1 << n) - 1) << bit
      const key = Math.floor(word / WORDS)
      let block = this.blocks.get(key)
      if (block === undefined) this.blocks.set(key, (block = new Uint32Array(WORDS)))
      const i = word % WORDS
      const held = block[i]!
      if ((held & mask) !== 0) return false
      block[i] = held | mask
      seq += n
    }
    return true
  }
}

/**
 * Checks the runs of a snapshot as they come, in any number of calls: the
 * shape of each run, no item beyond the version or `maxLamport` of the head,
 * and no item twice.
 */
export class RunCheck {
  private readonly head: SnapshotHead
  private readonly seen = new Map<string, SeqSet>()

  constructor(head: SnapshotHead) {
    this.head = head
  }

  /** Check the next runs. Throws a TypeError for the first that is wrong. */
  add(runs: unknown): asserts runs is SnapshotRun[] {
    if (!Array.isArray(runs)) return fail('bad run')
    for (const run of runs as unknown[]) {
      if (!isRun(run)) return fail('bad run')
      const end = run.seq + (run.deleted.length === 0 ? codePoints(run.text) : run.deleted.reduce((a, b) => a + b, 0))
      if (end > nextSeq(this.head.version, run.agent)) return fail('an item is ahead of the version')
      if (run.lamport + (end - run.seq) - 1 > this.head.maxLamport) return fail('an item is ahead of maxLamport')
      let set = this.seen.get(run.agent)
      if (set === undefined) this.seen.set(run.agent, (set = new SeqSet()))
      if (!set.add(run.seq, end)) return fail('an item appears twice')
    }
  }
}

/**
 * Check the shape of a snapshot that came from outside, and that it agrees
 * with itself: no item beyond the version vector, no item twice, every head
 * inside the version. Whether the item order is the right one cannot be
 * checked without the ops, which is the point of not having them.
 */
export function assertSnapshotShape(value: unknown): asserts value is Snapshot {
  assertSnapshotHeadShape(value)
  const check: RunCheck = new RunCheck(value)
  check.add((value as { runs?: unknown }).runs)
}
