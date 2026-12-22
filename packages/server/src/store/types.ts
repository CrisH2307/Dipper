import { cleanTitle } from '@dipper/core'
import type { Op, Snapshot } from '@dipper/core'

/** One logged op. `seq` is its position in this document's log, from 0 with no gaps. */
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
 * The op log of one document, append only, and the record kept beside it.
 *
 * The calls are synchronous on purpose: the relay then handles one message
 * from start to finish with nothing interleaved, at the price of blocking the
 * event loop during a write. See docs/DESIGN.md, section M5.
 */
export interface OpLogStore {
  readonly docName: string
  /** Ordering rule every op in this log was made under. */
  readonly algorithm: string
  /** Number of logged ops, which is also the next server sequence number. */
  readonly size: number
  /**
   * Add ops at the end, all in one write. Returns their server sequence
   * numbers. When this returns the ops are as durable as the store makes
   * them. When it throws, the store must not be used again: open it anew.
   */
  append(ops: readonly Op[]): number[]
  /** Entries with a server sequence number of `seq` or higher, in log order. */
  readFrom(seq: number): readonly LogEntry[]
  /**
   * How many bytes the entries with a server sequence number of `seq` or
   * higher take in the log, as UTF-8. 0 for `seq` equal to `size`. The relay
   * weighs this against the size of a snapshot. Answered without reading the
   * entries, so it may be asked after every batch.
   */
  bytesFrom(seq: number): number
  /**
   * Keep `saved` in place of any earlier snapshot. It must cover at least one
   * logged op and none beyond the log. A snapshot is a cache of the log:
   * losing one costs time, never data.
   */
  saveSnapshot(saved: SavedSnapshot): void
  /** The saved snapshot, or null when there is none that fits this log. */
  loadSnapshot(): SavedSnapshot | null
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

/** Throws unless `saved` may be kept for a log of `size` ops made under `algorithm`. */
export const assertFits = (saved: SavedSnapshot, algorithm: string, size: number): void => {
  if (!Number.isInteger(saved.seq) || saved.seq < 1 || saved.seq > size) {
    throw new RangeError(`a snapshot must cover between 1 and ${size} logged ops, got ${saved.seq}`)
  }
  if (saved.snapshot.algorithm !== algorithm) throw new Error(`a ${saved.snapshot.algorithm} snapshot does not fit a ${algorithm} log`)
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
