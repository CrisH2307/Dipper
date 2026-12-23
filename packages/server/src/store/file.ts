import { appendFileSync, closeSync, fstatSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { assertSnapshotShape, isValidDocName } from '@dipper/core'
import type { Op, OpRun } from '@dipper/core'
import { HeldOps } from './held.ts'
import { LineIndex, bytesFrom, linesOf, opsOfLine, packedLines } from './lines.ts'
import type { WrittenLine } from './lines.ts'
import type { DocRecord, LogEntry, OpLogStore, OpLogStores, SavedSnapshot } from './types.ts'
import { assertCut, assertFits, assertRecord } from './types.ts'

const FORMAT = 'dipper-oplog'
/**
 * Version 2 added `base` to the header. A version 1 log has none and begins
 * at 0. Version 3 says that a line may hold a run of several ops, which code
 * before runs cannot read: it refuses the file by this number.
 */
const FORMAT_VERSION = 3
/** The versions this code reads. It writes only the newest. */
const READABLE_VERSIONS: readonly unknown[] = [1, 2, FORMAT_VERSION]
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

/**
 * One JSON Lines file per document: `<dataDir>/<docName>.jsonl`.
 *
 *   line 1      {"format":"dipper-oplog","version":3,"doc":"notes","algorithm":"fuguemax","base":0}
 *   line 2...   {"seq":0,"run":{...}}
 *
 * `base` is the sequence number of the first entry. It is 0 until the log is
 * cut, see below. A line holds one run, a stretch of ops written as one
 * object (`lines.ts`), and `seq` is the sequence number of its first op. A
 * batch is written as the runs it packs into, and a run never joins ops of
 * two batches. A log from before runs has one op per line, as
 * `{"seq":0,"op":{...}}`, under a header of version 1 or 2. Such lines are
 * read for good. Before the first run is added to such a log, the log is
 * written again under a version 3 header, with its lines copied as they are.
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
 * Whole lines move from file to file as bytes. A cut may fall inside a line,
 * between two ops of one run. That line is then written as two: its ops below
 * the base as the last line of the archive, the rest as the first line of the
 * log. The relay cuts at a snapshot, and a snapshot is taken after a whole
 * batch, so its cuts fall between lines.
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
  /** The ops from `first` on, kept as runs. The first of them has the sequence number `first`. */
  private held = new HeldOps()
  /**
   * The lines of the file that hold the entries in memory. The first of them
   * begins below `first` when a cut fell inside it and did not get to write
   * the log again.
   */
  private lines = new LineIndex()
  /**
   * The byte of the log file at which the first line in `lines` begins. With
   * `lines` it says where every line is in the file, so a cut can copy lines
   * from file to file as bytes and need not write them out again.
   */
  private start = 0
  /** The version in the header of the file. A file of an older version is written again before a run is added to it. */
  private headerVersion = FORMAT_VERSION
  /**
   * The sequence number of the newest snapshot this store has saved or read
   * since it was opened, or null. A cut lets no line cross it, so the next
   * cut, which the relay makes there, finds whole lines to move.
   */
  private newest: number | null = null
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
    return this.held.size
  }

  /**
   * Where the log begins. The file may begin earlier, after a cut that did
   * not get to write the log again: the entries below `first` are then still
   * in the file, and never in memory.
   */
  private get first(): number {
    return this.held.first
  }

  get base(): number {
    return this.first
  }

  append(ops: readonly Op[]): number[] {
    this.assertOpen()
    if (ops.length === 0) return []
    const first = this.size
    let header = ''
    let lines: WrittenLine[]
    try {
      lines = linesOf(first, ops)
      // A file from before runs gets the header that says it may hold them, before it holds one.
      if (this.hasHeader && this.headerVersion !== FORMAT_VERSION) this.rewrite()
      if (!this.hasHeader) header = this.headerLine(this.first)
      this.fd ??= openSync(this.paths.log, 'a')
      appendFileSync(this.fd, header + lines.map((line) => line.text).join(''))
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
    for (const op of ops) this.held.push(op)
    for (const line of lines) this.lines.push(line.seq, Buffer.byteLength(line.text))
    return ops.map((_, i) => first + i)
  }

  bytesFrom(seq: number): number {
    this.assertOpen()
    if (!Number.isInteger(seq) || seq < this.first || seq > this.size) throw new RangeError(`invalid sequence number ${seq}: the log holds ${this.first} to ${this.size}`)
    return bytesFrom(this.lines, seq, this.size, (from, to) => this.opsIn(from, to))
  }

  readFrom(seq: number): readonly LogEntry[] {
    this.assertOpen()
    if (!Number.isInteger(seq) || seq < this.first) throw new RangeError(`invalid sequence number ${seq}: the log begins at ${this.first}`)
    return this.held.entries(seq)
  }

  runsFrom(seq: number): readonly OpRun[] {
    this.assertOpen()
    if (!Number.isInteger(seq) || seq < this.first) throw new RangeError(`invalid sequence number ${seq}: the log begins at ${this.first}`)
    return this.held.runs(seq)
  }

  saveSnapshot(saved: SavedSnapshot): void {
    this.assertOpen()
    assertFits(saved, this.algorithm, this.size, this.first)
    const data = JSON.stringify({ format: SNAPSHOT_FORMAT, version: SNAPSHOT_FORMAT_VERSION, doc: this.docName, seq: saved.seq, snapshot: saved.snapshot })
    replaceFile(this.paths.snapshot, data)
    this.newest = saved.seq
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
      this.newest = saved.seq
      return saved
    } catch {
      return null
    }
  }

  cutBelow(base: SavedSnapshot): void {
    this.assertOpen()
    assertCut(base, this.algorithm, this.size, this.first)
    this.baseAtOpen = null
    // Before anything is written: the file must be the one this store knows line by line.
    this.assertFile()
    // 1. The archive first: from here on it holds every entry below the new base.
    this.archive(base.seq)
    // 2. The new base in place of the old one. A failure before the rename leaves the old base, and nothing has changed.
    renameInto(this.paths.base, JSON.stringify({ format: BASE_FORMAT, version: BASE_FORMAT_VERSION, doc: this.docName, seq: base.seq, snapshot: base.snapshot }))
    // The base file is the new one now, so the log begins there, whatever happens below.
    this.beginAt(base.seq)
    // The rename of the base must be on disk before the log loses its first
    // entries. If this fails the log file is left as it is.
    syncDir(dirname(this.paths.base))
    // 3. The log again, from the base on, with its ops joined into as few lines as the run rule allows.
    // A failure leaves the old file, which still takes appends.
    this.rewrite(true)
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

  /** The ops with the sequence numbers `from` up to, not including, `to`. `from` must not be below `first`. */
  private opsIn(from: number, to: number): Op[] {
    return this.held.ops(from, to)
  }

  /**
   * Let the log begin at `seq` in memory: forget the entries below it, and
   * the lines that hold none of the others. The file is not touched.
   */
  private beginAt(seq: number): void {
    const size = this.size
    this.held.beginAt(seq)
    this.start += this.lines.dropBelow(seq, size)
  }

  private headerLine(base: number): string {
    return `${JSON.stringify({ format: FORMAT, version: FORMAT_VERSION, doc: this.docName, algorithm: this.algorithm, base })}\n`
  }

  /**
   * Throws unless the log file is as long as the lines this store knows of,
   * with a line break before the first and at the end of the last. A cut
   * checks this before it writes anything, so a log that changed on disk
   * under this store is never cut.
   */
  private assertFile(): void {
    const path = this.paths.log
    const end = this.start + this.lines.bytes
    const fd = openSync(path, 'r')
    try {
      const edge = Buffer.alloc(1)
      for (const at of [this.start - 1, end - 1]) {
        if (at < 0 || readSync(fd, edge, 0, 1, at) !== 1 || edge[0] !== NEWLINE) throw new Error(`log ${path} has no line that ends at byte ${at}: it is not the file this store wrote`)
      }
      const size = fstatSync(fd).size
      if (size !== end) throw new Error(`log ${path} is ${size} bytes long, and this store wrote ${end}: it is not the file this store wrote`)
    } finally {
      closeSync(fd)
    }
  }

  /**
   * Write the lines that hold the ops `from` up to, not including, `to` to
   * the end of the open file `out`, and return where each line written
   * begins and how long it is. Lines that lie whole inside the range are
   * copied from the log file as bytes. A line that the range takes only a
   * part of is written anew, as the run of that part.
   */
  private writeRange(out: number, from: number, to: number): Array<readonly [seq: number, bytes: number]> {
    const written: Array<readonly [number, number]> = []
    const size = this.size
    let at = from
    while (at < to) {
      const i = this.lines.at(at)
      if (this.lines.seqOf(i) === at && this.lines.nextOf(i, size) <= to) {
        // Every whole line from here on that the range holds, in one copy.
        let last = i
        while (last + 1 < this.lines.count && this.lines.nextOf(last + 1, size) <= to) last++
        this.copyLines(out, this.start + this.lines.startOf(i), this.start + this.lines.startOf(last + 1))
        for (let line = i; line <= last; line++) written.push([this.lines.seqOf(line), this.lines.startOf(line + 1) - this.lines.startOf(line)])
        at = this.lines.nextOf(last, size)
      } else {
        const end = Math.min(this.lines.nextOf(i, size), to)
        for (const line of linesOf(at, this.opsIn(at, end))) {
          const bytes = Buffer.from(line.text)
          writeAll(out, bytes)
          written.push([line.seq, bytes.length])
        }
        at = end
      }
    }
    return written
  }

  /**
   * Write every op in memory to the end of the open file `out` as packed
   * lines, and return where each line begins and how long it is. Nothing is
   * copied from the old file: its lines are as the batches came, and these
   * are joined across them.
   */
  private writePacked(out: number): Array<readonly [seq: number, bytes: number]> {
    const written: Array<readonly [number, number]> = []
    for (const line of packedLines((seq) => this.held.runs(seq), this.first, this.size, this.newest)) {
      const bytes = Buffer.from(line.text)
      writeAll(out, bytes)
      written.push([line.seq, bytes.length])
    }
    return written
  }

  /**
   * Add the entries below `upTo` that the archive does not hold yet to its
   * end, and sync. Their lines are copied from the log file as they are.
   */
  private archive(upTo: number): void {
    const path = this.paths.archive
    const { end, hasHeader, last } = this.archiveEnd()
    // The archive may be ahead of the log, after a cut that stopped halfway. It must never be behind it.
    if (end < this.first) throw new Error(`archive ${path} ends at sequence number ${end}, but the log begins at ${this.first}: entries are missing`)
    // An archive that is ahead got its last line from this log. If the log does not hold the ops of that line, the
    // archive is of some other log of the same name, and entries must not leave this log on the strength of it.
    if (end > this.first && (end > this.size || last === null || !this.holds(last))) {
      throw new Error(`archive ${path} ends in an entry that the log does not hold: it is not the archive of this log`)
    }
    if (end >= upTo) return
    const fd = openSync(path, 'a')
    try {
      if (!hasHeader) writeAll(fd, Buffer.from(`${JSON.stringify({ format: ARCHIVE_FORMAT, version: ARCHIVE_FORMAT_VERSION, doc: this.docName, algorithm: this.algorithm })}\n`))
      this.writeRange(fd, end, upTo)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    if (!hasHeader) syncDir(dirname(path))
  }

  /** Does the log hold the ops of `line` under the same sequence numbers? Ops below `first` are not in memory and are not compared. */
  private holds(line: { readonly seq: number; readonly ops: readonly Op[] }): boolean {
    return line.ops.every((op, i) => {
      const seq = line.seq + i
      return seq < this.first || isDeepStrictEqual(op, this.held.opAt(seq))
    })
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
   * `last` is the last line, read: its sequence number and its ops.
   */
  private archiveEnd(): { end: number; hasHeader: boolean; last: { seq: number; ops: Op[] } | null } {
    const path = this.paths.archive
    let fd: number
    try {
      fd = openSync(path, 'r+')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { end: 0, hasHeader: false, last: null }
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
          return { end: 0, hasHeader: false, last: null }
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
        if (start === 0 && lineStart === -1) return { end: 0, hasHeader: true, last: null }
        const line = parseObject(tail.subarray(lineStart + 1, lastBreak).toString('utf8'))
        if (line === null || typeof line.seq !== 'number' || !Number.isInteger(line.seq) || line.seq < 0) return fail('the last line is not a logged op')
        let ops: Op[]
        try {
          ops = opsOfLine(line)
        } catch {
          return fail('the last line is not a logged op')
        }
        return { end: line.seq + ops.length, hasHeader: true, last: { seq: line.seq, ops } }
      }
    } finally {
      closeSync(fd)
    }
  }

  /**
   * Write the log file again so that it begins at `first`: a header of the
   * newest version, then the lines of the entries in memory, copied from the
   * old file. A failure before the rename leaves the old file as it was.
   */
  private rewrite(pack = false): void {
    const path = this.paths.log
    const header = Buffer.from(this.headerLine(this.first))
    const temp = `${path}.tmp`
    const out = openSync(temp, 'w')
    let written: Array<readonly [number, number]>
    try {
      writeAll(out, header)
      written = pack ? this.writePacked(out) : this.writeRange(out, this.first, this.size)
      fsyncSync(out)
    } finally {
      closeSync(out)
    }
    // Appends go to the new file from here on, so the old one is let go of first.
    if (this.fd !== null) closeSync(this.fd)
    this.fd = null
    renameSync(temp, path)
    const lines = new LineIndex()
    for (const [seq, bytes] of written) lines.push(seq, bytes)
    this.lines = lines
    this.start = header.length
    this.hasHeader = true
    this.headerVersion = FORMAT_VERSION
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
      this.beginAt(base.seq)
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
    if (header.format !== FORMAT || !READABLE_VERSIONS.includes(header.version)) return fail(1, `expected format ${FORMAT} version ${READABLE_VERSIONS.join(', ').replace(/, (\d+)$/, ' or $1')}`)
    // Also catches two names that differ only by case on a file system that folds case.
    if (header.doc !== this.docName) return fail(1, `this is the log of ${JSON.stringify(header.doc)}, not of ${JSON.stringify(this.docName)}`)
    if (typeof header.algorithm !== 'string' || header.algorithm === '') return fail(1, 'the header names no algorithm')
    // A version 1 log was never cut. Nor was a log whose header names no base.
    const base = header.version === 1 || header.base === undefined ? 0 : header.base
    if (typeof base !== 'number' || !Number.isInteger(base) || base < 0) return fail(1, 'the header names a base that is not a sequence number')

    const held = new HeldOps(base)
    const index = new LineIndex()
    for (let i = 1; i < lines.length; i++) {
      const seq = held.size
      const line = parseObject(lines[i] ?? '')
      if (line === null) return fail(i + 1, 'not a JSON object')
      if (line.seq !== seq) return fail(i + 1, `expected sequence number ${seq}`)
      let ops: Op[]
      try {
        ops = opsOfLine(line)
      } catch (e) {
        return fail(i + 1, e instanceof TypeError ? e.message : 'malformed line')
      }
      for (const op of ops) held.push(op)
      // The line and the newline after it. Every line read here ends in one.
      index.push(seq, Buffer.byteLength(lines[i]!) + 1)
    }
    // Cut the torn tail only now: a file that failed a check above is left as found.
    if (end < bytes.length) truncate(path, end)
    this.held = held
    this.lines = index
    this.start = Buffer.byteLength(lines[0]!) + 1
    this.hasHeader = true
    this.headerVersion = header.version as number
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
