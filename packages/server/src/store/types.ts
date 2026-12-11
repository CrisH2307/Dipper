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
 * The op log of one document, append only.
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
   * Keep `saved` in place of any earlier snapshot. It must cover at least one
   * logged op and none beyond the log. A snapshot is a cache of the log:
   * losing one costs time, never data.
   */
  saveSnapshot(saved: SavedSnapshot): void
  /** The saved snapshot, or null when there is none that fits this log. */
  loadSnapshot(): SavedSnapshot | null
  /** Release what the store holds open. The log itself stays. */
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
