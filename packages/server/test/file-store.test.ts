import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Doc } from '@dipper/core'
import type { Op } from '@dipper/core'
import { FileStores } from '../src/store/file.ts'
import { storeContract } from './store-contract.ts'

const freshDir = (): string => mkdtempSync(join(tmpdir(), 'dipper-store-'))

storeContract('file', (run) => {
  const dir = freshDir()
  try {
    run(new FileStores(dir))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('file store', () => {
  let dir: string
  let path: string
  const header = { format: 'dipper-oplog', version: 1, doc: 'notes', algorithm: 'fuguemax' }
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
    withHeader({ ...header, version: 2 })
    expect(() => reopen()).toThrow(/line 1: expected format dipper-oplog version 1/)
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
})
