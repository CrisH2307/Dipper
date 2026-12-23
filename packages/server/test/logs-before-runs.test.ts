import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Doc, packOps } from '@dipper/core'
import type { Op, Version } from '@dipper/core'
import { Relay } from '../src/relay.ts'
import { FileStores } from '../src/store/file.ts'
import type { OpLogStore } from '../src/store/types.ts'
import { Conn, entriesOf, frame, linesIn, readArchive } from './helpers.ts'

/**
 * Files written by the file store as it was before a line could hold a run:
 * one op per line, under a header of version 1 or 2. They are in
 * `fixtures/logs-before-runs`, and `README.md` there says how they were made.
 * A relay must open them for good, and say nothing to the people who use it.
 */
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'logs-before-runs')

interface Expected {
  readonly doc: string
  readonly algorithm: string
  readonly base: number
  readonly size: number
  readonly snapshotSeq?: number
  readonly text: string
  readonly version: Version
}

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A copy of one fixture in a folder of its own, and what the fixture says the document is. */
const copyOf = (name: string): { dir: string; expected: Expected; file: (kind: string) => string } => {
  const dir = mkdtempSync(join(tmpdir(), 'dipper-old-'))
  dirs.push(dir)
  cpSync(join(FIXTURES, name), dir, { recursive: true })
  const expected = JSON.parse(readFileSync(join(dir, 'expected.json'), 'utf8')) as Expected
  rmSync(join(dir, 'expected.json'))
  return { dir, expected, file: (kind) => join(dir, `notes.${kind}`) }
}

const filesIn = (dir: string): Map<string, Buffer> => new Map(readdirSync(dir).map((name) => [name, readFileSync(join(dir, name))]))

/** The document a store holds: its base, if it was cut, and the log after it. */
const documentOf = (log: OpLogStore): Doc => {
  const doc = new Doc('reader')
  const base = log.loadBase()
  if (base !== null) doc.loadSnapshot(base.snapshot)
  for (const { op } of log.readFrom(log.base)) expect(doc.apply(op)).toBe(1)
  return doc
}

const headerOf = (file: string): Record<string, unknown> => JSON.parse(readFileSync(file, 'utf8').split('\n')[0]!) as Record<string, unknown>

const KINDS = ['uncut', 'cut', 'v1'] as const

