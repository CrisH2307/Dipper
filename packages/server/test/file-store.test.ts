import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Doc } from '@dipper/core'
import type { Op } from '@dipper/core'
import { FileStores, restoreDoc } from '../src/store/file.ts'
import type { OpLogStore, SavedSnapshot } from '../src/store/types.ts'
import { readArchive } from './helpers.ts'
import { storeContract } from './store-contract.ts'

const freshDir = (): string => mkdtempSync(join(tmpdir(), 'dipper-store-'))

storeContract('file', (run) => {
  const dir = freshDir()
  try {
    run(new FileStores(dir), (docName) => readArchive(dir, docName))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('file store', () => {
  let dir: string
  let path: string
  const header = { format: 'dipper-oplog', version: 2, doc: 'notes', algorithm: 'fuguemax', base: 0 }
  const ops: Op[] = new Doc('ann').insert(0, 'héy\u{1F600}')

  /** Write a log of `ops` straight to disk and return its bytes. */
  const seed = (): Buffer => {
    const log = new FileStores(dir).open('notes', 'fuguemax')
    log.append(ops)
    log.close()
    return readFileSync(path)
  }
  const reopen = () => new FileStores(dir).open('notes', 'fuguemax')

  beforeEach(() => {
    dir = freshDir()
    path = join(dir, 'notes.jsonl')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('writes a header line, then one line per op with its sequence number', () => {
    const lines = seed().toString('utf8').split('\n')
    expect(lines.pop()).toBe('')
    expect(lines.map((line) => JSON.parse(line))).toEqual([header, ...ops.map((op, seq) => ({ seq, op }))])
  })

  it('creates the data directory, and no file for a log with no ops', () => {
    const nested = join(dir, 'a', 'b')
    const log = new FileStores(nested).open('notes', 'fuguemax')
    log.close()
    expect(readdirSync(nested)).toEqual([])
  })

  it('reopens a log and appends after the last op', () => {
    seed()
    const more = new Doc('bob').insert(0, 'x')
    const log = reopen()
    expect(log.size).toBe(ops.length)
    expect(log.append(more)).toEqual([ops.length])
    log.close()
    const again = reopen()
    expect(again.readFrom(0).map((e) => e.op)).toEqual([...ops, ...more])
    again.close()
  })

  it('drops a torn last line and cuts it from the file', () => {
    const good = seed()
    const next = `${JSON.stringify({ seq: ops.length, op: new Doc('bob').insert(0, 'x')[0] })}\n`
    // Every way a crash can cut the next line, including inside a multi byte character.
    for (const cut of [1, 10, next.length - 2, next.length - 1]) {
      writeFileSync(path, Buffer.concat([good, Buffer.from(next).subarray(0, cut)]))
      const log = reopen()
      expect(log.readFrom(0).map((e) => e.op), `cut at ${cut}`).toEqual(ops)
      log.close()
      expect(readFileSync(path).equals(good), `cut at ${cut}`).toBe(true)
    }
    writeFileSync(path, Buffer.concat([good, Buffer.from('{"seq":4,"op":{"content":"\u{1F600}').subarray(0, -2)]))
    reopen().close()
    expect(readFileSync(path).equals(good)).toBe(true)
  })

  it('appends cleanly after dropping a torn line', () => {
    const good = seed()
    appendFileSync(path, '{"seq":4,"op":{"kind":"in')
    const more = new Doc('bob').insert(0, 'x')
    const log = reopen()
    expect(log.append(more)).toEqual([ops.length])
    log.close()
    expect(readFileSync(path).subarray(0, good.length).equals(good)).toBe(true)
    const again = reopen()
    expect(again.readFrom(0).map((e) => e.op)).toEqual([...ops, ...more])
    again.close()
  })

  it('keeps the whole lines of a batch that was cut short', () => {
    const good = seed()
    const batch = new Doc('bob').insert(0, 'xyz')
    const text = batch.map((op, i) => `${JSON.stringify({ seq: ops.length + i, op })}\n`)
    writeFileSync(path, Buffer.concat([good, Buffer.from(text[0]! + text[1]! + text[2]!.slice(0, 20))]))
    const log = reopen()
    expect(log.readFrom(ops.length).map((e) => e.op)).toEqual(batch.slice(0, 2))
    log.close()
  })

  it('treats a file whose header was never finished as a new log', () => {
    for (const partial of ['', '{"format":"dipper-op']) {
      writeFileSync(path, partial)
      const log = new FileStores(dir).open('notes', 'rga')
      expect(log.algorithm).toBe('rga')
      expect(log.size).toBe(0)
      log.append(ops)
      log.close()
      const again = reopen()
      expect(again.algorithm).toBe('rga')
      expect(again.readFrom(0).map((e) => e.op)).toEqual(ops)
      again.close()
      rmSync(path)
    }
  })

  it('fails loudly on a corrupt line in the middle and leaves the file as found', () => {
    const lines = seed().toString('utf8').split('\n')
    lines[2] = lines[2]!.slice(0, 15)
    const damaged = `${lines.join('\n')}{"seq":4,"op`
    writeFileSync(path, damaged)
    expect(() => reopen()).toThrow(/corrupt log .*notes\.jsonl: line 3: not a JSON object/)
    expect(readFileSync(path, 'utf8')).toBe(damaged)
  })

  it('fails loudly on a last line that is complete but not valid', () => {
    seed()
    appendFileSync(path, '{"seq":4,"op":\n')
    expect(() => reopen()).toThrow(/line 6: not a JSON object/)
  })

  it('fails loudly on a missing line, a repeated line and a malformed op', () => {
    const lines = seed().toString('utf8').split('\n')
    writeFileSync(path, [lines[0], lines[1], lines[3], lines[4], ''].join('\n'))
    expect(() => reopen()).toThrow(/line 3: expected sequence number 1/)
    writeFileSync(path, [lines[0], lines[1], lines[1], ''].join('\n'))
    expect(() => reopen()).toThrow(/line 3: expected sequence number 1/)
    writeFileSync(path, [lines[0], JSON.stringify({ seq: 0, op: { kind: 'ins' } }), ''].join('\n'))
    expect(() => reopen()).toThrow(/line 2: malformed op/)
    writeFileSync(path, Buffer.concat([Buffer.from(`${lines[0]}\n`), Buffer.from([0xff, 0xfe, 0x0a])]))
    expect(() => reopen()).toThrow(/not UTF-8/)
  })

  it('fails loudly on a header that does not match', () => {
    const body = seed().toString('utf8').split('\n').slice(1).join('\n')
    const withHeader = (h: unknown): void => writeFileSync(path, `${typeof h === 'string' ? h : JSON.stringify(h)}\n${body}`)
    withHeader({ ...header, doc: 'Notes' })
    expect(() => reopen()).toThrow(/line 1: this is the log of "Notes", not of "notes"/)
    withHeader({ ...header, version: 3 })
    expect(() => reopen()).toThrow(/line 1: expected format dipper-oplog version 1 or 2/)
    for (const base of [-1, 1.5, '0', null]) {
      withHeader({ ...header, base })
      expect(() => reopen(), `base ${JSON.stringify(base)}`).toThrow(/line 1: the header names a base that is not a sequence number/)
    }
    withHeader({ ...header, format: 'other' })
    expect(() => reopen()).toThrow(/line 1: expected format/)
    withHeader({ ...header, algorithm: '' })
    expect(() => reopen()).toThrow(/line 1: the header names no algorithm/)
    withHeader('not json')
    expect(() => reopen()).toThrow(/line 1: the header is not a JSON object/)
    withHeader(JSON.stringify({ seq: 0, op: ops[0] }))
    expect(() => reopen()).toThrow(/line 1: expected format/)
  })

  it('can open the log again after a failed open', () => {
    const good = seed()
    writeFileSync(path, 'not json\n')
    const stores = new FileStores(dir)
    expect(() => stores.open('notes', 'fuguemax')).toThrow(/corrupt log/)
    writeFileSync(path, good)
    const log = stores.open('notes', 'fuguemax')
    expect(log.size).toBe(ops.length)
    log.close()
  })

  it('refuses names that could leave the data directory', () => {
    const inner = join(dir, 'data')
    const stores = new FileStores(inner)
    for (const name of ['../escape', 'a/b', '..', '', 'a.b', 'a\\b', 'x'.repeat(65)]) {
      expect(() => stores.open(name, 'fuguemax'), name).toThrow(/invalid document name/)
    }
    expect(readdirSync(dir)).toEqual(['data'])
    expect(existsSync(join(dir, 'escape.jsonl'))).toBe(false)
  })

  it('writes a snapshot to its own file and leaves no temporary file behind', () => {
    const doc = new Doc('ann')
    const log = new FileStores(dir).open('notes', 'fuguemax')
    log.append(doc.insert(0, 'abc'))
    log.saveSnapshot({ seq: 3, snapshot: doc.snapshot() })
    log.append(doc.insert(3, 'd'))
    log.saveSnapshot({ seq: 4, snapshot: doc.snapshot() })
    log.close()
    expect(readdirSync(dir).sort()).toEqual(['notes.jsonl', 'notes.snapshot.json'])
    expect(JSON.parse(readFileSync(join(dir, 'notes.snapshot.json'), 'utf8'))).toEqual({
      format: 'dipper-snapshot',
      version: 1,
      doc: 'notes',
      seq: 4,
      snapshot: doc.snapshot(),
    })
  })

  it('treats a snapshot file that cannot be used as absent, and the log still opens', () => {
    const doc = new Doc('ann')
    const first = new FileStores(dir).open('notes', 'fuguemax')
    first.append(doc.insert(0, 'abc'))
    first.saveSnapshot({ seq: 3, snapshot: doc.snapshot() })
    first.close()
    const snapshotPath = join(dir, 'notes.snapshot.json')
    const good = readFileSync(snapshotPath, 'utf8')
    const file = JSON.parse(good) as Record<string, unknown>
    const unusable = [
      good.slice(0, good.length / 2),
      'not json',
      JSON.stringify({ ...file, format: 'something-else' }),
      JSON.stringify({ ...file, version: 2 }),
      JSON.stringify({ ...file, doc: 'other' }),
      // Covers more ops than the log holds: the log was replaced or cut.
      JSON.stringify({ ...file, seq: 4 }),
      JSON.stringify({ ...file, seq: 0 }),
      JSON.stringify({ ...file, snapshot: { ...(file.snapshot as object), algorithm: 'rga' } }),
      JSON.stringify({ ...file, snapshot: { ...(file.snapshot as object), runs: 'none' } }),
    ]
    for (const text of unusable) {
      writeFileSync(snapshotPath, text)
      const log = new FileStores(dir).open('notes', 'fuguemax')
      expect(log.loadSnapshot(), text.slice(0, 60)).toBeNull()
      expect(log.size).toBe(3)
      log.close()
    }
    writeFileSync(snapshotPath, good)
    const log = new FileStores(dir).open('notes', 'fuguemax')
    expect(log.loadSnapshot()).toEqual({ seq: 3, snapshot: doc.snapshot() })
    log.close()
  })

  describe('the record of a document', () => {
    const record = { id: 'notes', title: 'Kế hoạch', createdAt: 1000, updatedAt: 2000, deletedAt: null }
    const recordPath = (): string => join(dir, 'notes.meta.json')

    it('writes the record to its own file and leaves no temporary file behind', () => {
      const log = new FileStores(dir).open('notes', 'fuguemax')
      log.saveRecord(record)
      log.saveRecord({ ...record, title: 'Second', updatedAt: 3000 })
      log.close()
      // No log file: a title alone does not start a log.
      expect(readdirSync(dir)).toEqual(['notes.meta.json'])
      expect(JSON.parse(readFileSync(recordPath(), 'utf8'))).toEqual({
        format: 'dipper-meta',
        version: 1,
        id: 'notes',
        title: 'Second',
        createdAt: 1000,
        updatedAt: 3000,
        deletedAt: null,
      })
    })

    it('keeps the old record when a crash left a torn temporary file', () => {
      const first = new FileStores(dir).open('notes', 'fuguemax')
      first.saveRecord(record)
      first.close()
      // A crash after the temporary file was started and before the rename.
      const whole = JSON.stringify({ format: 'dipper-meta', version: 1, ...record, title: 'Never renamed to' })
      writeFileSync(`${recordPath()}.tmp`, whole.slice(0, whole.length / 2))
      const log = reopen()
      expect(log.loadRecord()).toEqual(record)
      // The next save writes over the leftover and removes it.
      log.saveRecord({ ...record, title: 'Third', updatedAt: 4000 })
      expect(log.loadRecord()).toEqual({ ...record, title: 'Third', updatedAt: 4000 })
      log.close()
      expect(readdirSync(dir)).toEqual(['notes.meta.json'])
    })

    it('keeps the old record when a save fails before the rename', () => {
      const log = new FileStores(dir).open('notes', 'fuguemax')
      log.saveRecord(record)
      // A directory where the temporary file has to go makes the write fail.
      mkdirSync(`${recordPath()}.tmp`)
      expect(() => log.saveRecord({ ...record, title: 'Lost' })).toThrow()
      expect(log.loadRecord()).toEqual(record)
      log.close()
    })

    it('fails loudly on a record file it cannot trust, and leaves the file as found', () => {
      const first = new FileStores(dir).open('notes', 'fuguemax')
      first.saveRecord(record)
      first.close()
      const good = readFileSync(recordPath(), 'utf8')
      const file = JSON.parse(good) as Record<string, unknown>
      const corrupt = [
        good.slice(0, good.length / 2),
        'not json',
        '[]',
        JSON.stringify({ ...file, format: 'something-else' }),
        JSON.stringify({ ...file, version: 2 }),
        // Also what two names that differ only by case give on a file system that folds case.
        JSON.stringify({ ...file, id: 'Notes' }),
        JSON.stringify({ ...file, title: 'two\nlines' }),
        JSON.stringify({ ...file, createdAt: 'yesterday' }),
      ]
      for (const text of corrupt) {
        writeFileSync(recordPath(), text)
        const log = reopen()
        expect(() => log.loadRecord(), text.slice(0, 60)).toThrow(/corrupt record/)
        log.close()
        expect(readFileSync(recordPath(), 'utf8')).toBe(text)
      }
    })

    describe('restoring a deleted document', () => {
      const deleted = { ...record, updatedAt: 5000, deletedAt: 5000 }
      const save = (r: typeof record | typeof deleted): void => {
        const log = new FileStores(dir).open('notes', 'fuguemax')
        log.saveRecord(r)
        log.close()
      }

      it('clears deletedAt, keeps the title, and touches no other file', () => {
        seed()
        save(deleted)
        const logBytes = readFileSync(path)
        expect(restoreDoc(dir, 'notes', 9000)).toEqual({ restored: true, deletedAt: 5000, record: { ...record, updatedAt: 9000, deletedAt: null } })
        const log = new FileStores(dir).open('notes', 'fuguemax')
        expect(log.loadRecord()).toEqual({ ...record, updatedAt: 9000, deletedAt: null })
        expect(log.readFrom(0).map((e) => e.op)).toEqual(ops)
        log.close()
        expect(readFileSync(path).equals(logBytes)).toBe(true)
        expect(readdirSync(dir).sort()).toEqual(['notes.jsonl', 'notes.meta.json'])
      })

      it('changes nothing for a document that is not deleted, and says so', () => {
        save(record)
        const before = readFileSync(recordPath(), 'utf8')
        expect(restoreDoc(dir, 'notes', 9000)).toEqual({ restored: false, deletedAt: null, record })
        expect(readFileSync(recordPath(), 'utf8')).toBe(before)
      })

      it('refuses an ID with no record, an ID that is not a name, and a folder that is not there, and creates nothing', () => {
        expect(() => restoreDoc(dir, 'notes', 9000)).toThrow(/no record of notes/)
        expect(() => restoreDoc(dir, '../notes', 9000)).toThrow(/not a document name/)
        expect(readdirSync(dir)).toEqual([])
        const missing = join(dir, 'nowhere')
        expect(() => restoreDoc(missing, 'notes', 9000)).toThrow(/no record of notes/)
        expect(existsSync(missing)).toBe(false)
      })

      it('fails loudly on a record it cannot read, and leaves the file as found', () => {
        writeFileSync(recordPath(), '{"format":"dipper-meta"')
        expect(() => restoreDoc(dir, 'notes', 9000)).toThrow(/corrupt record/)
        expect(readFileSync(recordPath(), 'utf8')).toBe('{"format":"dipper-meta"')
      })
    })

    it('opens a document from before records existed with no record and no error', () => {
      seed()
      const log = reopen()
      expect(log.loadRecord()).toBeNull()
      expect(log.size).toBe(ops.length)
      log.close()
      expect(readdirSync(dir)).toEqual(['notes.jsonl'])
    })
  })

  describe('cutting the log', () => {
    const basePath = (): string => join(dir, 'notes.base.json')
    const archivePath = (): string => join(dir, 'notes.archive.jsonl')
    const typed = new Doc('ann')
    const many: Op[] = [...typed.insert(0, 'abcdefgh'), ...typed.delete(2, 2), ...typed.insert(0, 'h\u00e9')]
    const all = many.map((op, seq) => ({ seq, op }))
    /** A snapshot of exactly the first `seq` of `many`. */
    const baseAt = (seq: number): SavedSnapshot => {
      const upTo = new Doc('relay')
      upTo.applyAll(many.slice(0, seq))
      return { seq, snapshot: upTo.snapshot() }
    }
    /** A log of `many` on disk, opened. */
    const filled = (count = many.length): OpLogStore => {
      const log = reopen()
      log.append(many.slice(0, count))
      return log
    }
    const headerOf = (file: string): unknown => JSON.parse(readFileSync(file, 'utf8').split('\n')[0]!)
    const logLines = (): unknown[] => readFileSync(path, 'utf8').split('\n').slice(1, -1).map((line) => JSON.parse(line) as unknown)

    /** Every file of the folder, to put some of them back later: that is what a crash leaves. */
    const filesNow = (): Map<string, Buffer> => new Map(readdirSync(dir).map((name) => [name, readFileSync(join(dir, name))]))
    const putBack = (files: Map<string, Buffer>, ...names: string[]): void => {
      for (const name of names) {
        const bytes = files.get(name)
        if (bytes === undefined) rmSync(join(dir, name), { force: true })
        else writeFileSync(join(dir, name), bytes)
      }
    }

    it('writes the base and the archive to their own files, and the log again from the base on', () => {
      const log = filled()
      log.cutBelow(baseAt(5))
      expect(readdirSync(dir).sort()).toEqual(['notes.archive.jsonl', 'notes.base.json', 'notes.jsonl'])
      expect(JSON.parse(readFileSync(basePath(), 'utf8'))).toEqual({ format: 'dipper-base', version: 1, doc: 'notes', ...baseAt(5) })
      expect(headerOf(archivePath())).toEqual({ format: 'dipper-archive', version: 1, doc: 'notes', algorithm: 'fuguemax' })
      expect(readArchive(dir, 'notes')).toEqual(all.slice(0, 5))
      expect(headerOf(path)).toEqual({ ...header, base: 5 })
      expect(logLines()).toEqual(all.slice(5))
      // Appends land in the new file, after the entries that stayed.
      const more = new Doc('bob').insert(0, 'z')
      expect(log.append(more)).toEqual([12])
      expect(logLines()).toEqual([...all.slice(5), { seq: 12, op: more[0] }])
      log.close()
    })

    it('opens a version 1 log, which has no base, and cuts it into a version 2 log', () => {
      const body = seed().toString('utf8').split('\n').slice(1).join('\n')
      writeFileSync(path, `${JSON.stringify({ format: 'dipper-oplog', version: 1, doc: 'notes', algorithm: 'fuguemax' })}\n${body}`)
      const old = reopen()
      expect([old.base, old.size]).toEqual([0, ops.length])
      expect(old.loadBase()).toBeNull()
      expect(old.readFrom(0).map((e) => e.op)).toEqual(ops)
      const more = new Doc('bob').insert(0, 'z')
      expect(old.append(more)).toEqual([ops.length])
      const upTo = new Doc('relay')
      upTo.applyAll(ops.slice(0, 2))
      old.cutBelow({ seq: 2, snapshot: upTo.snapshot() })
      expect(headerOf(path)).toEqual({ ...header, base: 2 })
      old.close()
      const again = reopen()
      expect([again.base, again.size]).toEqual([2, ops.length + 1])
      expect(again.readFrom(2).map((e) => e.op)).toEqual([...ops.slice(2), ...more])
      again.close()
    })

    it('reads a version 2 header that names no base as base 0', () => {
      const body = seed().toString('utf8').split('\n').slice(1).join('\n')
      writeFileSync(path, `${JSON.stringify({ format: 'dipper-oplog', version: 2, doc: 'notes', algorithm: 'fuguemax' })}\n${body}`)
      const log = reopen()
      expect([log.base, log.size]).toEqual([0, ops.length])
      log.close()
    })

    for (const earlier of [0, 3]) {
      describe(earlier === 0 ? 'the first cut of a log' : 'a cut of a log that was cut before', () => {
        /** A log cut at `earlier`, if that is not 0, and the files as they were just before the cut at 7. */
        const beforeTheCut = (): Map<string, Buffer> => {
          const log = filled()
          if (earlier > 0) log.cutBelow(baseAt(earlier))
          log.close()
          const before = filesNow()
          const cutting = reopen()
          cutting.cutBelow(baseAt(7))
          cutting.close()
          return before
        }

        it('opens cleanly after a crash that came after the archive was added to', () => {
          // The archive is the new one. The base and the log are still the old ones.
          putBack(beforeTheCut(), 'notes.base.json', 'notes.jsonl')
          const log = reopen()
          expect([log.base, log.size]).toEqual([earlier, 12])
          expect(log.readFrom(earlier)).toEqual(all.slice(earlier))
          expect(log.loadBase()).toEqual(earlier === 0 ? null : baseAt(earlier))
          expect(readArchive(dir, 'notes')).toEqual(all.slice(0, 7))
          // The cut runs again, and no entry is in the archive twice.
          log.cutBelow(baseAt(7))
          expect(readArchive(dir, 'notes')).toEqual(all.slice(0, 7))
          expect([log.base, log.size]).toEqual([7, 12])
          log.close()
          const again = reopen()
          expect([...readArchive(dir, 'notes'), ...again.readFrom(7)]).toEqual(all)
          expect(again.loadBase()).toEqual(baseAt(7))
          again.close()
        })

        it('opens cleanly after a crash that came after the base was put in place', () => {
          // The archive and the base are the new ones. The log is still the old one.
          putBack(beforeTheCut(), 'notes.jsonl')
          expect(headerOf(path)).toEqual({ ...header, base: earlier })
          let log = reopen()
          expect([log.base, log.size]).toEqual([7, 12])
          expect(log.readFrom(7)).toEqual(all.slice(7))
          expect(() => log.readFrom(6)).toThrow(RangeError)
          expect(log.bytesFrom(7)).toBe(Buffer.byteLength(all.slice(7).map((entry) => `${JSON.stringify(entry)}\n`).join('')))
          expect(log.loadBase()).toEqual(baseAt(7))
          // It takes appends as it is, with the right sequence numbers, and opens the same way again.
          const more = new Doc('bob').insert(0, 'z')
          expect(log.append(more)).toEqual([12])
          log.close()
          log = reopen()
          expect([log.base, log.size]).toEqual([7, 13])
          expect(log.readFrom(7)).toEqual([...all.slice(7), { seq: 12, op: more[0] }])
          // The file still begins where it did. The next cut writes it again, and no entry is in the archive twice.
          expect(headerOf(path)).toEqual({ ...header, base: earlier })
          log.cutBelow(baseAt(10))
          expect(headerOf(path)).toEqual({ ...header, base: 10 })
          expect(logLines()).toEqual([...all.slice(10), { seq: 12, op: more[0] }])
          expect(readArchive(dir, 'notes')).toEqual(all.slice(0, 10))
          log.close()
          log = reopen()
          expect([log.base, log.size]).toEqual([10, 13])
          expect([...readArchive(dir, 'notes'), ...log.readFrom(10)]).toEqual([...all, { seq: 12, op: more[0] }])
          log.close()
        })

        it('finishes an archive whose last line a crash cut short', () => {
          const before = beforeTheCut()
          const whole = readFileSync(archivePath())
          putBack(before, 'notes.base.json', 'notes.jsonl')
          // Every place the write could have stopped: inside the header, inside a line, and right after one.
          const lineEnds = [...whole.entries()].filter(([, byte]) => byte === 0x0a).map(([at]) => at + 1)
          const started = before.get('notes.archive.jsonl')?.length ?? 0
          for (const stop of [started + 1, lineEnds.at(-2)!, lineEnds.at(-2)! + 9, whole.length - 1]) {
            writeFileSync(archivePath(), whole.subarray(0, stop))
            const log = reopen()
            expect([log.base, log.size], `stopped at byte ${stop}`).toEqual([earlier, 12])
            log.cutBelow(baseAt(7))
            log.close()
            expect(readFileSync(archivePath()), `stopped at byte ${stop}`).toEqual(whole)
            putBack(before, 'notes.base.json', 'notes.jsonl')
          }
        })
      })
    }

    it('leaves no temporary file behind, and writes over one that a crash left', () => {
      const log = filled()
      writeFileSync(`${basePath()}.tmp`, '{"format":"dipper-ba')
      writeFileSync(`${path}.tmp`, '{"format":"dipper-op')
      log.cutBelow(baseAt(4))
      log.close()
      expect(readdirSync(dir).sort()).toEqual(['notes.archive.jsonl', 'notes.base.json', 'notes.jsonl'])
      const again = reopen()
      expect([again.base, again.size]).toEqual([4, 12])
      // A cut right after opening: the base read at open is not the base any more.
      again.cutBelow(baseAt(9))
      expect(again.loadBase()).toEqual(baseAt(9))
      expect(again.loadBase()).toEqual(baseAt(9))
      again.close()
    })

    it('changes nothing when the archive or the base cannot be written, and the same store cuts once it can', () => {
      const log = filled()
      log.cutBelow(baseAt(3))
      const more = new Doc('bob').insert(0, 'z')
      for (const blocked of [archivePath(), `${basePath()}.tmp`]) {
        const kept = blocked === archivePath() ? readFileSync(blocked) : null
        // A directory where the file has to go makes the write fail.
        rmSync(blocked, { force: true })
        mkdirSync(blocked)
        expect(() => log.cutBelow(baseAt(7)), blocked).toThrow()
        expect([log.base, log.size]).toEqual([3, 12])
        expect(log.readFrom(3)).toEqual(all.slice(3))
        expect(log.loadBase()).toEqual(baseAt(3))
        expect(headerOf(path)).toEqual({ ...header, base: 3 })
        rmSync(blocked, { recursive: true })
        if (kept !== null) writeFileSync(blocked, kept)
      }
      // The second try got as far as the archive: it is ahead of the log now, which harms nothing.
      expect(readArchive(dir, 'notes')).toEqual(all.slice(0, 7))
      expect(log.append(more)).toEqual([12])
      log.cutBelow(baseAt(7))
      expect(readArchive(dir, 'notes')).toEqual(all.slice(0, 7))
      expect([log.base, log.size]).toEqual([7, 13])
      log.close()
    })

    it('moves to the new base when only the log cannot be written again, and goes on with the old file', () => {
      const log = filled()
      mkdirSync(`${path}.tmp`)
      expect(() => log.cutBelow(baseAt(6))).toThrow()
      // The base is in place, so that is where the log begins now. The file is the old one.
      expect([log.base, log.size]).toEqual([6, 12])
      expect(log.loadBase()).toEqual(baseAt(6))
      expect(log.readFrom(6)).toEqual(all.slice(6))
      expect(() => log.readFrom(5)).toThrow(RangeError)
      expect(headerOf(path)).toEqual(header)
      const more = new Doc('bob').insert(0, 'z')
      expect(log.append(more)).toEqual([12])
      expect(logLines()).toEqual([...all, { seq: 12, op: more[0] }])
      // The next cut cannot write the log either. Then it can.
      expect(() => log.cutBelow(baseAt(9))).toThrow()
      expect([log.base, log.size]).toEqual([9, 13])
      rmSync(`${path}.tmp`, { recursive: true })
      log.cutBelow(baseAt(11))
      expect(headerOf(path)).toEqual({ ...header, base: 11 })
      expect(logLines()).toEqual([all[11], { seq: 12, op: more[0] }])
      expect(readArchive(dir, 'notes')).toEqual(all.slice(0, 11))
      log.close()
      const again = reopen()
      expect([again.base, again.size]).toEqual([11, 13])
      again.close()
    })

    it('finds the end of an archive whose last lines are longer than one read', () => {
      // An agent may have a name of any length, so one line can be longer than what is read from the end of the file.
      const long = new Doc('n'.repeat(200_000))
      const wide = long.insert(0, 'abcd')
      const log = reopen()
      log.append(wide)
      const baseOf = (seq: number): SavedSnapshot => {
        const upTo = new Doc('relay')
        upTo.applyAll(wide.slice(0, seq))
        return { seq, snapshot: upTo.snapshot() }
      }
      log.cutBelow(baseOf(1))
      log.cutBelow(baseOf(3))
      expect(readArchive(dir, 'notes')).toEqual(wide.slice(0, 3).map((op, seq) => ({ seq, op })))
      log.close()
    })

    it('goes on from an archive of many entries without reading it all', () => {
      const writer = new Doc('ann')
      const lots = writer.insert(0, 'x'.repeat(3000))
      const log = reopen()
      log.append(lots)
      const baseOf = (seq: number): SavedSnapshot => {
        const upTo = new Doc('relay')
        upTo.applyAll(lots.slice(0, seq))
        return { seq, snapshot: upTo.snapshot() }
      }
      for (const seq of [1000, 1001, 2500, 3000]) log.cutBelow(baseOf(seq))
      expect(readFileSync(archivePath()).length).toBeGreaterThan(3 * 64 * 1024)
      expect(readArchive(dir, 'notes')).toEqual(lots.map((op, seq) => ({ seq, op })))
      expect([log.base, log.size]).toEqual([3000, 3000])
      log.close()
    })

    it('refuses to cut a log file that is not the one it wrote, and changes nothing', () => {
      const log = filled()
      log.cutBelow(baseAt(3))
      const found = readFileSync(path, 'utf8')
      const archived = readFileSync(archivePath())
      // Someone edits the file while the relay has it open. One more byte in the header, and every line is one byte further on.
      const edited = found.replace('"base":3', '"base": 3')
      expect(edited).not.toBe(found)
      writeFileSync(path, edited)
      expect(() => log.cutBelow(baseAt(7))).toThrow(/has no line that ends at byte \d+: it is not the file this store wrote/)
      expect([log.base, log.size]).toEqual([3, 12])
      expect(log.loadBase()).toEqual(baseAt(3))
      expect(readFileSync(archivePath())).toEqual(archived)
      expect(readFileSync(path, 'utf8')).toBe(edited)
      // A file that is shorter than the store knows: its header and two entries, where the cut needs four.
      writeFileSync(path, found.split('\n').slice(0, 3).join('\n') + '\n')
      expect(() => log.cutBelow(baseAt(7))).toThrow(/it is not the file this store wrote/)
      expect(readFileSync(archivePath())).toEqual(archived)
      log.close()
      // With the file as it was, a new store cuts it.
      writeFileSync(path, found)
      const again = reopen()
      again.cutBelow(baseAt(7))
      expect(readArchive(dir, 'notes')).toEqual(all.slice(0, 7))
      again.close()
    })

    it('copies lines as they are in the file, also lines it would write differently', () => {
      // A log written by hand, with spaces a relay never writes.
      const lines = all.map((entry) => `{ "seq": ${entry.seq}, "op": ${JSON.stringify(entry.op)} }`)
      writeFileSync(path, `${JSON.stringify(header)}\n${lines.join('\n')}\n`)
      const log = reopen()
      log.cutBelow(baseAt(5))
      expect(readFileSync(archivePath(), 'utf8').split('\n').slice(1, -1)).toEqual(lines.slice(0, 5))
      expect(readFileSync(path, 'utf8').split('\n').slice(1, -1)).toEqual(lines.slice(5))
      expect(log.bytesFrom(5)).toBe(Buffer.byteLength(`${lines.slice(5).join('\n')}\n`))
      log.close()
      const again = reopen()
      expect(again.readFrom(5)).toEqual(all.slice(5))
      expect(readArchive(dir, 'notes')).toEqual(all.slice(0, 5))
      again.close()
    })

    it('refuses an archive that is ahead of the log and is not of this log, and changes nothing', () => {
      // An archive left behind by an earlier document of the same name, with more entries than this log was ever cut at.
      const other = new Doc('zed')
      const theirs = other.insert(0, 'someone else')
      const stale = [JSON.stringify({ format: 'dipper-archive', version: 1, doc: 'notes', algorithm: 'fuguemax' }), ...theirs.map((op, seq) => JSON.stringify({ seq, op }))]
      for (const lines of [stale.slice(0, 8), stale]) {
        const log = filled()
        writeFileSync(archivePath(), `${lines.join('\n')}\n`)
        const found = readFileSync(archivePath())
        // At 5 the archive already reaches further, and at 10 it does not: neither may take an entry out of the log.
        for (const seq of [5, 10]) {
          expect(() => log.cutBelow(baseAt(seq)), `cut at ${seq}`).toThrow(/ends in an entry that the log does not hold: it is not the archive of this log/)
        }
        expect([log.base, log.size]).toEqual([0, 12])
        expect(log.loadBase()).toBeNull()
        expect(log.readFrom(0)).toEqual(all)
        expect(readFileSync(archivePath())).toEqual(found)
        log.close()
        rmSync(dir, { recursive: true, force: true })
        mkdirSync(dir)
      }
      // The same holds for an archive that reaches past the end of the log.
      const log = filled(6)
      writeFileSync(archivePath(), `${[stale[0], ...all.slice(0, 9).map((entry) => JSON.stringify(entry))].join('\n')}\n`)
      expect(() => log.cutBelow(baseAt(4))).toThrow(/it is not the archive of this log/)
      expect([log.base, log.size]).toEqual([0, 6])
      log.close()
    })

    describe('files it cannot trust', () => {
      /** A log cut at 5, closed. */
      const cut = (): void => {
        const log = filled()
        log.cutBelow(baseAt(5))
        log.close()
      }
      const baseFile = (change: Record<string, unknown>): void =>
        writeFileSync(basePath(), JSON.stringify({ format: 'dipper-base', version: 1, doc: 'notes', ...baseAt(5), ...change }))

      it('fails loudly on a log that was cut when its base is missing', () => {
        cut()
        rmSync(basePath())
        expect(() => reopen()).toThrow(/begins at sequence number 5, but its base .*notes\.base\.json is missing/)
      })

      it('fails loudly on a base it cannot read, and leaves the files as found', () => {
        cut()
        const found = readFileSync(path)
        const bad: Array<[string | Record<string, unknown>, RegExp]> = [
          ['{"format":"dipper-base"', /corrupt base .*notes\.base\.json: not a JSON object/],
          [{ format: 'dipper-snapshot' }, /expected format dipper-base version 1/],
          [{ version: 2 }, /expected format dipper-base version 1/],
          [{ doc: 'Notes' }, /this is the base of "Notes", not of "notes"/],
          [{ seq: 0 }, /does not say how many ops it covers/],
          [{ seq: 2.5 }, /does not say how many ops it covers/],
          [{ snapshot: { runs: 'none' } }, /malformed snapshot/],
          [{ snapshot: { ...baseAt(5).snapshot, algorithm: 'rga' } }, /a rga base does not fit a fuguemax log/],
          // A base that covers less than the log has lost, or more than the log ever held.
          [{ seq: 4 }, /corrupt log .*notes\.jsonl: it begins at sequence number 5, but its base covers only 4/],
          [{ seq: 13 }, /corrupt log .*notes\.jsonl: it ends at sequence number 12, but its base covers 13/],
        ]
        for (const [change, why] of bad) {
          if (typeof change === 'string') writeFileSync(basePath(), change)
          else baseFile(change)
          const written = readFileSync(basePath())
          expect(() => reopen(), JSON.stringify(change)).toThrow(why)
          expect(readFileSync(basePath())).toEqual(written)
          expect(readFileSync(path)).toEqual(found)
        }
        // The same stores open the log once the base is right again.
        baseFile({})
        const log = reopen()
        expect([log.base, log.size]).toEqual([5, 12])
        log.close()
      })

      it('fails loudly on a base that has no log beside it', () => {
        cut()
        rmSync(path)
        expect(() => reopen()).toThrow(/base .*notes\.base\.json has no log .*notes\.jsonl beside it/)
      })

      it('refuses to cut when the archive ends before the log begins, and changes nothing', () => {
        cut()
        const whole = readFileSync(archivePath(), 'utf8').split('\n')
        const withArchive: Array<[string | null, RegExp]> = [
          [null, /archive .*notes\.archive\.jsonl ends at sequence number 0, but the log begins at 5: entries are missing/],
          [`${whole.slice(0, 4).join('\n')}\n`, /ends at sequence number 3, but the log begins at 5/],
          [`${whole[0]}\n`, /ends at sequence number 0, but the log begins at 5/],
          [`${JSON.stringify({ format: 'dipper-archive', version: 1, doc: 'Notes', algorithm: 'fuguemax' })}\n${whole.slice(1).join('\n')}`, /this is the archive of "Notes", not of "notes"/],
          [`${JSON.stringify({ format: 'dipper-oplog', version: 1, doc: 'notes', algorithm: 'fuguemax' })}\n${whole.slice(1).join('\n')}`, /expected format dipper-archive version 1/],
          [`${whole[0]}\nnot json\n`, /the last line is not a logged op/],
        ]
        for (const [archive, why] of withArchive) {
          if (archive === null) rmSync(archivePath())
          else writeFileSync(archivePath(), archive)
          const log = reopen()
          expect(() => log.cutBelow(baseAt(8)), String(why)).toThrow(why)
          expect([log.base, log.size]).toEqual([5, 12])
          expect(log.loadBase()).toEqual(baseAt(5))
          expect(log.readFrom(5)).toEqual(all.slice(5))
          log.close()
          expect(headerOf(path)).toEqual({ ...header, base: 5 })
        }
      })
    })
  })
})
