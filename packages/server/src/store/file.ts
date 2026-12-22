import { appendFileSync, closeSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { assertOpShape, assertSnapshotShape, isValidDocName } from '@dipper/core'
import type { Op } from '@dipper/core'
import type { DocRecord, LogEntry, OpLogStore, OpLogStores, SavedSnapshot } from './types.ts'
import { assertFits, assertRecord } from './types.ts'

const FORMAT = 'dipper-oplog'
const FORMAT_VERSION = 1
const SNAPSHOT_FORMAT = 'dipper-snapshot'
const SNAPSHOT_FORMAT_VERSION = 1
const RECORD_FORMAT = 'dipper-meta'
const RECORD_FORMAT_VERSION = 1
const NEWLINE = 0x0a

/**
 * One JSON Lines file per document: `<dataDir>/<docName>.jsonl`.
 *
 *   line 1      {"format":"dipper-oplog","version":1,"doc":"notes","algorithm":"fuguemax"}
 *   line 2...   {"seq":0,"op":{...}}
 *
 * A batch is one write followed by fsync, so `append` returns only when the
 * ops are on disk. A crash in the middle of a write leaves a prefix of the
 * batch: whole lines, then at most one cut line with no newline after it.
 * Opening the file drops that cut line. Any prefix of a batch is a valid log,
 * and none of it was acknowledged, so nothing is lost that was promised.
 *
 * A snapshot is a second file, `<dataDir>/<docName>.snapshot.json`:
 *
 *   {"format":"dipper-snapshot","version":1,"doc":"notes","seq":1000,"snapshot":{...}}
 *
 * It is written to a temporary file, synced, then renamed over the old one, so
 * a crash leaves either the old snapshot or the new one, never half of one. A
 * snapshot file that cannot be read, or that does not fit the log beside it,
 * is treated as absent: the log is the truth and the snapshot can be rebuilt.
 *
 * The record of a document is a third file, `<dataDir>/<docName>.meta.json`:
 *
 *   {"format":"dipper-meta","version":1,"id":"notes","title":"Plan","createdAt":0,"updatedAt":0,"deletedAt":null}
 *
 * It is written the same way as a snapshot, so a crash leaves the old record
 * or the new one. Unlike a snapshot it cannot be rebuilt from the log, so a
 * record file that cannot be read is an error and never "no record": a title
 * must not turn into "Untitled" without anyone noticing. A document that never
 * had a record has no such file. A deleted document keeps all three files:
 * its record carries the time in `deletedAt`, and `restoreDoc` clears it.
 */
export class FileStores implements OpLogStores {
  readonly dir: string
  private readonly opened = new Set<string>()

  constructor(dataDir: string) {
    this.dir = resolve(dataDir)
    mkdirSync(this.dir, { recursive: true })
  }

  open(docName: string, algorithm: string): OpLogStore {
    const path = this.pathOf(docName)
    if (this.opened.has(docName)) throw new Error(`log ${docName} is already open`)
    const snapshotPath = join(this.dir, `${docName}.snapshot.json`)
    const recordPath = join(this.dir, `${docName}.meta.json`)
    const store = new FileStore(path, snapshotPath, recordPath, docName, algorithm, () => this.opened.delete(docName))
    this.opened.add(docName)
    return store
  }

  private pathOf(docName: string): string {
    // Names reach here already checked by the protocol. Checked again because a
    // file path is the wrong place to trust a caller.
    if (!isValidDocName(docName)) throw new Error(`invalid document name ${JSON.stringify(docName)}`)
    const path = join(this.dir, `${docName}.jsonl`)
    if (dirname(path) !== this.dir) throw new Error(`document name ${JSON.stringify(docName)} leaves the data directory`)
    return path
  }
}

class FileStore implements OpLogStore {
  readonly docName: string
  readonly algorithm: string
  private readonly path: string
  private readonly snapshotPath: string
  private readonly recordPath: string
  private readonly entries: LogEntry[] = []
  /** `ends[seq]` is how many bytes the lines of entries 0 to `seq` take together. One number per entry, next to the entry itself. */
  private readonly ends: number[] = []
  private readonly onClose: () => void
  /** False until the header line is on disk. It is written with the first batch. */
  private hasHeader = false
  private fd: number | null = null
  private closed = false

  constructor(path: string, snapshotPath: string, recordPath: string, docName: string, algorithm: string, onClose: () => void) {
    this.path = path
    this.snapshotPath = snapshotPath
    this.recordPath = recordPath
    this.docName = docName
    this.onClose = onClose
    this.algorithm = this.load() ?? algorithm
  }

  get size(): number {
    return this.entries.length
  }

  append(ops: readonly Op[]): number[] {
    this.assertOpen()
    if (ops.length === 0) return []
    const first = this.entries.length
    let data = this.hasHeader ? '' : `${JSON.stringify({ format: FORMAT, version: FORMAT_VERSION, doc: this.docName, algorithm: this.algorithm })}\n`
    const sizes: number[] = []
    for (const [i, op] of ops.entries()) {
      const line = `${JSON.stringify({ seq: first + i, op })}\n`
      sizes.push(Buffer.byteLength(line))
      data += line
    }
    try {
      this.fd ??= openSync(this.path, 'a')
      appendFileSync(this.fd, data)
      fsyncSync(this.fd)
      if (!this.hasHeader) syncDir(dirname(this.path))
    } catch (e) {
      // The file may now hold part of the batch. Memory no longer matches it,
      // so this store is finished: reopening reads the file again.
      this.close()
      throw e
    }
    this.hasHeader = true
    ops.forEach((op, i) => this.push({ seq: first + i, op }, sizes[i]!))
    return ops.map((_, i) => first + i)
  }

  bytesFrom(seq: number): number {
    this.assertOpen()
    if (!Number.isInteger(seq) || seq < 0 || seq > this.entries.length) throw new RangeError(`invalid sequence number ${seq}`)
    return (this.ends.at(-1) ?? 0) - (seq === 0 ? 0 : this.ends[seq - 1]!)
  }

  readFrom(seq: number): readonly LogEntry[] {
    this.assertOpen()
    if (!Number.isInteger(seq) || seq < 0) throw new RangeError(`invalid sequence number ${seq}`)
    return this.entries.slice(seq)
  }

  saveSnapshot(saved: SavedSnapshot): void {
    this.assertOpen()
    assertFits(saved, this.algorithm, this.entries.length)
    const data = JSON.stringify({ format: SNAPSHOT_FORMAT, version: SNAPSHOT_FORMAT_VERSION, doc: this.docName, seq: saved.seq, snapshot: saved.snapshot })
    replaceFile(this.snapshotPath, data)
  }

  saveRecord(record: DocRecord): void {
    this.assertOpen()
    writeRecord(this.recordPath, record, this.docName)
  }

  loadRecord(): DocRecord | null {
    this.assertOpen()
    return readRecord(this.recordPath, this.docName)
  }

  loadSnapshot(): SavedSnapshot | null {
    this.assertOpen()
    let text: string
    try {
      text = readFileSync(this.snapshotPath, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw e
    }
    const file = parseObject(text)
    if (file === null || file.format !== SNAPSHOT_FORMAT || file.version !== SNAPSHOT_FORMAT_VERSION || file.doc !== this.docName) return null
    try {
      assertSnapshotShape(file.snapshot)
      const saved: SavedSnapshot = { seq: file.seq as number, snapshot: file.snapshot }
      assertFits(saved, this.algorithm, this.entries.length)
      return saved
    } catch {
      return null
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    if (this.fd !== null) closeSync(this.fd)
    this.fd = null
    this.onClose()
  }

  private assertOpen(): void {
    if (this.closed) throw new Error(`log ${this.docName} is closed`)
  }

  /** Keep one more entry, whose line in the file takes `bytes`. */
  private push(entry: LogEntry, bytes: number): void {
    this.entries.push(entry)
    this.ends.push((this.ends.at(-1) ?? 0) + bytes)
  }

  /** Read the file into memory. Returns the algorithm in its header, or null for a new log. */
  private load(): string | null {
    let bytes: Buffer
    try {
      bytes = readFileSync(this.path)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw e
    }
    const end = bytes.lastIndexOf(NEWLINE) + 1
    // No complete line: the first write never finished, so nothing was logged.
    if (end === 0) {
      if (bytes.length > 0) truncate(this.path, 0)
      return null
    }

    const fail = (line: number, why: string): never => {
      throw new Error(`corrupt log ${this.path}: line ${line}: ${why}`)
    }
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, end))
    } catch {
      throw new Error(`corrupt log ${this.path}: not UTF-8`)
    }
    const lines = text.slice(0, -1).split('\n')

    const header = parseObject(lines[0] ?? '')
    if (header === null) return fail(1, 'the header is not a JSON object')
    if (header.format !== FORMAT || header.version !== FORMAT_VERSION) return fail(1, `expected format ${FORMAT} version ${FORMAT_VERSION}`)
    // Also catches two names that differ only by case on a file system that folds case.
    if (header.doc !== this.docName) return fail(1, `this is the log of ${JSON.stringify(header.doc)}, not of ${JSON.stringify(this.docName)}`)
    if (typeof header.algorithm !== 'string' || header.algorithm === '') return fail(1, 'the header names no algorithm')

    for (let i = 1; i < lines.length; i++) {
      const entry = parseObject(lines[i] ?? '')
      if (entry === null) return fail(i + 1, 'not a JSON object')
      if (entry.seq !== i - 1) return fail(i + 1, `expected sequence number ${i - 1}`)
      try {
        assertOpShape(entry.op)
      } catch {
        return fail(i + 1, 'malformed op')
      }
      // The line and the newline after it. Every line read here ends in one.
      this.push({ seq: i - 1, op: entry.op }, Buffer.byteLength(lines[i]!) + 1)
    }
    // Cut the torn tail only now: a file that failed a check above is left as found.
    if (end < bytes.length) truncate(this.path, end)
    this.hasHeader = true
    return header.algorithm
  }
}