describe('a log from before runs', () => {
  it('is what the fixtures hold: one op per line, under a header older than version 3', () => {
    for (const name of KINDS) {
      const { file, expected } = copyOf(name)
      expect(headerOf(file('jsonl')).version, name).toBe(name === 'v1' ? 1 : 2)
      const lines = linesIn(file('jsonl')).map((line) => JSON.parse(line) as Record<string, unknown>)
      expect(lines.length, name).toBe(expected.size - expected.base)
      for (const line of lines) expect(Object.keys(line), name).toEqual(['seq', 'op'])
    }
  })

  for (const name of KINDS) {
    it(`${name}: opens to the same document, and opening changes no file`, () => {
      const { dir, expected } = copyOf(name)
      const before = filesIn(dir)
      const log = new FileStores(dir).open('notes', 'rga')
      // The log keeps its own algorithm, whatever it was opened with.
      expect(log.algorithm).toBe(expected.algorithm)
      expect([log.base, log.size]).toEqual([expected.base, expected.size])
      const doc = documentOf(log)
      expect(doc.text()).toBe(expected.text)
      expect(doc.version()).toEqual(expected.version)
      if (expected.snapshotSeq !== undefined) {
        const saved = log.loadSnapshot()
        expect(saved?.seq).toBe(expected.snapshotSeq)
        const fromSnapshot = new Doc('reader')
        fromSnapshot.loadSnapshot(saved!.snapshot)
        fromSnapshot.applyAll(log.readFrom(saved!.seq).map((entry) => entry.op))
        expect(fromSnapshot.text()).toBe(expected.text)
      }
      log.close()
      expect(filesIn(dir)).toEqual(before)
    })

    it(`${name}: is written again under the new header before the first run is added, with its lines as they were`, () => {
      const { dir, expected, file } = copyOf(name)
      const before = filesIn(dir)
      const oldLines = linesIn(file('jsonl'))
      const log = new FileStores(dir).open('notes', expected.algorithm)
      const whole = documentOf(log)
      // Someone new types a word after the text there is.
      const cy = new Doc('cy')
      cy.loadSnapshot(whole.snapshot())
      const word = cy.insert(cy.length, ' and more')
      expect(log.append(word)).toEqual(word.map((_, i) => expected.size + i))
      log.close()

      expect(headerOf(file('jsonl'))).toEqual({ format: 'dipper-oplog', version: 3, doc: 'notes', algorithm: expected.algorithm, base: expected.base })
      const lines = linesIn(file('jsonl'))
      // Every old line is there byte for byte, and the word is one more line: a run.
      expect(lines.slice(0, -1)).toEqual(oldLines)
      expect(JSON.parse(lines.at(-1)!)).toEqual({ seq: expected.size, run: packOps(word)[0] })
      expect(packOps(word)).toHaveLength(1)
      // No other file was touched, and no temporary file is left.
      const after = filesIn(dir)
      expect([...after.keys()].sort()).toEqual([...before.keys()].sort())
      for (const [other, bytes] of before) if (other !== 'notes.jsonl') expect(after.get(other), other).toEqual(bytes)

      const again = new FileStores(dir).open('notes', expected.algorithm)
      expect([again.base, again.size]).toEqual([expected.base, expected.size + word.length])
      expect(documentOf(again).text()).toBe(`${expected.text} and more`)
      again.close()
    })
  }

  it('is written again once: the second append adds to the file and leaves the rest alone', () => {
    const { dir, expected, file } = copyOf('uncut')
    const cy = new Doc('cy')
    const log = new FileStores(dir).open('notes', expected.algorithm)
    log.append(cy.insert(0, 'x'))
    const afterFirst = readFileSync(file('jsonl'))
    // With no room for a temporary file, writing the log again would fail. An append needs none.
    mkdirSync(`${file('jsonl')}.tmp`)
    expect(log.append(cy.insert(1, 'y'))).toEqual([expected.size + 1])
    log.close()
    rmSync(`${file('jsonl')}.tmp`, { recursive: true })
    const afterSecond = readFileSync(file('jsonl'))
    expect(afterSecond.subarray(0, afterFirst.length)).toEqual(afterFirst)
    expect(linesIn(file('jsonl'))).toHaveLength(expected.size + 2)
  })

  it('leaves the old file as it was when it cannot be written again, and takes the append once it can', () => {
    const { dir, expected, file } = copyOf('uncut')
    const before = readFileSync(file('jsonl'))
    const word = new Doc('cy').insert(0, 'x')
    const log = new FileStores(dir).open('notes', expected.algorithm)
    // A directory where the temporary file has to go makes the write fail.
    mkdirSync(`${file('jsonl')}.tmp`)
    expect(() => log.append(word)).toThrow()
    // A store whose append failed is finished: it says so, and holds nothing open.
    expect(() => log.append(word)).toThrow(/closed/)
    expect(readFileSync(file('jsonl'))).toEqual(before)
    rmSync(`${file('jsonl')}.tmp`, { recursive: true })

    // What a crash in the middle of that write leaves: half a temporary file beside the old log.
    writeFileSync(`${file('jsonl')}.tmp`, '{"format":"dipper-oplog","version":3,"doc":"no')
    const again = new FileStores(dir).open('notes', expected.algorithm)
    expect(again.size).toBe(expected.size)
    expect(again.append(word)).toEqual([expected.size])
    again.close()
    expect(readdirSync(dir)).toEqual(['notes.jsonl'])
    expect(headerOf(file('jsonl')).version).toBe(3)
  })

  it('opens the same way when a crash came after the new header and before the first run', () => {
    // The log written again, and nothing added yet: old lines under a version 3 header.
    const { dir, expected, file } = copyOf('cut')
    const lines = readFileSync(file('jsonl'), 'utf8').split('\n')
    lines[0] = JSON.stringify({ ...headerOf(file('jsonl')), version: 3 })
    writeFileSync(file('jsonl'), lines.join('\n'))
    const log = new FileStores(dir).open('notes', expected.algorithm)
    expect([log.base, log.size]).toEqual([expected.base, expected.size])
    expect(documentOf(log).text()).toBe(expected.text)
    log.close()
  })

  it('finishes a cut that the code before runs left halfway, at the first append', () => {
    // What a crash of the old relay leaves between two steps of a cut at 40: the archive holds the entries below
    // 40, the base is the new one, and the log still begins at 30 under its old header.
    const { dir, expected, file } = copyOf('cut')
    const oldLog = linesIn(file('jsonl'))
    const reader = new FileStores(dir).open('notes', expected.algorithm)
    const upTo = new Doc('relay')
    upTo.loadSnapshot(reader.loadBase()!.snapshot)
    upTo.applyAll(reader.readFrom(30).slice(0, 10).map((entry) => entry.op))
    reader.close()
    writeFileSync(file('archive.jsonl'), `${readFileSync(file('archive.jsonl'), 'utf8')}${oldLog.slice(0, 10).join('\n')}\n`)
    writeFileSync(file('base.json'), JSON.stringify({ format: 'dipper-base', version: 1, doc: 'notes', seq: 40, snapshot: upTo.snapshot() }))
    const logBytes = readFileSync(file('jsonl'))

    const log = new FileStores(dir).open('notes', expected.algorithm)
    expect([log.base, log.size]).toEqual([40, expected.size])
    expect(documentOf(log).text()).toBe(expected.text)
    expect(readFileSync(file('jsonl'))).toEqual(logBytes)
    const cy = new Doc('cy')
    cy.loadSnapshot(documentOf(log).snapshot())
    const word = cy.insert(0, 'hi ')
    expect(log.append(word)).toEqual([expected.size, expected.size + 1, expected.size + 2])
    log.close()
    // The log was written again from the base on: the lines below 40 are gone from it, and they are in the archive.
    expect(headerOf(file('jsonl'))).toMatchObject({ version: 3, base: 40 })
    expect(linesIn(file('jsonl')).slice(0, -1)).toEqual(oldLog.slice(10))
    const again = new FileStores(dir).open('notes', expected.algorithm)
    expect([again.base, again.size]).toEqual([40, expected.size + 3])
    expect(documentOf(again).text()).toBe(`hi ${expected.text}`)
    expect(readArchive(dir, 'notes').map((entry) => entry.seq)).toEqual(Array.from({ length: 40 }, (_, i) => i))
    again.close()
  })

  it('cuts a log that holds old lines and runs: old lines move as bytes, and the archive goes on after its old lines', () => {
    const { dir, expected, file } = copyOf('cut')
    const oldLog = linesIn(file('jsonl'))
    const oldArchive = linesIn(file('archive.jsonl'))
    const log = new FileStores(dir).open('notes', expected.algorithm)
    const before = [...readArchive(dir, 'notes'), ...log.readFrom(log.base)]
    const cy = new Doc('cy')
    cy.loadSnapshot(documentOf(log).snapshot())
    const word = cy.insert(cy.length, ' and more')
    log.append(word)
    // A base inside the new word: every old line of the log goes to the archive, and so do the first four ops of the run.
    const at = expected.size + 4
    const upTo = documentOf(log)
    const base = new Doc('relay')
    base.loadSnapshot(log.loadBase()!.snapshot)
    base.applyAll(log.readFrom(log.base).slice(0, at - log.base).map((entry) => entry.op))
    log.cutBelow({ seq: at, snapshot: base.snapshot() })
    log.close()

    const archive = linesIn(file('archive.jsonl'))
    expect(archive.slice(0, oldArchive.length + oldLog.length)).toEqual([...oldArchive, ...oldLog])
    expect(archive.slice(oldArchive.length + oldLog.length).map((line) => JSON.parse(line) as unknown)).toEqual([{ seq: expected.size, run: packOps(word.slice(0, 4))[0] }])
    // The archive's header is the one it had: no code reads an archive line for its meaning but this store's own end check.
    expect(headerOf(file('archive.jsonl')).version).toBe(1)
    expect(linesIn(file('jsonl')).map((line) => JSON.parse(line) as unknown)).toEqual([{ seq: at, run: packOps(word.slice(4))[0] }])

    const again = new FileStores(dir).open('notes', expected.algorithm)
    expect([again.base, again.size]).toEqual([at, expected.size + word.length])
    expect(documentOf(again).text()).toBe(upTo.text())
    // The archive, then the log, is every op once, in the order it was logged.
    expect([...readArchive(dir, 'notes'), ...again.readFrom(at)]).toEqual([...before, ...word.map((op, i) => ({ seq: expected.size + i, op }))])
    again.close()
  })

  it('is refused by the reader from before runs once it holds the new header, with a message that names the version', () => {
    // The header check of the file store before this change, word for word. It runs before any line is read.
    const oldReader = (header: Record<string, unknown>): void => {
      if (header.format !== 'dipper-oplog' || (header.version !== 1 && header.version !== 2)) throw new Error('corrupt log: line 1: expected format dipper-oplog version 1 or 2')
    }
    const { dir, expected, file } = copyOf('uncut')
    expect(() => oldReader(headerOf(file('jsonl')))).not.toThrow()
    const log = new FileStores(dir).open('notes', expected.algorithm)
    log.append(new Doc('cy').insert(0, 'x'))
    log.close()
    expect(() => oldReader(headerOf(file('jsonl')))).toThrow(/expected format dipper-oplog version 1 or 2/)
  })
})

