/**
 * How long the relay takes to log and pass on a large run of ops, such as one
 * big paste or the backlog of a long offline session.
 *
 * The relay is driven as the socket layer drives it: frames in, frames out,
 * with a real file store in a temporary folder. One client sends, a second
 * one listens. Afterwards a third joins with nothing, which shows how long a
 * join takes and how large the welcome is that the snapshot rule leaves.
 *
 *   node packages/server/bench/bulk.ts [--sizes 20000,80000,320000]
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Doc, PROTOCOL_VERSION, encode } from '@dipper/core'
import type { Op } from '@dipper/core'
import { Relay } from '../src/relay.ts'
import type { Connection, RelayOptions } from '../src/relay.ts'
import { FileStores } from '../src/store/file.ts'

const arg = process.argv.indexOf('--sizes')
const sizes = (arg > 0 ? process.argv[arg + 1]! : '20000,80000,320000').split(',').map(Number)

/** The batch size of the sync client. */
const BATCH = 500
const DOC = 'bench'

/** One paste of `count` characters in lines of 80, made by one replica. */
const makeOps = (count: number): { ops: readonly Op[]; algorithm: string } => {
  const doc = new Doc('ann')
  const line = `${'abcdefghij'.repeat(8).slice(0, 79)}\n`
  doc.insert(0, line.repeat(Math.ceil(count / line.length)).slice(0, count))
  return { ops: doc.allOps(), algorithm: doc.algorithm }
}

interface Peer extends Connection {
  frames: number
  bytes: number
  last: string
}

const peer = (): Peer => {
  const self: Peer = {
    frames: 0,
    bytes: 0,
    last: '',
    send: (data) => {
      self.frames++
      self.bytes += data.length
      self.last = data
    },
    close: () => {},
    isOpen: () => true,
  }
  return self
}

interface Result {
  readonly ms: number
  /** Time until a client that joins with nothing afterwards has its welcome. */
  readonly joinMs: number
  /** Characters of the welcome frame a client with nothing gets afterwards, and the ops in it. */
  readonly welcomeChars: number
  readonly welcomeOps: number
}

const run = (ops: readonly Op[], algorithm: string, options: RelayOptions): Result => {
  const dir = mkdtempSync(join(tmpdir(), 'dipper-bench-'))
  try {
    const relay = new Relay(new FileStores(dir), options)
    const hello = (agent: string): string => encode({ v: PROTOCOL_VERSION, algorithm, t: 'hello', doc: DOC, agent, version: {} })
    const sender = peer()
    const listener = peer()
    relay.receive(sender, hello('ann'))
    relay.receive(listener, hello('bob'))
    const frames: string[] = []
    for (let i = 0; i < ops.length; i += BATCH) frames.push(encode({ v: PROTOCOL_VERSION, algorithm, t: 'ops', ops: ops.slice(i, i + BATCH) }))

    const start = performance.now()
    for (const frame of frames) relay.receive(sender, frame)
    const ms = performance.now() - start

    // Each batch is acked to the sender and passed on to the listener, after one welcome each.
    if (sender.frames !== frames.length + 1 || listener.frames !== frames.length + 1) throw new Error('the relay did not take every batch')
    const late = peer()
    const joinStart = performance.now()
    relay.receive(late, hello('cat'))
    const joinMs = performance.now() - joinStart
    const welcome = JSON.parse(late.last) as { ops: unknown[] }
    relay.close()
    return { ms, joinMs, welcomeChars: late.last.length, welcomeOps: welcome.ops.length }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** The run with the median time of three. */
const median = (once: () => Result): Result => Array.from({ length: 3 }, once).sort((x, y) => x.ms - y.ms)[1]!

const cell = (value: number): string => value.toLocaleString('en-US', { maximumFractionDigits: 0 }).padStart(12)

console.log(`Relay, ${BATCH} ops per frame, file store, median of 3`)
console.log(`${'ops'.padStart(8)} ${'ms'.padStart(12)} ${'ops per s'.padStart(12)} ${'no snapshots'.padStart(12)} ${'join ms'.padStart(12)} ${'welcome KB'.padStart(12)} ${'ops in it'.padStart(12)}`)
for (const size of sizes) {
  const { ops, algorithm } = makeOps(size)
  const usual = median(() => run(ops, algorithm, {}))
  const bare = median(() => run(ops, algorithm, { snapshotEvery: Number.MAX_SAFE_INTEGER }))
  console.log(
    `${String(size).padStart(8)} ${cell(usual.ms)} ${cell((size / usual.ms) * 1000)} ${cell(bare.ms)} ${cell(usual.joinMs)} ${cell(usual.welcomeChars / 1024)} ${cell(usual.welcomeOps)}`,
  )
}
