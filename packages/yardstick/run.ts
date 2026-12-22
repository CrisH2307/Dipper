// Dipper next to Yjs and Loro: the same traces, the same machine, one edit at a time.
// Usage (needs --expose-gc for the memory numbers):
//   node --expose-gc packages/yardstick/run.ts                         automerge-paper and friendsforever
//   node --expose-gc packages/yardstick/run.ts --trace friendsforever --libs dipper,yjs
//   node --expose-gc packages/yardstick/run.ts --warmup 1 --runs 3     a quick look
// Prints markdown tables. Exits with 0 only when every library ends each trace with the text the trace records.
// README.md in this folder says what each number means.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { gzipSync } from 'node:zlib'
import { loadConcurrentTrace, loadSequentialTrace } from '../core/bench/trace.ts'
import type { ConcurrentTrace, Patch } from '../core/bench/trace.ts'
import { LIBRARIES } from './libraries.ts'
import type { Library, Replica } from './libraries.ts'

const { values } = parseArgs({
  options: {
    trace: { type: 'string', default: 'automerge-paper,friendsforever' },
    libs: { type: 'string', default: 'dipper,dipper-log,yjs,loro' },
    // The plan of packages/core/bench/replay.ts: 3 runs to warm up, then 10 that count.
    warmup: { type: 'string', default: '3' },
    runs: { type: 'string', default: '10' },
    // Set by this script when it starts itself for one measurement in a fresh process.
    child: { type: 'string' },
    lib: { type: 'string' },
    saved: { type: 'string' },
  },
})

const collect = globalThis.gc
if (collect === undefined) throw new Error('run with node --expose-gc, the memory numbers need a forced collection')

const CONCURRENT = new Set(['friendsforever'])
const WARMUP = Number(values.warmup)
const RUNS = Number(values.runs)

/** A trace as the measurements need it. */
interface Workload {
  readonly name: string
  readonly endContent: string
  /** Transactions of the trace. Each one is one edit, in every library. */
  readonly edits: number
  /** Characters inserted plus characters deleted, over all edits. */
  readonly characters: number
  /** Replay the whole trace. With `onUpdate`, it is told the size of what each edit sends to a peer. */
  readonly replay: (lib: Library, onUpdate?: (bytes: number) => void) => Replica
}

const charactersOf = (txns: ReadonlyArray<{ readonly patches: readonly Patch[] }>): number => {
  let n = 0
  for (const txn of txns) {
    for (const [, del, ins] of txn.patches) {
      // Yjs and Loro count positions in UTF-16 units, Dipper in code points. They agree while no character needs two units.
      if (/[\u{10000}-\u{10FFFF}]/u.test(ins)) throw new Error('the trace holds a character above U+FFFF')
      n += del + ins.length
    }
  }
  return n
}

/**
 * Replay a concurrent trace with one document per agent, as `replayConcurrent` in packages/core/bench/trace.ts does
 * for Dipper alone: before an agent's transaction, its document takes in exactly the transactions of the others
 * that the transaction's parents have seen. Documents talk only through what each library sends to a peer.
 */
const replayConcurrent = (lib: Library, trace: ConcurrentTrace, onUpdate?: (bytes: number) => void): Replica => {
  const agents = Array.from({ length: trace.numAgents }, (_, a) => a)
  // made[a][k]: what agent a sent for its k-th transaction. seen[a][b]: how many transactions of b agent a holds.
  const made: Uint8Array[][][] = agents.map(() => [])
  const seen = agents.map(() => agents.map(() => 0))
  let editing = -1
  let current: Uint8Array[] = []
  const replicas = agents.map((a) =>
    lib.make(a, (update) => {
      // Yjs also reports updates that came from a peer. Only an agent's own edit is something to send.
      if (editing === a) current.push(update)
    }),
  )
  const sync = (a: number, upTo: readonly number[], why: string): void => {
    for (const b of agents) {
      if (b === a) {
        if (upTo[b] !== made[a]!.length) throw new Error(`${why}: agent ${a} did not see all of its own edits`)
        continue
      }
      if (upTo[b]! < seen[a]![b]!) throw new Error(`${why}: agent ${a} would have to forget edits of agent ${b}`)
      for (let k = seen[a]![b]!; k < upTo[b]!; k++) for (const update of made[b]![k]!) replicas[a]!.receive(update)
      seen[a]![b] = upTo[b]!
    }
  }
  const versions: number[][] = []
  trace.txns.forEach((txn, i) => {
    const version = agents.map((b) => Math.max(0, ...txn.parents.map((p) => versions[p]![b]!)))
    const a = txn.agent
    sync(a, version, `transaction ${i}`)
    editing = a
    current = []
    replicas[a]!.edit(txn.patches)
    editing = -1
    if (onUpdate !== undefined) onUpdate(current.reduce((sum, update) => sum + update.byteLength, 0))
    made[a]!.push(current)
    version[a] = made[a]!.length
    versions.push(version)
  })
  const all = agents.map((b) => made[b]!.length)
  for (const a of agents) sync(a, all, 'final merge')
  for (const [a, replica] of replicas.entries()) {
    if (replica.text() !== trace.endContent) throw new Error(`${lib.name}: agent ${a} does not end with the text of the trace`)
  }
  return replicas[0]!
}