const parseObject = (line: string): Record<string, unknown> | null => {
  try {
    const value: unknown = JSON.parse(line)
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}

const truncate = (path: string, length: number): void => {
  const fd = openSync(path, 'r+')
  try {
    ftruncateSync(fd, length)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/**
 * Put `data` in place of the file at `path`, all of it or none: written to a
 * temporary file, synced, then renamed over the old one. A crash leaves the
 * old file or the new one. A leftover temporary file is written over next time.
 */
const writeRecord = (recordPath: string, record: DocRecord, docName: string): void => {
  const { id, title, createdAt, updatedAt, deletedAt } = assertRecord(record, docName)
  replaceFile(recordPath, JSON.stringify({ format: RECORD_FORMAT, version: RECORD_FORMAT_VERSION, id, title, createdAt, updatedAt, deletedAt }))
}

/** The record in `recordPath`, or null when there is no such file. Throws on a file it cannot trust. */
const readRecord = (recordPath: string, docName: string): DocRecord | null => {
  let text: string
  try {
    text = readFileSync(recordPath, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
  const fail = (why: string): never => {
    throw new Error(`corrupt record ${recordPath}: ${why}`)
  }
  const file = parseObject(text)
  if (file === null) return fail('not a JSON object')
  if (file.format !== RECORD_FORMAT || file.version !== RECORD_FORMAT_VERSION) return fail(`expected format ${RECORD_FORMAT} version ${RECORD_FORMAT_VERSION}`)
  try {
    // Also catches two names that differ only by case on a file system that folds case.
    return assertRecord(file, docName)
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e))
  }
}

/** What `restoreDoc` found and did. `deletedAt` is the time the record carried before. */
export interface RestoreResult {
  readonly restored: boolean
  readonly deletedAt: number | null
  readonly record: DocRecord
}

/**
 * Bring a deleted document back: clear `deletedAt` in its record. This is the
 * whole of a restore, because a delete removes nothing: the log and the
 * snapshot are where they were. It runs on the relay's machine, next to the
 * data folder, and the relay need not stop for it: a deleted document is
 * never loaded, so the relay reads the record again at the next hello.
 *
 * A document that is not deleted is left as found. An ID with no record is
 * an error, so a mistyped ID cannot pass for a restore. Nothing is created.
 */
export const restoreDoc = (dataDir: string, docName: string, now: number): RestoreResult => {
  if (!isValidDocName(docName)) throw new Error(`${JSON.stringify(docName)} is not a document name`)
  const dir = resolve(dataDir)
  const recordPath = join(dir, `${docName}.meta.json`)
  const record = readRecord(recordPath, docName)
  if (record === null) throw new Error(`no record of ${docName} in ${dir}: nothing to restore`)
  if (record.deletedAt === null) return { restored: false, deletedAt: null, record }
  const next: DocRecord = { ...record, updatedAt: now, deletedAt: null }
  writeRecord(recordPath, next, docName)
  return { restored: true, deletedAt: record.deletedAt, record: next }
}

const replaceFile = (path: string, data: string): void => {
  const temp = `${path}.tmp`
  const fd = openSync(temp, 'w')
  try {
    writeSync(fd, data)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(temp, path)
  syncDir(dirname(path))
}

/** Make a new file's directory entry durable. Windows cannot open a directory for this. */
const syncDir = (dir: string): void => {
  if (process.platform === 'win32') return
  const fd = openSync(dir, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}
