import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect } from 'vitest'
import { Doc, PROTOCOL_VERSION, decode, fugueMaxIntegrate, mulberry32, packOps, randInt } from '@dipper/core'
import type { Integrate, Op, ServerMessage } from '@dipper/core'
import type { Connection } from '../src/relay.ts'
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

/** The entries of an archive file, checked line by line: a header, then one entry per line, each ending in a newline. */
export const readArchive = (dir: string, docName: string): LogEntry[] => {
  const file = join(dir, `${docName}.archive.jsonl`)
  if (!existsSync(file)) return []
  const text = readFileSync(file, 'utf8')
  expect(text.endsWith('\n'), 'the archive ends in a newline').toBe(true)
  const [header, ...lines] = text.slice(0, -1).split('\n')
  expect(JSON.parse(header!)).toMatchObject({ format: 'dipper-archive', doc: docName })
  return lines.map((line) => JSON.parse(line) as LogEntry)
}