const workload = (name: string): Workload => {
  if (CONCURRENT.has(name)) {
    const trace = loadConcurrentTrace(name)
    return {
      name,
      endContent: trace.endContent,
      edits: trace.txns.length,
      characters: charactersOf(trace.txns),
      replay: (lib, onUpdate) => replayConcurrent(lib, trace, onUpdate),
    }
  }
  const trace = loadSequentialTrace(name)
  return {
    name,
    endContent: trace.endContent,
    edits: trace.txns.length,
    characters: charactersOf(trace.txns),
    replay: (lib, onUpdate) => {
      // With nobody listening, a library does not have to build what it would send. That is the plain "apply" time.
      const replica = lib.make(0, onUpdate === undefined ? undefined : (update) => onUpdate(update.byteLength))
      for (const txn of trace.txns) replica.edit(txn.patches)
      return replica
    },
  }
}

interface Stat {
  readonly median: number
  readonly min: number
  readonly max: number
  readonly runs: number
}

/** Time `run` over the warm up and the measured runs. `run` returns its own duration. */
const time = (what: string, run: () => number): Stat => {
  for (let i = 0; i < WARMUP; i++) run()
  const samples: number[] = []
  while (samples.length < RUNS) samples.push(run())
  const sorted = [...samples].sort((x, y) => x - y)
  const mid = sorted.length >> 1
  const median = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
  console.error(`    ${what}: median ${median.toFixed(1)} ms over ${sorted.length} runs`)
  return { median, min: sorted[0]!, max: sorted.at(-1)!, runs: sorted.length }
}

const sha = (text: string): string => createHash('sha256').update(text).digest('hex')

interface Timed {
  readonly apply: Stat | null
  readonly load: Stat
  readonly savedBytes: number
  readonly gzipBytes: number
  /** Bytes sent to a peer, summed over all edits. */
  readonly sentBytes: number
  readonly textHash: string
}

interface Memory {
  readonly heap: number
  readonly resident: number
}

const memoryNow = (): { heap: number; resident: number } => {
  for (let i = 0; i < 3; i++) collect()
  const usage = process.memoryUsage()
  return { heap: usage.heapUsed, resident: usage.rss }
}

