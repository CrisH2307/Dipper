import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect } from 'vitest'
import { Doc, PROTOCOL_VERSION, decode, fugueMaxIntegrate, mulberry32, packOps, randInt } from '@dipper/core'
import type { Integrate, Op, ServerMessage } from '@dipper/core'
import type { Connection } from '../src/relay.ts'
import { opsOfLine } from '../src/store/lines.ts'
import type { LogEntry, OpLogStore } from '../src/store/types.ts'

/** A connection that records what the relay sends. */
export class Conn implements Connection {
  readonly sent: ServerMessage[] = []
  closed = false
  send(data: string): void {
    if (this.closed) throw new Error('send after close')
    this.sent.push(decode(data) as ServerMessage)
  }
  close(): void {
    this.closed = true
  }
  isOpen(): boolean {
    return !this.closed
  }
  /** Messages since the last call. */
  take(): ServerMessage[] {
    return this.sent.splice(0)
  }
}

/** A frame that names an algorithm, which only `hello` and `welcome` may. */
export const tagged = (body: object, algorithm: string): string => JSON.stringify({ v: PROTOCOL_VERSION, algorithm, ...body })

export const frame = (body: object, algorithm = 'fuguemax'): string => {
  const b = body as { t?: string; ops?: unknown }
  // Only the handshake names the algorithm. Ops go out as runs. Ops a test made malformed on purpose go out as they are.
  const named = b.t === 'hello' || b.t === 'welcome' ? { algorithm } : {}
  let ops = {}
  if (Array.isArray(b.ops)) {
    try {
      ops = { ops: packOps(b.ops as Op[]) }
    } catch {
      ops = {}
    }
  }
  return JSON.stringify({ v: PROTOCOL_VERSION, ...named, ...body, ...ops })
}

/**
 * Three replicas insert, delete and merge at random. `ops` is every op in the
 * order it was made, which is a causal order: an op can only refer to ops its
 * replica had already seen.
 */
export const history = (seed: number, edits = 120, integrate: Integrate = fugueMaxIntegrate): { ops: Op[]; reference: Doc } => {
  const rand = mulberry32(seed)
  const docs = ['ann', 'bob', 'cat'].map((agent) => new Doc(agent, { integrate }))
  const ops: Op[] = []
  for (let i = 0; i < edits; i++) {
    const doc = docs[randInt(rand, docs.length)]!
    if (rand() < 0.25) doc.mergeFrom(docs[randInt(rand, docs.length)]!)
    else if (doc.length > 0 && rand() < 0.3) ops.push(...doc.delete(randInt(rand, doc.length), 1))
    else ops.push(...doc.insert(randInt(rand, doc.length + 1), 'xyz'.slice(0, 1 + randInt(rand, 3))))
  }
  const reference = new Doc('reference', { integrate })
  reference.applyAll(ops)
  return { ops, reference }
}

/** A store that hands every call on to `log`, with the calls in `replace` put in place of its own. For tests that make one call fail or watch it. */
export const passOn = (log: OpLogStore, replace: Partial<OpLogStore> = {}): OpLogStore => {
  const passed: OpLogStore = {
    docName: log.docName,
    algorithm: log.algorithm,
    get size() {
      return log.size
    },
    get base() {
      return log.base
    },
    append: (ops) => log.append(ops),
    readFrom: (seq) => log.readFrom(seq),
    runsFrom: (seq) => log.runsFrom(seq),
    bytesFrom: (seq) => log.bytesFrom(seq),
    saveSnapshot: (saved) => log.saveSnapshot(saved),
    loadSnapshot: () => log.loadSnapshot(),
    cutBelow: (base) => log.cutBelow(base),
    loadBase: () => log.loadBase(),
    saveRecord: (record) => log.saveRecord(record),
    loadRecord: () => log.loadRecord(),
    close: () => log.close(),
  }
  return Object.assign(passed, replace)
}

/**
 * The entries that the lines of a log or an archive hold, checked line by
 * line: each line names the sequence number that follows the line before it,
 * the first one `from`, and holds a run, or one op in the form from before runs.
 */
export const entriesOf = (lines: readonly string[], from = 0): LogEntry[] => {
  const entries: LogEntry[] = []
  for (const text of lines) {
    const line = JSON.parse(text) as Record<string, unknown>
    const first = from + entries.length
    expect(line.seq, 'a line goes on where the line before it ended').toBe(first)
    opsOfLine(line).forEach((op, i) => entries.push({ seq: first + i, op }))
  }
  return entries
}

/** The lines of a log or archive file after its header, each without its newline. */
export const linesIn = (file: string): string[] => {
  const text = readFileSync(file, 'utf8')
  expect(text.endsWith('\n'), `${file} ends in a newline`).toBe(true)
  return text.slice(0, -1).split('\n').slice(1)
}

/** The entries of an archive file: a header, then lines that go on from sequence number 0. */
export const readArchive = (dir: string, docName: string): LogEntry[] => {
  const file = join(dir, `${docName}.archive.jsonl`)
  if (!existsSync(file)) return []
  expect(JSON.parse(readFileSync(file, 'utf8').split('\n')[0]!)).toMatchObject({ format: 'dipper-archive', doc: docName })
  return entriesOf(linesIn(file))
}
