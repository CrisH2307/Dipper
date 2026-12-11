import type { Op } from '@dipper/core'

/** One logged op. `seq` is its position in this document's log, from 0 with no gaps. */
export interface LogEntry {
  readonly seq: number
  readonly op: Op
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