// One measurement in this process. The parent starts a fresh process for each, so that no library runs in a
// process that another library has already filled, and resident memory starts from the same point every time.
const child = (mode: string, libName: string, traceName: string, savedPath: string): Timed | Memory => {
  const lib = LIBRARIES[libName]
  if (lib === undefined) throw new Error(`unknown library ${libName}`)
  const work = workload(traceName)
  const check = (replica: Replica, when: string): void => {
    if (replica.text() !== work.endContent) throw new Error(`${lib.name}, ${work.name}: wrong text ${when}`)
  }

  if (mode === 'time') {
    // The op log entry differs from Dipper only in what it saves, so its edits are not timed a second time.
    const apply =
      libName === 'dipper-log'
        ? null
        : time('apply all edits', () => {
            const start = performance.now()
            const replica = work.replay(lib)
            const ms = performance.now() - start
            check(replica, 'after the edits')
            return ms
          })
    let sentBytes = 0
    const replica = work.replay(lib, (bytes) => (sentBytes += bytes))
    check(replica, 'after the edits')
    const saved = replica.save()
    writeFileSync(savedPath, saved)
    const load = time('load', () => {
      const start = performance.now()
      const loaded = lib.load(saved)
      // A loaded document is usable when it can show its text. Loro reads a snapshot lazily, so the text is asked for.
      const text = loaded.text()
      const ms = performance.now() - start
      if (text !== work.endContent) throw new Error(`${lib.name}, ${work.name}: wrong text after load`)
      return ms
    })
    return { apply, load, savedBytes: saved.byteLength, gzipBytes: gzipSync(saved).byteLength, sentBytes, textHash: sha(replica.text()) }
  }

  if (mode === 'memory-loaded') {
    const saved = readFileSync(savedPath)
    const before = memoryNow()
    const replica = lib.load(saved)
    check(replica, 'after load')
    const after = memoryNow()
    // Read after the measurement, so the document is alive while it is measured.
    if (replica.text().length !== work.endContent.length) throw new Error('the document changed')
    return { heap: after.heap - before.heap, resident: after.resident - before.resident }
  }

  if (mode === 'memory-edited') {
    const before = memoryNow()
    const replica = work.replay(lib)
    check(replica, 'after the edits')
    const after = memoryNow()
    if (replica.text().length !== work.endContent.length) throw new Error('the document changed')
    return { heap: after.heap - before.heap, resident: after.resident - before.resident }
  }

  throw new Error(`unknown mode ${mode}`)
}

if (values.child !== undefined) {
  if (values.lib === undefined || values.saved === undefined) throw new Error('--child needs --lib and --saved')
  console.log(JSON.stringify(child(values.child, values.lib, values.trace, values.saved)))
  process.exit(0)
}

// From here on: the parent. It starts the children and prints the tables.

const SELF = fileURLToPath(import.meta.url)

const measure = <T>(mode: string, lib: string, trace: string, saved: string): T => {
  const args = ['--expose-gc', SELF, '--child', mode, '--lib', lib, '--trace', trace, '--saved', saved, '--warmup', String(WARMUP), '--runs', String(RUNS)]
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 1 << 20 })
  if (result.status !== 0) throw new Error(`${lib}, ${trace}, ${mode}: the measurement failed`)
  return JSON.parse(result.stdout) as T
}

const count = (n: number): string => Math.round(n).toLocaleString('en-US')
const ms = (stat: Stat | null): string => (stat === null ? 'as Dipper' : `${stat.median.toFixed(1)} ms (${stat.min.toFixed(1)} to ${stat.max.toFixed(1)})`)
const mb = (bytes: number | undefined): string => (bytes === undefined ? 'as Dipper' : `${(bytes / 1e6).toFixed(2)} MB`)
const times = (value: number, best: number): string => `${(value / best).toFixed(1)}x`

const libNames = values.libs.split(',')
for (const name of libNames) if (LIBRARIES[name] === undefined) throw new Error(`unknown library ${name}`)
const libs = libNames.map((name) => LIBRARIES[name]!)

const cpu = os.cpus()[0]?.model ?? 'unknown CPU'
console.log(`Machine: \`${cpu}\`, ${os.cpus().length} cores, ${(os.totalmem() / 2 ** 30).toFixed(1)} GiB RAM, ${os.type()} ${os.release()} ${os.arch()}.`)
console.log(`Node ${process.version}. ${libs.filter((lib) => lib.version !== 'this branch').map((lib) => `${lib.name} ${lib.version}`).join(', ')}.`)
console.log(`Plan: ${WARMUP} runs to warm up, then ${RUNS} measured. Times are the median, with the fastest and the slowest in brackets.`)

