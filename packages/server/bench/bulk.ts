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
 * Then it runs each paste and the automerge-paper trace twice, with the log
 * never cut and with the cut the relay makes by default, and prints what is
 * on disk afterwards and how long a new relay takes to open the document
 * (docs/BENCHMARKS.md, "The cut").
 *
 * With --factors it also runs the largest paste and the automerge-paper trace
 * under today's snapshot rule and under the rule by bytes, once for each
 * factor, and prints how many snapshots were taken and how the log after the
 * last one compares with it (docs/BENCHMARKS.md, "Snapshot by bytes").
 *
 * With --edits it also sends the automerge-paper trace one edit per frame, as
 * its writer typed it, and prints how many bytes per op the log and the
 * archive take on disk (docs/BENCHMARKS.md, "Measured: the log on disk").
 * Every frame is synced to disk by itself, so this takes about a minute.
 */
import { mkdtempSync, rmSync, statSync } from 'node:fs'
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
const perEdit = process.argv.includes('--edits')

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
const median = <T extends { readonly ms: number }>(once: () => T): T => Array.from({ length: rounds }, once).sort((x, y) => x.ms - y.ms)[rounds >> 1]!

interface Stored {
  readonly ms: number
  /** Bytes of each file when the run ended, with the sender still connected. */
  readonly log: number
  readonly snapshot: number
  readonly base: number
  readonly archive: number
  /** Time for a new relay to open the document from these files, for a client that lacks nothing. Median of three. */
  readonly openMs: number
}

/** Log `ops` as `run` does, then look at the files and time a new relay opening them. */
const store = (ops: readonly Op[], algorithm: string, options: RelayOptions): Stored => {
  const dir = mkdtempSync(join(tmpdir(), 'dipper-bench-'))
  try {
    const relay = new Relay(new FileStores(dir), options)
    const hello = (agent: string, version: Record<string, number>): string => encode({ v: PROTOCOL_VERSION, algorithm, t: 'hello', doc: DOC, agent, version })
    const sender = peer()
    relay.receive(sender, hello('ann', {}))
    const frames: string[] = []
    for (let i = 0; i < ops.length; i += BATCH) frames.push(encode({ v: PROTOCOL_VERSION, algorithm, t: 'ops', ops: ops.slice(i, i + BATCH) }))
    const start = performance.now()
    for (const frame of frames) relay.receive(sender, frame)
    const ms = performance.now() - start
    const { version } = JSON.parse(sender.last) as { version: Record<string, number> }
    // Closed with the sender in the document, so no snapshot is taken on the way out: the files are as the run left them.
    relay.close()
    const bytes = (name: string): number => statSync(join(dir, `${DOC}.${name}`), { throwIfNoEntry: false })?.size ?? 0
    const sizes = { log: bytes('jsonl'), snapshot: bytes('snapshot.json'), base: bytes('base.json'), archive: bytes('archive.jsonl') }
    const opens = Array.from({ length: 3 }, () => {
      const openStart = performance.now()
      const again = new Relay(new FileStores(dir), options)
      const reader = peer()
      // A client that holds every op: the welcome carries nothing, so the time is the opening alone.
      again.receive(reader, hello('bob', version))
      const openMs = performance.now() - openStart
      if (!reader.last.includes('"t":"welcome"')) throw new Error('the relay did not open the document')
      again.close()
      return openMs
    }).sort((x, y) => x - y)
    return { ms, ...sizes, openMs: opens[1]! }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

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

{
  const workloads = [...sizes.map((size) => ({ name: `paste, ${size.toLocaleString('en-US')} ops`, ...makeOps(size) })), { name: 'automerge-paper, 259,778 ops', ...traceOps() }]
  console.log(`\nThe cut, median of ${rounds}. Sizes are what is on disk when the run ends. "read on open" is the log, the snapshot and the base.`)
  console.log(`${'workload'.padEnd(30)} ${'log'.padStart(8)} ${'ms'.padStart(12)} ${'log KB'.padStart(12)} ${'snapshot KB'.padStart(12)} ${'base KB'.padStart(12)} ${'read on open'.padStart(12)} ${'archive KB'.padStart(12)} ${'open ms'.padStart(12)}`)
  for (const { name, ops, algorithm } of workloads) {
    for (const { label, options } of [
      { label: 'whole', options: { cutLog: false } },
      { label: 'cut', options: {} },
    ]) {
      const r = median(() => store(ops, algorithm, options))
      const kb = (bytes: number): string => cell(bytes / 1024)
      console.log(`${name.padEnd(30)} ${label.padStart(8)} ${cell(r.ms)} ${kb(r.log)} ${kb(r.snapshot)} ${kb(r.base)} ${kb(r.log + r.snapshot + r.base)} ${kb(r.archive)} ${cell(r.openMs)}`)
    }
  }
}

if (perEdit) {
  // A replica name as long as the ones a page makes, because the name is in every line.
  const agent = 'd1bbe5c0a9f2'
  const doc = new Doc(agent)
  const edits: Op[][] = []
  for (const txn of loadSequentialTrace('automerge-paper').txns) {
    for (const [pos, del, ins] of txn.patches) {
      if (del > 0) edits.push(doc.delete(pos, del))
      if (ins !== '') edits.push(doc.insert(pos, ins))
    }
  }
  const total = edits.reduce((sum, ops) => sum + ops.length, 0)
  const algorithm = doc.algorithm
  console.log(`\nThe log on disk: automerge-paper sent one edit per frame, ${edits.length.toLocaleString('en-US')} frames, ${total.toLocaleString('en-US')} ops. One run each.`)
  console.log(`${'log'.padStart(8)} ${'ms'.padStart(12)} ${'log KB'.padStart(12)} ${'archive KB'.padStart(12)} ${'bytes per op'.padStart(12)}`)
  for (const { label, options } of [
    { label: 'whole', options: { cutLog: false } },
    { label: 'cut', options: {} },
  ]) {
    const dir = mkdtempSync(join(tmpdir(), 'dipper-bench-'))
    try {
      const relay = new Relay(new FileStores(dir), options)
      const sender = peer()
      relay.receive(sender, encode({ v: PROTOCOL_VERSION, algorithm, t: 'hello', doc: DOC, agent, version: {} }))
      const frames = edits.map((ops) => encode({ v: PROTOCOL_VERSION, algorithm, t: 'ops', ops }))
      const start = performance.now()
      for (const frame of frames) relay.receive(sender, frame)
      const ms = performance.now() - start
      if (sender.frames !== frames.length + 1) throw new Error('the relay did not take every edit')
      relay.close()
      const bytes = (name: string): number => statSync(join(dir, `${DOC}.${name}`), { throwIfNoEntry: false })?.size ?? 0
      const [log, archive] = [bytes('jsonl'), bytes('archive.jsonl')]
      console.log(`${label.padStart(8)} ${cell(ms)} ${cell(log / 1024)} ${cell(archive / 1024)} ${((log + archive) / total).toFixed(1).padStart(12)}`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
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