describe('a relay on files from before runs', () => {
  /** A client with nothing that joins `relay`, and the document it builds from the welcome. */
  const joinFresh = (relay: Relay, agent: string): { conn: Conn; doc: Doc } => {
    const conn = new Conn()
    relay.receive(conn, frame({ t: 'hello', doc: 'notes', agent, version: {} }))
    const [welcome] = conn.take()
    if (welcome?.t !== 'welcome') throw new Error(`no welcome: ${JSON.stringify(welcome)}`)
    const doc = new Doc(agent)
    if (welcome.snapshot !== undefined) doc.loadSnapshot(welcome.snapshot)
    for (const op of welcome.ops) expect(doc.apply(op)).toBe(1)
    return { conn, doc }
  }

  for (const name of KINDS) {
    it(`${name}: serves the document, takes new edits, and serves both after a restart`, () => {
      const { dir, expected } = copyOf(name)
      let relay = new Relay(new FileStores(dir), { snapshotEvery: 16 })
      const cy = joinFresh(relay, 'cy')
      expect(cy.doc.text()).toBe(expected.text)
      expect(cy.doc.version()).toEqual(expected.version)

      // Cy types, key by key and then a paste, enough for the relay to take snapshots and cut.
      const sent: Op[] = []
      const send = (ops: Op[]): void => {
        sent.push(...ops)
        relay.receive(cy.conn, frame({ t: 'ops', ops }))
        expect(cy.conn.take()).toEqual([expect.objectContaining({ t: 'ack' })])
      }
      for (const ch of '\nmore, typed key by key') send(cy.doc.insert(cy.doc.length, ch))
      send(cy.doc.insert(cy.doc.length, '\nand a pasted line of text that is longer than the rest'))
      send(cy.doc.delete(0, 3))
      relay.close()

      relay = new Relay(new FileStores(dir), { snapshotEvery: 16 })
      const dee = joinFresh(relay, 'dee')
      expect(dee.doc.text()).toBe(cy.doc.text())
      expect(dee.doc.version()).toEqual({ ...expected.version, cy: sent.length })
      relay.close()

      // Nothing was lost on the way: the archive, then the log, holds every op ever logged, once.
      const log = new FileStores(dir).open('notes', expected.algorithm)
      const history = [...readArchive(dir, 'notes'), ...entriesOf(linesIn(join(dir, 'notes.jsonl')), log.base)]
      // The relay did cut on the way, so old lines and runs went through a cut together.
      expect(log.base).toBeGreaterThan(expected.base)
      log.close()
      expect(history.map((entry) => entry.seq)).toEqual(history.map((_, i) => i))
      expect(history).toHaveLength(expected.size + sent.length)
      expect(history.slice(expected.size).map((entry) => entry.op)).toEqual(sent)
    })
  }
})
