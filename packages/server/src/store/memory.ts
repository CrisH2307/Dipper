import type { Op } from '@dipper/core'
import type { DocRecord, LogEntry, OpLogStore, OpLogStores, SavedSnapshot } from './types.ts'
import { assertCut, assertFits, assertRecord } from './types.ts'

interface SavedLog {
  readonly algorithm: string
  /** The entries from `first` on. `entries[i]` has the sequence number `first + i`. */
  entries: LogEntry[]
  /** `ends[i]`: the bytes `entries[0]` to `entries[i]` would take as lines of a file, counted the way the file store counts them. */
  ends: number[]
  /** Where the log begins, and with it the sequence number of `entries[0]`. */
  first: number
  /** Kept as JSON text, so a caller never shares objects with the store, as with a file. */
  snapshot: string | null
  /** The base of the last cut, as JSON text. Null until the first cut. */
  base: string | null
  /** Everything cut so far, oldest first. */
  readonly archive: LogEntry[]
}

/**
 * Logs kept in memory, for tests. They outlive `close`, like files do, so a
 * test can close a relay and start another on the same logs.
 */
export class MemoryStores implements OpLogStores {
  private readonly logs = new Map<string, SavedLog>()
  /** Records by document, as JSON text. Apart from the logs: a document can have a record and no ops. */
  private readonly records = new Map<string, string>()
  private readonly opened = new Set<string>()

  /** The entries cut from the log of `docName` so far, oldest first. For tests: the relay never reads an archive. */
  archiveOf(docName: string): LogEntry[] {
    return [...(this.logs.get(docName)?.archive ?? [])]
  }

  /** Every entry ever logged for `docName`: the archive, then the log. For tests, and it works while the log is open. */
  historyOf(docName: string): LogEntry[] {
    return [...this.archiveOf(docName), ...(this.logs.get(docName)?.entries ?? [])]
  }

  open(docName: string, algorithm: string): OpLogStore {
    if (this.opened.has(docName)) throw new Error(`log ${docName} is already open`)
    this.opened.add(docName)
    const saved = this.logs.get(docName)
    const log: SavedLog = saved ?? { algorithm, entries: [], ends: [], first: 0, snapshot: null, base: null, archive: [] }
    let closed = false
    const check = (): void => {
      if (closed) throw new Error(`log ${docName} is closed`)
    }
    const size = (): number => log.first + log.entries.length
    /** Bytes of the entries below `seq` that the log still holds. */
    const endOf = (seq: number): number => (seq === log.first ? 0 : log.ends[seq - log.first - 1]!)
    return {
      docName,
      algorithm: log.algorithm,
      get size() {
        return size()
      },
      get base() {
        return log.first
      },
      append: (ops: readonly Op[]): number[] => {
        check()
        if (ops.length === 0) return []
        const seqs = ops.map((_, i) => size() + i)
        ops.forEach((op, i) => {
          const entry = { seq: seqs[i]!, op }
          log.entries.push(entry)
          log.ends.push((log.ends.at(-1) ?? 0) + Buffer.byteLength(`${JSON.stringify(entry)}\n`))
        })
        this.logs.set(docName, log)
        return seqs
      },
      readFrom: (seq: number): readonly LogEntry[] => {
        check()
        if (!Number.isInteger(seq) || seq < log.first) throw new RangeError(`invalid sequence number ${seq}: the log begins at ${log.first}`)
        return log.entries.slice(seq - log.first)
      },
      bytesFrom: (seq: number): number => {
        check()
        if (!Number.isInteger(seq) || seq < log.first || seq > size()) throw new RangeError(`invalid sequence number ${seq}: the log holds ${log.first} to ${size()}`)
        return (log.ends.at(-1) ?? 0) - endOf(seq)
      },
      saveSnapshot: (saved: SavedSnapshot): void => {
        check()
        assertFits(saved, log.algorithm, size(), log.first)
        log.snapshot = JSON.stringify(saved)
      },
      loadSnapshot: (): SavedSnapshot | null => {
        check()
        if (log.snapshot === null) return null
        const kept = JSON.parse(log.snapshot) as SavedSnapshot
        // A snapshot from before a cut that holds less than the base cannot be built on any more.
        return kept.seq < log.first ? null : kept
      },
      cutBelow: (base: SavedSnapshot): void => {
        check()
        assertCut(base, log.algorithm, size(), log.first)
        const cut = base.seq - log.first
        const gone = endOf(base.seq)
        log.archive.push(...log.entries.slice(0, cut))
        log.base = JSON.stringify(base)
        log.entries = log.entries.slice(cut)
        log.ends = log.ends.slice(cut).map((end) => end - gone)
        log.first = base.seq
      },
      loadBase: (): SavedSnapshot | null => {
        check()
        return log.base === null ? null : (JSON.parse(log.base) as SavedSnapshot)
      },
      saveRecord: (record: DocRecord): void => {
        check()
        this.records.set(docName, JSON.stringify(assertRecord(record, docName)))
      },
      loadRecord: (): DocRecord | null => {
        check()
        const text = this.records.get(docName)
        return text === undefined ? null : (JSON.parse(text) as DocRecord)
      },
      close: (): void => {
        closed = true
        this.opened.delete(docName)
      },
    }
  }
}
