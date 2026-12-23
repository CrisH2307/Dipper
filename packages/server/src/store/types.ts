import { cleanTitle } from '@dipper/core'
import type { Op, OpRun, Snapshot } from '@dipper/core'

/** One logged op. `seq` is its position in this document's log, from 0 with no gaps. A cut never changes it. */
export interface LogEntry {
  readonly seq: number
  readonly op: Op
}

/**
 * A document snapshot and the number of log entries it covers. The ops that
 * came after it are `readFrom(seq)`.
 */
export interface SavedSnapshot {
  readonly seq: number
  readonly snapshot: Snapshot
}

/**
 * What the relay keeps about a document besides its ops. Times are
 * milliseconds since 1970, handed in by whoever starts the relay.
 */
export interface DocRecord {
  /** The document's name on the relay. It never changes. */
  readonly id: string
  /** Null until someone names the document. */
  readonly title: string | null
  /** When the record was first written. */
  readonly createdAt: number
  readonly updatedAt: number
  /** Null for a document that is not deleted. Set by a delete, cleared only by `scripts/restore-doc.mjs`. */
  readonly deletedAt: number | null
}

/**
 * The op log of one document, and the record kept beside it. Ops are only
 * ever added at the end. A cut moves the oldest ones out of the log into an
 * archive, and nothing is deleted.
 *
 * The calls are synchronous on purpose: the relay then handles one message
 * from start to finish with nothing interleaved, at the price of blocking the
 * event loop during a write. See docs/DESIGN.md, section M5.
 */
export interface OpLogStore {
  readonly docName: string
  /** Ordering rule every op in this log was made under. */
  readonly algorithm: string
  /** Number of ops ever logged, which is also the next server sequence number. A cut does not lower it. */
  readonly size: number
  /**
   * Where the log begins: the server sequence number of its first entry. 0
   * until the first cut. The ops below it are in the archive, and the
   * document they add up to is `loadBase()`.
   */
  readonly base: number
  /**
   * Add ops at the end, all in one write. Returns their server sequence
   * numbers. When this returns the ops are as durable as the store makes
   * them. When it throws, the store must not be used again: open it anew.
   */
  append(ops: readonly Op[]): number[]
  /** Entries with a server sequence number of `seq` or higher, in log order. `seq` must not be below `base`. */
  readFrom(seq: number): readonly LogEntry[]
  /**
   * What `readFrom(seq)` gives, as runs: the first op of the first run has
   * the sequence number `seq`, and each op after it the next one. For a
   * caller that can do without one object per op, such as picking what a
   * client lacks. How the ops are split into runs is the store's business
   * and may differ from one call to the next.
   */
  runsFrom(seq: number): readonly OpRun[]
  /**
   * How many bytes the entries with a server sequence number of `seq` or
   * higher take in the log, as UTF-8. 0 for `seq` equal to `size`. The relay
   * weighs this against the size of a snapshot. Answered without reading the
   * entries, so it may be asked after every batch. `seq` must not be below
   * `base`.
   */
  bytesFrom(seq: number): number
  /**
   * Keep `saved` in place of any earlier snapshot. It must cover at least one
   * logged op, none beyond the log, and everything below `base`. A snapshot
   * is a cache of the base and the log: losing one costs time, never data.
   */
  saveSnapshot(saved: SavedSnapshot): void
  /** The saved snapshot, or null when there is none that fits this log. */
  loadSnapshot(): SavedSnapshot | null
  /**
   * Cut the log below `base`: a snapshot of exactly the first `base.seq`
   * logged ops, further on than the base so far. The entries below it go to
   * the end of the archive, `base` is kept as the base, and the log then
   * begins at `base.seq`. Nothing is deleted, and no entry is archived twice.
   *
   * From then on the base is data, not a cache: it is the only form in which
   * the relay still reads the ops below it.
   *
   * When this throws, `base` and `readFrom` still describe the log truly and
   * the store can be used on, unless it reports itself closed. A cut that
   * stopped halfway is finished by the next one.
   */
  cutBelow(base: SavedSnapshot): void
  /** The base the log was last cut at, or null for a log that was never cut. */
  loadBase(): SavedSnapshot | null
  /**
   * Keep `record` in place of any earlier one. When this returns the record
   * is as durable as the store makes it. When it throws, the earlier record
   * is still the one kept, and the store can be used on. A record needs no
   * ops: naming a document does not start its log or pin its algorithm.
   */
  saveRecord(record: DocRecord): void
  /** The saved record, or null for a document that never got one. */
  loadRecord(): DocRecord | null
  /** Release what the store holds open. The log and the record stay. */
  close(): void
}

/** Where logs live. One store is open per document at a time. */
export interface OpLogStores {
  /**
   * Open the log of `docName`. A log that already exists keeps its own
   * algorithm, which may differ from the one asked for: the caller compares.
   * A new log takes `algorithm`, and leaves nothing behind until its first
   * append, so a name that was only looked at does not pin an ordering.
   */
  open(docName: string, algorithm: string): OpLogStore
}

/**
 * Throws unless `saved` may be kept for a log of `size` ops made under
 * `algorithm` that begins at `base`.
 */
export const assertFits = (saved: SavedSnapshot, algorithm: string, size: number, base = 0): void => {
  const least = Math.max(1, base)
  if (!Number.isInteger(saved.seq) || saved.seq < least || saved.seq > size) {
    throw new RangeError(`a snapshot must cover between ${least} and ${size} logged ops, got ${saved.seq}`)
  }
  if (saved.snapshot.algorithm !== algorithm) throw new Error(`a ${saved.snapshot.algorithm} snapshot does not fit a ${algorithm} log`)
}

/** Throws unless `base` may become the base of a log of `size` ops under `algorithm` whose base so far is `current`. */
export const assertCut = (base: SavedSnapshot, algorithm: string, size: number, current: number): void => {
  if (!Number.isInteger(base.seq) || base.seq <= current || base.seq > size) {
    throw new RangeError(`a cut must be above ${current} and at most ${size}, got ${base.seq}`)
  }
  if (base.snapshot.algorithm !== algorithm) throw new Error(`a ${base.snapshot.algorithm} snapshot does not fit a ${algorithm} log`)
}

const isTime = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0

/** Throws unless `record` is a well formed record of the document `docName`. Used on the way in and on the way out. */
export const assertRecord = (record: unknown, docName: string): DocRecord => {
  const fail = (why: string): never => {
    throw new Error(`not a record of ${docName}: ${why}`)
  }
  if (typeof record !== 'object' || record === null || Array.isArray(record)) return fail('not an object')
  const r = record as Record<string, unknown>
  if (r.id !== docName) return fail(`it names ${JSON.stringify(r.id)}`)
  if (r.title !== null && (typeof r.title !== 'string' || cleanTitle(r.title) !== r.title)) return fail('the title is not a trimmed line of 1 to 200 characters')
  if (!isTime(r.createdAt) || !isTime(r.updatedAt)) return fail('a time is not a whole number of milliseconds')
  if (r.deletedAt !== null && !isTime(r.deletedAt)) return fail('deletedAt is neither null nor a time')
  return { id: docName, title: r.title, createdAt: r.createdAt, updatedAt: r.updatedAt, deletedAt: r.deletedAt }
}
