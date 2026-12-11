import { idEquals, isValidAgent, nextSeq } from './id.ts'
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
    const extends_ =
      run !== null &&
      item.id.agent === run.agent &&
      item.id.seq === run.seq + count &&
      item.lamport === run.lamport + count &&
      idEquals(item.originLeft, { agent: run.agent, seq: run.seq + count - 1 }) &&
      idEquals(item.originRight, run.originRight)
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

const isId = (v: unknown): v is Id =>
  typeof v === 'object' && v !== null && isValidAgent((v as Id).agent) && Number.isInteger((v as Id).seq) && (v as Id).seq >= 0

const isCount = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0

const isRun = (v: unknown): v is SnapshotRun => {
  const r = v as Record<string, unknown> | null
  if (typeof r !== 'object' || r === null) return false
  if (!isValidAgent(r.agent) || !isCount(r.seq) || !Number.isInteger(r.lamport) || (r.lamport as number) <= 0) return false
  // With the u flag a surrogate pair is one code point, so this matches lone surrogates only.
  if (typeof r.text !== 'string' || r.text === '' || /\p{Surrogate}/u.test(r.text)) return false
  if (!(r.originLeft === null || isId(r.originLeft)) || !(r.originRight === null || isId(r.originRight))) return false
  if (!Array.isArray(r.deleted) || !r.deleted.every(isCount)) return false
  const length = [...r.text].length
  return r.deleted.length === 0 || (r.deleted as number[]).reduce((a, b) => a + b, 0) === length
}

/**
 * Check the shape of a snapshot that came from outside, and that it agrees
 * with itself: no item beyond the version vector, no item twice, every head
 * inside the version. Whether the item order is the right one cannot be
 * checked without the ops, which is the point of not having them.
 */
export function assertSnapshotShape(value: unknown): asserts value is Snapshot {
  const fail = (why: string): never => {
    throw new TypeError(`malformed snapshot: ${why}`)
  }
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
  if (!Array.isArray(s.runs) || !s.runs.every(isRun)) return fail('bad run')
  // Per agent, the seq ranges the runs cover must not overlap and must stay inside the version.
  const ranges = new Map<string, [number, number][]>()
  for (const run of s.runs as SnapshotRun[]) {
    const end = run.seq + [...run.text].length
    if (end > nextSeq(version, run.agent)) return fail('an item is ahead of the version')
    if (run.lamport + (end - run.seq) - 1 > (s.maxLamport as number)) return fail('an item is ahead of maxLamport')
    const list = ranges.get(run.agent) ?? []
    list.push([run.seq, end])
    ranges.set(run.agent, list)
  }
  for (const list of ranges.values()) {
    list.sort((a, b) => a[0] - b[0])
    for (let i = 1; i < list.length; i++) if ((list[i]?.[0] ?? 0) < (list[i - 1]?.[1] ?? 0)) return fail('an item appears twice')
  }
}
