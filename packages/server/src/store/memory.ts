import type { Op } from '@dipper/core'
import type { DocRecord, LogEntry, OpLogStore, OpLogStores, SavedSnapshot } from './types.ts'
import { assertFits, assertRecord } from './types.ts'

interface SavedLog {
  readonly algorithm: string
  readonly entries: LogEntry[]
  /** `ends[seq]`: the bytes entries 0 to `seq` would take as lines of a file, counted the way the file store counts them. */
  readonly ends: number[]
  /** Kept as JSON text, so a caller never shares objects with the store, as with a file. */
  snapshot: string | null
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

  open(docName: string, algorithm: string): OpLogStore {
    if (this.opened.has(docName)) throw new Error(`log ${docName} is already open`)
    this.opened.add(docName)
    const saved = this.logs.get(docName)
    const log: SavedLog = saved ?? { algorithm, entries: [], ends: [], snapshot: null }
    let closed = false
    const check = (): void => {
      if (closed) throw new Error(`log ${docName} is closed`)
    }
    return {
      docName,
      algorithm: log.algorithm,
      get size() {
        return log.entries.length
      },
      append: (ops: readonly Op[]): number[] => {
        check()
        if (ops.length === 0) return []
        const seqs = ops.map((_, i) => log.entries.length + i)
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
        if (!Number.isInteger(seq) || seq < 0) throw new RangeError(`invalid sequence number ${seq}`)
        return log.entries.slice(seq)
      },
      bytesFrom: (seq: number): number => {
        check()
        if (!Number.isInteger(seq) || seq < 0 || seq > log.entries.length) throw new RangeError(`invalid sequence number ${seq}`)
        return (log.ends.at(-1) ?? 0) - (seq === 0 ? 0 : log.ends[seq - 1]!)
      },
      saveSnapshot: (saved: SavedSnapshot): void => {
        check()
        assertFits(saved, log.algorithm, log.entries.length)
        log.snapshot = JSON.stringify(saved)
      },
      loadSnapshot: (): SavedSnapshot | null => {
        check()
        return log.snapshot === null ? null : (JSON.parse(log.snapshot) as SavedSnapshot)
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
