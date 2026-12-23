import type { Op } from '@dipper/core'
import { LineIndex, bytesFrom, bytesOf, linesOf } from './lines.ts'
import type { DocRecord, LogEntry, OpLogStore, OpLogStores, SavedSnapshot } from './types.ts'
import { assertCut, assertFits, assertRecord } from './types.ts'

interface SavedLog {
  readonly algorithm: string
  /** The entries from `first` on. `entries[i]` has the sequence number `first + i`. */
  entries: LogEntry[]
  /** The lines the entries would be in a file, counted the way the file store counts them: one line per run of a batch. */
  lines: LineIndex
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
    const log: SavedLog = saved ?? { algorithm, entries: [], lines: new LineIndex(), first: 0, snapshot: null, base: null, archive: [] }
    let closed = false
    const check = (): void => {
      if (closed) throw new Error(`log ${docName} is closed`)
    }
    const size = (): number => log.first + log.entries.length
    const opsIn = (from: number, to: number): Op[] => log.entries.slice(from - log.first, to - log.first).map((entry) => entry.op)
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
        const first = size()
        const seqs = ops.map((_, i) => first + i)
        const lines = linesOf(first, ops)
        ops.forEach((op, i) => log.entries.push({ seq: seqs[i]!, op }))
        for (const line of lines) log.lines.push(line.seq, Buffer.byteLength(line.text))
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
        return bytesFrom(log.lines, seq, size(), opsIn)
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
        const end = size()
        // A cut inside a line leaves the rest of that line as a line of its own, as in a file.
        const lines = new LineIndex()
        for (let at = base.seq; at < end; ) {
          const i = log.lines.at(at)
          const next = log.lines.nextOf(i, end)
          lines.push(at, log.lines.seqOf(i) === at ? log.lines.startOf(i + 1) - log.lines.startOf(i) : bytesOf(linesOf(at, opsIn(at, next))))
          at = next
        }
        log.archive.push(...log.entries.slice(0, cut))
        log.base = JSON.stringify(base)
        log.entries = log.entries.slice(cut)
        log.lines = lines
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
