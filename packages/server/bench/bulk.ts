/**
 * How long the relay takes to log and pass on a large run of ops, such as one
 * big paste or the backlog of a long offline session.
 *
 * The relay is driven as the socket layer drives it: frames in, frames out,
 * with a real file store in a temporary folder. One client sends, a second
 * one listens. Afterwards a third joins with nothing, which shows how long a
 * join takes and how large the welcome is that the snapshot rule leaves.
 *
 *   node packages/server/bench/bulk.ts [--sizes 20000,80000,320000] [--rounds 3] [--factors 2,4,8]
 *
 * With --factors it also runs the largest paste and the automerge-paper trace
 * under today's snapshot rule and under the rule by bytes, once for each
 * factor, and prints how many snapshots were taken and how the log after the
 * last one compares with it (docs/BENCHMARKS.md, "Snapshot by bytes").
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Doc, PROTOCOL_VERSION, encode } from '@dipper/core'
import type { Op } from '@dipper/core'
import { Relay } from '../src/relay.ts'
import type { Connection, RelayOptions } from '../src/relay.ts'
import { snapshotBytes } from '../src/snapshot.ts'
import { FileStores } from '../src/store/file.ts'
import type { OpLogStores, SavedSnapshot } from '../src/store/types.ts'
import { loadSequentialTrace, replayLocal } from '../../core/bench/trace.ts'

const option = (name: string, fallback: string): string => {
  const at = process.argv.indexOf(name)
  return at > 0 ? process.argv[at + 1]! : fallback
}
const sizes = option('--sizes', '20000,80000,320000').split(',').map(Number)
const rounds = Number(option('--rounds', '3'))
const factors = option('--factors', '').split(',').filter((f) => f !== '').map(Number)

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

/** A long editing session of one writer: the automerge-paper trace, 259,778 ops that insert and delete all over the text. */
const traceOps = (): { ops: readonly Op[]; algorithm: string } => {
  const doc = new Doc('ann')
  replayLocal(doc, loadSequentialTrace('automerge-paper'))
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
  /** Snapshots saved while the ops came in. */
  readonly snapshots: number
  /** Bytes of the last of them, and of the log after it, when the run ended. */
  readonly snapshotBytes: number
  readonly tailBytes: number
}

/** `stores`, keeping every snapshot it was asked to save in `saved`. */
const watched = (stores: OpLogStores, saved: SavedSnapshot[]): OpLogStores => ({
  open: (docName, algorithm) => {
    const log = stores.open(docName, algorithm)
    const save = log.saveSnapshot.bind(log)
    log.saveSnapshot = (snapshot) => {
      saved.push(snapshot)
      save(snapshot)
    }
    return log
  },
})

const run = (ops: readonly Op[], algorithm: string, options: RelayOptions): Result => {
  const dir = mkdtempSync(join(tmpdir(), 'dipper-bench-'))
  try {
    const stores = new FileStores(dir)
    const saved: SavedSnapshot[] = []
    const relay = new Relay(watched(stores, saved), options)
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
    const snapshots = saved.length
    const last = saved.at(-1)
    const late = peer()
    const joinStart = performance.now()
    relay.receive(late, hello('cat'))
    const joinMs = performance.now() - joinStart
    const welcome = JSON.parse(late.last) as { ops: unknown[] }
    relay.close()
    // Read after the relay let go of the log. The join above logged nothing, so the log is as the run left it.
    const log = stores.open(DOC, algorithm)
    const tailBytes = log.bytesFrom(last?.seq ?? 0)
    log.close()
    return { ms, joinMs, welcomeChars: late.last.length, welcomeOps: welcome.ops.length, snapshots, snapshotBytes: last === undefined ? 0 : snapshotBytes(last), tailBytes }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** The run with the median time of `rounds`. */
const median = (once: () => Result): Result => Array.from({ length: rounds }, once).sort((x, y) => x.ms - y.ms)[rounds >> 1]!

const cell = (value: number): string => value.toLocaleString('en-US', { maximumFractionDigits: 0 }).padStart(12)

console.log(`Relay, ${BATCH} ops per frame, file store, median of ${rounds}`)
console.log(`${'ops'.padStart(8)} ${'ms'.padStart(12)} ${'ops per s'.padStart(12)} ${'no snapshots'.padStart(12)} ${'join ms'.padStart(12)} ${'welcome KB'.padStart(12)} ${'ops in it'.padStart(12)}`)
for (const size of sizes) {
  const { ops, algorithm } = makeOps(size)
  const usual = median(() => run(ops, algorithm, {}))
  const bare = median(() => run(ops, algorithm, { snapshotEvery: Number.MAX_SAFE_INTEGER }))
  console.log(
    `${String(size).padStart(8)} ${cell(usual.ms)} ${cell((size / usual.ms) * 1000)} ${cell(bare.ms)} ${cell(usual.joinMs)} ${cell(usual.welcomeChars / 1024)} ${cell(usual.welcomeOps)}`,
  )
}

if (factors.length > 0) {
  const workloads = [
    { name: `paste, ${Math.max(...sizes).toLocaleString('en-US')} ops`, ...makeOps(Math.max(...sizes)) },
    { name: 'automerge-paper, 259,778 ops', ...traceOps() },
  ]
  console.log(`\nBy snapshot rule, median of ${rounds}. "log after" is the log after the last snapshot when the run ended.`)
  console.log(`${'workload'.padEnd(30)} ${'rule'.padStart(12)} ${'ms'.padStart(12)} ${'ops per s'.padStart(12)} ${'snapshots'.padStart(12)} ${'snapshot KB'.padStart(12)} ${'log after KB'.padStart(12)}`)
  for (const { name, ops, algorithm } of workloads) {
    const bare = median(() => run(ops, algorithm, { snapshotEvery: Number.MAX_SAFE_INTEGER }))
    console.log(`${name.padEnd(30)} ${'no snapshots'.padStart(12)} ${cell(bare.ms)} ${cell((ops.length / bare.ms) * 1000)} ${cell(0)} ${cell(0)} ${cell(bare.tailBytes / 1024)}`)
    const rules: Array<{ label: string; options: RelayOptions }> = [{ label: 'by ops', options: {} }, ...factors.map((k) => ({ label: `bytes, k=${k}`, options: { snapshotTailFactor: k } }))]
    for (const { label, options } of rules) {
      const r = median(() => run(ops, algorithm, options))
      console.log(`${name.padEnd(30)} ${label.padStart(12)} ${cell(r.ms)} ${cell((ops.length / r.ms) * 1000)} ${cell(r.snapshots)} ${cell(r.snapshotBytes / 1024)} ${cell(r.tailBytes / 1024)}`)
    }
  }
}