const dir = mkdtempSync(join(os.tmpdir(), 'dipper-yardstick-'))
let failed = false
try {
  for (const traceName of values.trace.split(',')) {
    const work = workload(traceName)
    const sequential = !CONCURRENT.has(traceName)
    const timed: Timed[] = []
    const loaded: Memory[] = []
    const edited: Array<Memory | undefined> = []
    for (const [i, lib] of libs.entries()) {
      const name = libNames[i]!
      console.error(`${traceName}, ${lib.name}`)
      const saved = join(dir, `${traceName}-${name}.saved`)
      timed.push(measure<Timed>('time', name, traceName, saved))
      loaded.push(measure<Memory>('memory-loaded', name, traceName, saved))
      // Memory after the edits is taken for one document that made every edit itself. A trace of several agents
      // has no such document, and the op log entry makes the same edits as Dipper.
      edited.push(sequential && name !== 'dipper-log' ? measure<Memory>('memory-edited', name, traceName, saved) : undefined)
    }
    const hashes = new Set(timed.map((t) => t.textHash))
    if (hashes.size !== 1 || !hashes.has(sha(work.endContent))) {
      failed = true
      console.error(`${traceName}: the final texts differ`)
    }

    const row = (label: string, cell: (i: number) => string): string => `| ${label} | ${libs.map((_, i) => cell(i)).join(' | ')} |`
    console.log(`\n### ${traceName}\n`)
    const agents = sequential ? 'One writer.' : 'Several writers: every document also takes in what the others sent.'
    console.log(`${count(work.edits)} edits, ${count(work.characters)} characters typed or deleted, final text ${count(work.endContent.length)} characters. ${agents}\n`)
    console.log(`| | ${libs.map((lib) => lib.name).join(' | ')} |`)
    console.log(`| --- | ${libs.map(() => '---').join(' | ')} |`)
    console.log(row('Apply all edits', (i) => ms(timed[i]!.apply)))
    console.log(row('Saved form', (i) => libs[i]!.savedForm))
    console.log(row('Load from the saved form', (i) => ms(timed[i]!.load)))
    console.log(row('Saved size', (i) => `${count(timed[i]!.savedBytes)} bytes`))
    console.log(row('Saved size after gzip', (i) => `${count(timed[i]!.gzipBytes)} bytes`))
    console.log(row('Sent to a peer, per edit', (i) => (libNames[i] === 'dipper-log' ? 'as Dipper' : `${(timed[i]!.sentBytes / work.edits).toFixed(1)} bytes`)))
    // In both default traces every edit is one character, and this row would repeat the one above.
    if (work.characters !== work.edits) {
      console.log(row('Sent to a peer, per character', (i) => (libNames[i] === 'dipper-log' ? 'as Dipper' : `${(timed[i]!.sentBytes / work.characters).toFixed(1)} bytes`)))
    }
    const heap = (i: number, memory: Memory | undefined): string => (memory !== undefined && !libs[i]!.inHeap ? `${mb(memory.heap)}, data is outside the heap` : mb(memory?.heap))
    console.log(row('Heap after load, after GC', (i) => heap(i, loaded[i])))
    console.log(row('Resident memory after load', (i) => mb(loaded[i]!.resident)))
    if (sequential) {
      console.log(row('Heap after all edits, after GC', (i) => heap(i, edited[i])))
      console.log(row('Resident memory after all edits', (i) => mb(edited[i]?.resident)))
    }

    // Where Dipper stands against the best of the others, for the two numbers brief B8 is about. Resident memory
    // gets no such line: for the small documents of the libraries it moves too much from run to run.
    const d = libNames.indexOf('dipper')
    const others = libNames.map((name, i) => (name.startsWith('dipper') ? -1 : i)).filter((i) => i >= 0)
    if (d >= 0 && others.length > 0) {
      const best = (among: readonly number[], value: (i: number) => number): number => among.reduce((a, b) => (value(a) <= value(b) ? a : b))
      const wire = best(others, (i) => timed[i]!.sentBytes)
      console.log(`\nSent to a peer: Dipper sends ${times(timed[d]!.sentBytes, timed[wire]!.sentBytes)} the bytes of ${libs[wire]!.name}, the smallest here.`)
      if (sequential) {
        const inHeap = others.filter((i) => libs[i]!.inHeap)
        if (inHeap.length > 0) {
          const h = best(inHeap, (i) => edited[i]!.heap)
          console.log(`Heap after all edits: Dipper holds ${times(edited[d]!.heap, edited[h]!.heap)} the heap of ${libs[h]!.name}, the smallest of the libraries that keep their data in the heap.`)
        }
      }
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}

if (failed) {
  console.error('FAILED: not every library ended with the text of the trace')
  process.exit(1)
}
