import { appendFileSync, closeSync, fstatSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { assertOpShape, assertSnapshotShape, isValidDocName } from '@dipper/core'
import type { Op } from '@dipper/core'
import type { DocRecord, LogEntry, OpLogStore, OpLogStores, SavedSnapshot } from './types.ts'
import { assertCut, assertFits, assertRecord } from './types.ts'

const FORMAT = 'dipper-oplog'
/** Version 2 added `base` to the header. A version 1 log has none and begins at 0. */
const FORMAT_VERSION = 2
const BASE_FORMAT = 'dipper-base'
const BASE_FORMAT_VERSION = 1
const ARCHIVE_FORMAT = 'dipper-archive'
const ARCHIVE_FORMAT_VERSION = 1
/** How many bytes of the log are copied at a time when a cut moves its lines to another file. */
const COPY_PIECE = 4 * 1024 * 1024
/** How much of the end of an archive is read to find its last line. Doubled until a whole line is in it. */
const TAIL_WINDOW = 64 * 1024
const SNAPSHOT_FORMAT = 'dipper-snapshot'
const SNAPSHOT_FORMAT_VERSION = 1
const RECORD_FORMAT = 'dipper-meta'
const RECORD_FORMAT_VERSION = 1
const NEWLINE = 0x0a
const NO_LINE = Buffer.alloc(0)

/**
 * One JSON Lines file per document: `<dataDir>/<docName>.jsonl`.
 *
 *   line 1      {"format":"dipper-oplog","version":2,"doc":"notes","algorithm":"fuguemax","base":0}
 *   line 2...   {"seq":0,"op":{...}}
 *
 * `base` is the sequence number of the first entry. It is 0 until the log is
 * cut, see below.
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
 * had a record has no such file. A deleted document keeps all its files:
 * its record carries the time in `deletedAt`, and `restoreDoc` clears it.
 *
 * A cut (`cutBelow`) moves the oldest entries out of the log, so the log
 * stops growing with the history of a document. It leaves two more files:
 *
 *   `<docName>.base.json`       {"format":"dipper-base","version":1,"doc":"notes","seq":1000,"snapshot":{...}}
 *   `<docName>.archive.jsonl`   a header line, then every entry ever cut, from seq 0 on
 *
 * The base is the document as it was after the first `seq` logged ops. The
 * log then begins at `seq`. Unlike a snapshot, a base is data: it is the only
 * form in which the relay still reads those ops, so a base file that is
 * missing or cannot be read is an error. The archive is only ever added to
 * and nothing here reads it back, apart from its last line.
 *
 * A cut takes three steps, each safe to stop after:
 *
 *   1. Add the entries below the new base to the end of the archive, synced.
 *      Entries the archive already has are skipped, so none is there twice.
 *   2. Put the new base in place of the old one (temporary file, sync, rename).
 *   3. Write the log again from the new base on (temporary file, sync, rename).
 *
 * After a crash between 1 and 2 the archive is ahead of the log, which harms
 * nothing. After a crash between 2 and 3 the base is ahead of the log's
 * header: opening the log then leaves out the entries below the base, and the
 * next cut writes the log again. An entry is never taken out of the log
 * before it is in the archive and inside the base, both synced.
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
    const paths: Paths = {
      log: path,
      snapshot: join(this.dir, `${docName}.snapshot.json`),
      record: join(this.dir, `${docName}.meta.json`),
      base: join(this.dir, `${docName}.base.json`),
      archive: join(this.dir, `${docName}.archive.jsonl`),
    }
    const store = new FileStore(paths, docName, algorithm, () => this.opened.delete(docName))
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

interface Paths {
  readonly log: string
  readonly snapshot: string
  readonly record: string
  readonly base: string
  readonly archive: string
}

class FileStore implements OpLogStore {
  readonly docName: string
  readonly algorithm: string
  private readonly paths: Paths
  /** The entries from `first` on: `entries[i]` has the sequence number `first + i`. */
  private entries: LogEntry[] = []
  /** `ends[i]` is how many bytes the lines of `entries[0]` to `entries[i]` take together. One number per entry, next to the entry itself. */
  private ends: number[] = []
  /**
   * Where the log begins. The file may begin earlier, after a cut that did
   * not get to write the log again: the entries below `first` are then still
   * in the file, and never in `entries`.
   */
  private first = 0
  /**
   * The byte of the log file at which the line of entry `first` begins. With
   * `ends` it says where every entry in memory is in the file, so a cut can
   * copy lines from file to file as bytes and need not write them out again.
   */
  private start = 0
  /** The base as read when the log was opened, kept for the first `loadBase` so that a base is not read twice in a row. */
  private baseAtOpen: SavedSnapshot | null = null
  private readonly onClose: () => void
  /** False until the header line is on disk. It is written with the first batch. */
  private hasHeader = false
  private fd: number | null = null
  private closed = false

  constructor(paths: Paths, docName: string, algorithm: string, onClose: () => void) {
    this.paths = paths
    this.docName = docName
    this.onClose = onClose
    this.algorithm = this.load() ?? algorithm
  }

  get size(): number {
    return this.first + this.entries.length
  }

  get base(): number {
    return this.first
  }

  append(ops: readonly Op[]): number[] {
    this.assertOpen()
    if (ops.length === 0) return []
    const first = this.size
    const header = this.hasHeader ? '' : this.headerLine(this.first)
    let data = header
    const sizes: number[] = []
    for (const [i, op] of ops.entries()) {
      const line = `${JSON.stringify({ seq: first + i, op })}\n`
      sizes.push(Buffer.byteLength(line))
      data += line
    }
    try {
      this.fd ??= openSync(this.paths.log, 'a')
      appendFileSync(this.fd, data)
      fsyncSync(this.fd)
      if (!this.hasHeader) syncDir(dirname(this.paths.log))
    } catch (e) {
      // The file may now hold part of the batch. Memory no longer matches it,
      // so this store is finished: reopening reads the file again.
      this.close()
      throw e
    }
    if (!this.hasHeader) this.start = Buffer.byteLength(header)
    this.hasHeader = true
    ops.forEach((op, i) => this.push({ seq: first + i, op }, sizes[i]!))
    return ops.map((_, i) => first + i)
  }

  bytesFrom(seq: number): number {
    this.assertOpen()
    if (!Number.isInteger(seq) || seq < this.first || seq > this.size) throw new RangeError(`invalid sequence number ${seq}: the log holds ${this.first} to ${this.size}`)
    return (this.ends.at(-1) ?? 0) - this.endOf(seq)
  }

  readFrom(seq: number): readonly LogEntry[] {
    this.assertOpen()
    if (!Number.isInteger(seq) || seq < this.first) throw new RangeError(`invalid sequence number ${seq}: the log begins at ${this.first}`)
    return this.entries.slice(seq - this.first)
  }

  saveSnapshot(saved: SavedSnapshot): void {
    this.assertOpen()
    assertFits(saved, this.algorithm, this.size, this.first)
    const data = JSON.stringify({ format: SNAPSHOT_FORMAT, version: SNAPSHOT_FORMAT_VERSION, doc: this.docName, seq: saved.seq, snapshot: saved.snapshot })
    replaceFile(this.paths.snapshot, data)
  }

  saveRecord(record: DocRecord): void {
    this.assertOpen()
    writeRecord(this.paths.record, record, this.docName)
  }

  loadRecord(): DocRecord | null {
    this.assertOpen()
    return readRecord(this.paths.record, this.docName)
  }

  loadSnapshot(): SavedSnapshot | null {
    this.assertOpen()
    let text: string
    try {
      text = readFileSync(this.paths.snapshot, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw e
    }
    const file = parseObject(text)
    if (file === null || file.format !== SNAPSHOT_FORMAT || file.version !== SNAPSHOT_FORMAT_VERSION || file.doc !== this.docName) return null
    try {
      assertSnapshotShape(file.snapshot)
      const saved: SavedSnapshot = { seq: file.seq as number, snapshot: file.snapshot }
      // Also turns away a snapshot from before a cut that holds less than the base.
      assertFits(saved, this.algorithm, this.size, this.first)
      return saved
    } catch {
      return null
    }
  }

  cutBelow(base: SavedSnapshot): void {
    this.assertOpen()
    assertCut(base, this.algorithm, this.size, this.first)
    this.baseAtOpen = null
    // 1. The archive first: from here on it holds every entry below the new base.
    this.archive(base.seq)
    // 2. The new base in place of the old one. A failure before the rename leaves the old base, and nothing has changed.
    renameInto(this.paths.base, JSON.stringify({ format: BASE_FORMAT, version: BASE_FORMAT_VERSION, doc: this.docName, seq: base.seq, snapshot: base.snapshot }))
    // The base file is the new one now, so the log begins there, whatever happens below.
    const cut = base.seq - this.first
    const gone = this.endOf(base.seq)
    this.entries = this.entries.slice(cut)
    this.ends = this.ends.slice(cut).map((end) => end - gone)
    this.first = base.seq
    this.start += gone
    // The rename of the base must be on disk before the log loses its first
    // entries. If this fails the log file is left as it is.
    syncDir(dirname(this.paths.base))
    // 3. The log again, from the base on. A failure leaves the old file, which still takes appends.
    this.rewrite()
  }

  loadBase(): SavedSnapshot | null {
    this.assertOpen()
    const base = this.baseAtOpen ?? this.readBase(this.algorithm)
    this.baseAtOpen = null
    return base
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.baseAtOpen = null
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

  /** How many bytes the lines of the entries from `first` up to, not including, `seq` take. */
  private endOf(seq: number): number {
    return seq === this.first ? 0 : this.ends[seq - this.first - 1]!
  }

  private headerLine(base: number): string {
    return `${JSON.stringify({ format: FORMAT, version: FORMAT_VERSION, doc: this.docName, algorithm: this.algorithm, base })}\n`
  }

  /** The byte of the log file at which the line of entry `seq` begins, or the file ends for `seq` equal to `size`. */
  private offsetOf(seq: number): number {
    return this.start + this.endOf(seq)
  }

  /**
   * Add the entries below `upTo` that the archive does not hold yet to its
   * end, and sync. Their lines are copied from the log file as they are.
   */
  private archive(upTo: number): void {
    const path = this.paths.archive
    const { end, hasHeader, lastLine } = this.archiveEnd()
    // The archive may be ahead of the log, after a cut that stopped halfway. It must never be behind it.
    if (end < this.first) throw new Error(`archive ${path} ends at sequence number ${end}, but the log begins at ${this.first}: entries are missing`)
    // An archive that is ahead got its last line from this log. If the log does not hold that very line, the
    // archive is of some other log of the same name, and entries must not leave this log on the strength of it.
    if (end > this.first && (end > this.size || !this.lineOf(end - 1).equals(lastLine))) {
      throw new Error(`archive ${path} ends in an entry that the log does not hold: it is not the archive of this log`)
    }
    if (end >= upTo) return
    const fd = openSync(path, 'a')
    try {
      if (!hasHeader) writeAll(fd, Buffer.from(`${JSON.stringify({ format: ARCHIVE_FORMAT, version: ARCHIVE_FORMAT_VERSION, doc: this.docName, algorithm: this.algorithm })}\n`))
      this.copyLines(fd, this.offsetOf(end), this.offsetOf(upTo))
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    if (!hasHeader) syncDir(dirname(path))
  }

  /** The line of entry `seq` as it is in the log file, with its newline. */
  private lineOf(seq: number): Buffer {
    const from = this.offsetOf(seq)
    const line = Buffer.alloc(this.offsetOf(seq + 1) - from)
    const fd = openSync(this.paths.log, 'r')
    try {
      readSync(fd, line, 0, line.length, from)
    } finally {
      closeSync(fd)
    }
    return line
  }

  /**
   * Copy the bytes `from` up to, not including, `to` of the log file to the
   * end of the open file `out`. Both must be where a line begins or the file
   * ends. That is checked on the file itself before a byte is copied, so a
   * log that changed on disk under this store can never be cut in the middle
   * of a line.
   */
  private copyLines(out: number, from: number, to: number): void {
    if (to <= from) return
    const path = this.paths.log
    const fd = openSync(path, 'r')
    try {
      const edge = Buffer.alloc(1)
      for (const at of [from - 1, to - 1]) {
        if (at < 0 || readSync(fd, edge, 0, 1, at) !== 1 || edge[0] !== NEWLINE) throw new Error(`log ${path} has no line that ends at byte ${at}: it is not the file this store wrote`)
      }
      const piece = Buffer.allocUnsafe(Math.min(COPY_PIECE, to - from))
      for (let at = from; at < to; ) {
        const got = readSync(fd, piece, 0, Math.min(piece.length, to - at), at)
        if (got === 0) throw new Error(`log ${path} ends at byte ${at}, before byte ${to}: it is not the file this store wrote`)
        writeAll(out, piece.subarray(0, got))
        at += got
      }
    } finally {
      closeSync(fd)
    }
  }

  /**
   * One past the last sequence number in the archive, and whether the file
   * has its header. Reads only the two ends of the file, so it costs the same
   * however long the archive is. A last line that a crash cut short is cut
   * from the file: nothing was taken out of the log on the strength of it.
   * `lastLine` is the last entry as it is in the file, with its newline.
   */
  private archiveEnd(): { end: number; hasHeader: boolean; lastLine: Buffer } {
    const path = this.paths.archive
    let fd: number
    try {
      fd = openSync(path, 'r+')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { end: 0, hasHeader: false, lastLine: NO_LINE }
      throw e
    }
    const fail = (why: string): never => {
      throw new Error(`corrupt archive ${path}: ${why}`)
    }
    try {
      const size = fstatSync(fd).size
      const read = (from: number, to: number): Buffer => {
        const bytes = Buffer.alloc(to - from)
        readSync(fd, bytes, 0, bytes.length, from)
        return bytes
      }
      for (let window = TAIL_WINDOW; ; window *= 2) {
        const start = Math.max(0, size - window)
        const tail = read(start, size)
        const lastBreak = tail.lastIndexOf(NEWLINE)
        const lineStart = lastBreak <= 0 ? -1 : tail.lastIndexOf(NEWLINE, lastBreak - 1)
        // The last whole line begins before this window: look again with more of the file.
        if (start > 0 && (lastBreak === -1 || lineStart === -1)) continue
        if (lastBreak === -1) {
          // Not one whole line: the header was never finished, so nothing was archived.
          if (size > 0) {
            ftruncateSync(fd, 0)
            fsyncSync(fd)
          }
          return { end: 0, hasHeader: false, lastLine: NO_LINE }
        }
        if (start + lastBreak + 1 < size) {
          ftruncateSync(fd, start + lastBreak + 1)
          fsyncSync(fd)
        }
        const head = read(0, Math.min(size, TAIL_WINDOW))
        const header = parseObject(head.subarray(0, Math.max(0, head.indexOf(NEWLINE))).toString('utf8'))
        if (header === null || header.format !== ARCHIVE_FORMAT || header.version !== ARCHIVE_FORMAT_VERSION) return fail(`expected format ${ARCHIVE_FORMAT} version ${ARCHIVE_FORMAT_VERSION}`)
        if (header.doc !== this.docName) return fail(`this is the archive of ${JSON.stringify(header.doc)}, not of ${JSON.stringify(this.docName)}`)
        // Only the header is there.
        if (start === 0 && lineStart === -1) return { end: 0, hasHeader: true, lastLine: NO_LINE }
        const last = parseObject(tail.subarray(lineStart + 1, lastBreak).toString('utf8'))
        if (last === null || typeof last.seq !== 'number' || !Number.isInteger(last.seq) || last.seq < 0) return fail('the last line is not a logged op')
        return { end: last.seq + 1, hasHeader: true, lastLine: tail.subarray(lineStart + 1, lastBreak + 1) }
      }
    } finally {
      closeSync(fd)
    }
  }

  /** Write the log file again so that it begins at `first`: a new header, then the lines of the entries in memory, copied from the old file. */
  private rewrite(): void {
    const path = this.paths.log
    const header = Buffer.from(this.headerLine(this.first))
    const temp = `${path}.tmp`
    const out = openSync(temp, 'w')
    try {
      writeAll(out, header)
      this.copyLines(out, this.offsetOf(this.first), this.offsetOf(this.size))
      fsyncSync(out)
    } finally {
      closeSync(out)
    }
    // Appends go to the new file from here on, so the old one is let go of first.
    if (this.fd !== null) closeSync(this.fd)
    this.fd = null
    renameSync(temp, path)
    this.start = header.length
    this.hasHeader = true
    syncDir(dirname(path))
  }

  /** The base in its file, for a log made under `algorithm`, or null when there is no such file. Throws on a file it cannot trust: a base is data. */
  private readBase(algorithm: string): SavedSnapshot | null {
    const path = this.paths.base
    let text: string
    try {
      text = readFileSync(path, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
      if (this.first > 0) throw new Error(`the log of ${this.docName} begins at sequence number ${this.first}, but its base ${path} is missing`)
      return null
    }
    const fail = (why: string): never => {
      throw new Error(`corrupt base ${path}: ${why}`)
    }
    const file = parseObject(text)
    if (file === null) return fail('not a JSON object')
    if (file.format !== BASE_FORMAT || file.version !== BASE_FORMAT_VERSION) return fail(`expected format ${BASE_FORMAT} version ${BASE_FORMAT_VERSION}`)
    if (file.doc !== this.docName) return fail(`this is the base of ${JSON.stringify(file.doc)}, not of ${JSON.stringify(this.docName)}`)
    if (typeof file.seq !== 'number' || !Number.isInteger(file.seq) || file.seq < 1) return fail('it does not say how many ops it covers')
    try {
      assertSnapshotShape(file.snapshot)
    } catch {
      return fail('malformed snapshot')
    }
    if (file.snapshot.algorithm !== algorithm) return fail(`a ${file.snapshot.algorithm} base does not fit a ${algorithm} log`)
    return { seq: file.seq, snapshot: file.snapshot }
  }

  /** Read the files into memory. Returns the algorithm in the log's header, or null for a new log. */
  private load(): string | null {
    const algorithm = this.loadLog()
    // A base needs the algorithm of the log it belongs to. Without a log there is none to check it against.
    const base = algorithm === null ? this.readBaseOfNoLog() : this.readBase(algorithm)
    if (base === null) return algorithm
    const fileBase = this.first
    const fail = (why: string): never => {
      throw new Error(`corrupt log ${this.paths.log}: ${why}`)
    }
    if (base.seq < fileBase) return fail(`it begins at sequence number ${fileBase}, but its base covers only ${base.seq}`)
    if (base.seq > this.size) return fail(`it ends at sequence number ${this.size}, but its base covers ${base.seq}`)
    if (base.seq > fileBase) {
      // A cut put the base in place and did not get to write the log again.
      // The entries below the base are in the archive: leave them out here.
      const cut = base.seq - fileBase
      const gone = this.ends[cut - 1]!
      this.entries = this.entries.slice(cut)
      this.ends = this.ends.slice(cut).map((end) => end - gone)
      this.first = base.seq
      this.start += gone
    }
    this.baseAtOpen = base
    return algorithm
  }

  /** With no log there must be no base either: a base without its log has lost every op after it. */
  private readBaseOfNoLog(): null {
    try {
      readFileSync(this.paths.base)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw e
    }
    throw new Error(`base ${this.paths.base} has no log ${this.paths.log} beside it`)
  }

  /** Read the log file into memory. Returns the algorithm in its header, or null for a new log. */
  private loadLog(): string | null {
    const path = this.paths.log
    let bytes: Buffer
    try {
      bytes = readFileSync(path)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw e
    }
    const end = bytes.lastIndexOf(NEWLINE) + 1
    // No complete line: the first write never finished, so nothing was logged.
    if (end === 0) {
      if (bytes.length > 0) truncate(path, 0)
      return null
    }

    const fail = (line: number, why: string): never => {
      throw new Error(`corrupt log ${path}: line ${line}: ${why}`)
    }
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, end))
    } catch {
      throw new Error(`corrupt log ${path}: not UTF-8`)
    }
    const lines = text.slice(0, -1).split('\n')

    const header = parseObject(lines[0] ?? '')
    if (header === null) return fail(1, 'the header is not a JSON object')
    if (header.format !== FORMAT || (header.version !== 1 && header.version !== FORMAT_VERSION)) return fail(1, `expected format ${FORMAT} version 1 or ${FORMAT_VERSION}`)
    // Also catches two names that differ only by case on a file system that folds case.
    if (header.doc !== this.docName) return fail(1, `this is the log of ${JSON.stringify(header.doc)}, not of ${JSON.stringify(this.docName)}`)
    if (typeof header.algorithm !== 'string' || header.algorithm === '') return fail(1, 'the header names no algorithm')
    // A version 1 log was never cut. Nor was a log whose header names no base.
    const base = header.version === 1 || header.base === undefined ? 0 : header.base
    if (typeof base !== 'number' || !Number.isInteger(base) || base < 0) return fail(1, 'the header names a base that is not a sequence number')

    const entries: LogEntry[] = []
    const ends: number[] = []
    for (let i = 1; i < lines.length; i++) {
      const seq = base + i - 1
      const entry = parseObject(lines[i] ?? '')
      if (entry === null) return fail(i + 1, 'not a JSON object')
      if (entry.seq !== seq) return fail(i + 1, `expected sequence number ${seq}`)
      try {
        assertOpShape(entry.op)
      } catch {
        return fail(i + 1, 'malformed op')
      }
      entries.push({ seq, op: entry.op })
      // The line and the newline after it. Every line read here ends in one.
      ends.push((ends.at(-1) ?? 0) + Buffer.byteLength(lines[i]!) + 1)
    }
    // Cut the torn tail only now: a file that failed a check above is left as found.
    if (end < bytes.length) truncate(path, end)
    this.entries = entries
    this.ends = ends
    this.first = base
    this.start = Buffer.byteLength(lines[0]!) + 1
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
  renameInto(path, data)
  syncDir(dirname(path))
}

/** Write all of `bytes` to the open file `fd`. One call to `writeSync` may write only a part. */
const writeAll = (fd: number, bytes: Buffer): void => {
  for (let at = 0; at < bytes.length; ) at += writeSync(fd, bytes, at, bytes.length - at)
}

/** `replaceFile` without the last step: the new file is in place, but its directory entry is not synced yet. */
const renameInto = (path: string, data: string): void => {
  const temp = `${path}.tmp`
  const fd = openSync(temp, 'w')
  try {
    writeAll(fd, Buffer.from(data))
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(temp, path)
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
