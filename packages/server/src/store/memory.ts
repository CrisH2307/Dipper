import type { Op, OpRun } from '@dipper/core'
import { HeldOps } from './held.ts'
import { LineIndex, bytesFrom, linesOf, packedLines } from './lines.ts'
import type { DocRecord, LogEntry, OpLogStore, OpLogStores, SavedSnapshot } from './types.ts'
import { assertCut, assertFits, assertRecord } from './types.ts'

interface SavedLog {
  readonly algorithm: string
  /** The ops from where the log begins on, kept as runs, as the file store keeps them. */
  readonly held: HeldOps
  /** The lines the entries would be in a file, counted the way the file store counts them: one line per run of a batch. */
  lines: LineIndex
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
    const log = this.logs.get(docName)
    return [...this.archiveOf(docName), ...(log === undefined ? [] : log.held.entries(log.held.first))]
  }

  open(docName: string, algorithm: string): OpLogStore {
    if (this.opened.has(docName)) throw new Error(`log ${docName} is already open`)
    this.opened.add(docName)
    const saved = this.logs.get(docName)
    const log: SavedLog = saved ?? { algorithm, held: new HeldOps(), lines: new LineIndex(), snapshot: null, base: null, archive: [] }
    let closed = false
    // The newest snapshot saved or read through this handle, as the file store keeps it: a cut lets no line cross it.
    let newest: number | null = null
    const check = (): void => {
      if (closed) throw new Error(`log ${docName} is closed`)
    }
    const size = (): number => log.held.size
    const opsIn = (from: number, to: number): Op[] => log.held.ops(from, to)
    return {
      docName,
      algorithm: log.algorithm,
      get size() {
        return size()
      },
      get base() {
        return log.held.first
      },
      append: (ops: readonly Op[]): number[] => {
        check()
        if (ops.length === 0) return []
        const first = size()
        const seqs = ops.map((_, i) => first + i)
        const lines = linesOf(first, ops)
        for (const op of ops) log.held.push(op)
        for (const line of lines) log.lines.push(line.seq, Buffer.byteLength(line.text))
        this.logs.set(docName, log)
        return seqs
      },
      readFrom: (seq: number): readonly LogEntry[] => {
        check()
        if (!Number.isInteger(seq) || seq < log.held.first) throw new RangeError(`invalid sequence number ${seq}: the log begins at ${log.held.first}`)
        return log.held.entries(seq)
      },
      runsFrom: (seq: number): readonly OpRun[] => {
        check()
        if (!Number.isInteger(seq) || seq < log.held.first) throw new RangeError(`invalid sequence number ${seq}: the log begins at ${log.held.first}`)
        return log.held.runs(seq)
      },
      bytesFrom: (seq: number): number => {
        check()
        if (!Number.isInteger(seq) || seq < log.held.first || seq > size()) throw new RangeError(`invalid sequence number ${seq}: the log holds ${log.held.first} to ${size()}`)
        return bytesFrom(log.lines, seq, size(), opsIn)
      },
      saveSnapshot: (saved: SavedSnapshot): void => {
        check()
        assertFits(saved, log.algorithm, size(), log.held.first)
        log.snapshot = JSON.stringify(saved)
        newest = saved.seq
      },
      loadSnapshot: (): SavedSnapshot | null => {
        check()
        if (log.snapshot === null) return null
        const kept = JSON.parse(log.snapshot) as SavedSnapshot
        // A snapshot from before a cut that holds less than the base cannot be built on any more.
        if (kept.seq < log.held.first) return null
        newest = kept.seq
        return kept
      },
      cutBelow: (base: SavedSnapshot): void => {
        check()
        assertCut(base, log.algorithm, size(), log.held.first)
        const first = log.held.first
        log.archive.push(...log.held.ops(first, base.seq).map((op, i) => ({ seq: first + i, op })))
        log.base = JSON.stringify(base)
        log.held.beginAt(base.seq)
        // The lines a file store writes when it cuts: the ops from the base on, packed.
        const lines = new LineIndex()
        for (const line of packedLines((seq) => log.held.runs(seq), base.seq, size(), newest)) lines.push(line.seq, Buffer.byteLength(line.text))
        log.lines = lines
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
