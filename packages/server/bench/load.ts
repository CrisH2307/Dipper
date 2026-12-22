/**
 * Load test: how long an edit takes to reach the others, and what the relay
 * spends, with 10, 50 and 100 people in one document (NFR23).
 *
 * Two processes on one machine. This one holds every client: a real `Doc`,
 * `SyncClient` and offline queue each, on the platform WebSocket. It starts a
 * second process that runs the real relay (`startServer`) on a temporary data
 * folder, unchanged, and only adds what cannot be read from outside: its CPU
 * time and its event loop delay.
 *
 * Cases:
 *   10, 50, 100   one tenth of the clients type 5 characters a second at their own caret,
 *                 spread over the text. Every client moves its caret once a second.
 *   worst         100 clients, all typing, all carets put at one place at the start.
 *
 * A typing client also sends its caret with every character, as the page does.
 *
 * Both clocks are one clock: the sender notes when it made an op, each other
 * client notes when its `Doc` applied it. After the measured time the typing
 * stops and the script waits until every client holds every op, however far
 * behind this process is. It exits 0 only if every client of every case then
 * has the same text and every op was timed at every other client, so it is
 * also a convergence test under load. It asserts no delay limit, since that
 * depends on the machine.
 *
 * In the worst case every client receives what 99 others type, in one
 * process. On a slow machine that process falls behind first, and the delays
 * then measure this script. On a machine with a slow disk sync the relay
 * falls behind first. The report says which of the two it was.
 *
 * Memory sets how long a case can type. Every client is a full copy of the
 * document in this one process, and an op lists one parent for each person
 * who typed at the same moment, so with 100 typing one op costs about 5 KB in
 * each of the 100 copies. A case types only as long as that fits in half of
 * Node's heap limit: the worst case a few seconds, the others the full time.
 * A case that still passes 85% of the limit is stopped with a clear message.
 *
 *   node packages/server/bench/load.ts [--cases 10,50,100,worst] [--seconds 60] [--warmup 10] [--settle 600]
 */
import { fork } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import os, { tmpdir } from 'node:os'
import { join } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import type { IntervalHistogram } from 'node:perf_hooks'
import { parseArgs } from 'node:util'
import { getHeapStatistics } from 'node:v8'
import { Doc, mulberry32, randInt } from '@dipper/core'
import type { Id } from '@dipper/core'
import { MemoryQueueStorage, OfflineQueue } from '../../client/src/offline-queue.ts'
import { SyncClient, platformSocket } from '../../client/src/sync.ts'
import type { SocketFactory } from '../../client/src/sync.ts'
import { startServer } from '../src/server.ts'

const DOC = 'load'
const TYPE_EVERY_MS = 200
const CARET_EVERY_MS = 1000
const SEED_TEXT = 2000
/** The timer the event loop delay is measured with. The histogram holds the delay on top of it. */
const LOOP_RESOLUTION_MS = 10
/** Heap one copy of the document needs for one op, measured: about 460 bytes, and about 48 more for each parent the op lists. */
const OP_HEAP_BYTES = 460
const PARENT_HEAP_BYTES = 48
/** The share of Node's heap limit that the ops of one case may fill. The rest is for the starting text, frames on their way and garbage. */
const HEAP_SHARE = 0.5
/** A case is stopped when the heap in use passes this share of the limit. Node would abort the process soon after. */
const HEAP_STOP = 0.85
const MB = 1024 * 1024

// ----- the relay process -----

interface LoopStats {
  readonly meanMs: number
  readonly p99Ms: number
  readonly maxMs: number
}

type ToRelay = { readonly t: 'start' } | { readonly t: 'stop' } | { readonly t: 'memory' } | { readonly t: 'close' }
type FromRelay =
  | { readonly t: 'ready'; readonly port: number }
  | { readonly t: 'stats'; readonly cpuMs: number; readonly loop: LoopStats; readonly windowMs: number }
  | { readonly t: 'memory'; readonly peakBytes: number; readonly cpuMs: number; readonly upMs: number }
  | { readonly t: 'error'; readonly message: string }

const loopStats = (histogram: IntervalHistogram): LoopStats => ({
  meanMs: histogram.mean / 1e6,
  p99Ms: histogram.percentile(99) / 1e6,
  maxMs: histogram.max / 1e6,
})

/** Runs in the child: the real relay, plus answers to `start` and `stop` with what it spent in between. */
const runRelay = async (dataDir: string): Promise<void> => {
  const send = (message: FromRelay): void => void process.send!(message)
  const server = await startServer({ port: 0, dataDir, onError: (error) => send({ t: 'error', message: String(error) }) })
  const loop = monitorEventLoopDelay({ resolution: LOOP_RESOLUTION_MS })
  loop.enable()
  let cpu = process.cpuUsage()
  let startedAt = performance.now()
  process.on('message', (message: ToRelay) => {
    if (message.t === 'start') {
      loop.reset()
      cpu = process.cpuUsage()
      startedAt = performance.now()
    } else if (message.t === 'stop') {
      const used = process.cpuUsage(cpu)
      // `windowMs` is the time between the two requests as the relay saw them. A relay that is too busy
      // to read its requests sees them late, and the asker can tell from this number.
      send({ t: 'stats', cpuMs: (used.user + used.system) / 1000, loop: loopStats(loop), windowMs: performance.now() - startedAt })
    } else if (message.t === 'memory') {
      // The most memory the process has held since it started (Node gives it in kilobytes), and its CPU time since then.
      const used = process.cpuUsage()
      send({ t: 'memory', peakBytes: process.resourceUsage().maxRSS * 1024, cpuMs: (used.user + used.system) / 1000, upMs: performance.now() })
    } else {
      void server.close().then(() => process.exit(0))
    }
  })
  send({ t: 'ready', port: server.port })
}

/** The parent's handle on the relay process. */
class RelayProcess {
  private readonly child: ChildProcess
  private waiting: ((message: FromRelay) => void) | null = null
  readonly errors: string[] = []
  port = 0
  /** How the relay process ended, if it ended without being asked to. */
  ended: string | null = null
  private closing = false

  private constructor(child: ChildProcess) {
    this.child = child
    child.on('exit', (code, signal) => {
      if (!this.closing) this.ended = signal ?? `code ${code}`
    })
    child.on('message', (message: FromRelay) => {
      if (message.t === 'error') {
        this.errors.push(message.message)
        return
      }
      const waiting = this.waiting
      this.waiting = null
      waiting?.(message)
    })
  }

  static async start(dataDir: string): Promise<RelayProcess> {
    const relay = new RelayProcess(fork(import.meta.filename, ['--relay', dataDir]))
    const ready = await relay.next()
    if (ready.t !== 'ready') throw new Error('the relay process did not start')
    relay.port = ready.port
    return relay
  }

  private next(): Promise<FromRelay> {
    return new Promise((resolve, reject) => {
      this.waiting = resolve
      this.child.once('exit', (code) => reject(new Error(`the relay process ended with code ${code}`)))
    })
  }

  startWindow(): void {
    this.child.send({ t: 'start' } satisfies ToRelay)
  }

  async stopWindow(): Promise<{ cpuMs: number; loop: LoopStats; windowMs: number }> {
    const answer = this.next()
    this.child.send({ t: 'stop' } satisfies ToRelay)
    const stats = await answer
    if (stats.t !== 'stats') throw new Error('the relay process sent no stats')
    return stats
  }

  /** What the relay process used from its start until now. */
  async whole(): Promise<{ peakBytes: number; cpuMs: number; upMs: number }> {
    const answer = this.next()
    this.child.send({ t: 'memory' } satisfies ToRelay)
    const memory = await answer
    if (memory.t !== 'memory') throw new Error('the relay process sent no memory figure')
    return memory
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      this.closing = true
      this.child.removeAllListeners('exit')
      if (this.ended !== null) return resolve()
      this.child.once('exit', () => resolve())
      this.child.send({ t: 'close' } satisfies ToRelay)
    })
  }
}

// ----- measuring -----

/** Delays in steps of 0.1 ms up to 60 s. A case can make millions of samples, so they are counted, not kept. */
class Delays {
  private readonly buckets = new Uint32Array(600_001)
  count = 0
  max = 0

  add(ms: number): void {
    this.buckets[Math.min(this.buckets.length - 1, Math.max(0, Math.round(ms * 10)))]!++
    this.count++
    if (ms > this.max) this.max = ms
  }

  percentile(p: number): number {
    if (this.count === 0) return Number.NaN
    const rank = Math.ceil((p / 100) * this.count)
    let seen = 0
    for (let i = 0; i < this.buckets.length; i++) {
      seen += this.buckets[i]!
      if (seen >= rank) return i / 10
    }
    return this.max
  }
}

const folderBytes = (dir: string): number => {
  let bytes = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    bytes += entry.isDirectory() ? folderBytes(path) : statSync(path).size
  }
  return bytes
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (what: string, ok: () => boolean, limitMs = 60_000): Promise<void> => {
  if (!(await reached(ok, limitMs))) throw new Error(`timed out waiting for ${what}`)
}

/** True once `ok` holds, false when it still does not after `limitMs`. */
const reached = async (ok: () => boolean, limitMs: number): Promise<boolean> => {
  const deadline = performance.now() + limitMs
  while (!ok()) {
    if (performance.now() > deadline) return false
    await sleep(10)
  }
  return true
}

// ----- one case -----

interface Case {
  readonly name: string
  readonly clients: number
  readonly typists: number
  /** True: every typist starts at the same place. False: typists start spread over the text. */
  readonly onePlace: boolean
}

/** How long one case types. Shorter than asked when the case would not fit in memory. */
interface Plan {
  readonly warmup: number
  readonly seconds: number
  readonly shortened: boolean
}

/**
 * The longest a case can type before its ops fill `HEAP_SHARE` of the heap limit.
 * An op lists at most one parent for each person who types, and every client keeps every op.
 */
const planFor = (test: Case, seconds: number, warmup: number): Plan => {
  const opsPerSecond = test.typists * (1000 / TYPE_EVERY_MS)
  const bytesPerSecond = opsPerSecond * test.clients * (OP_HEAP_BYTES + PARENT_HEAP_BYTES * test.typists)
  const fits = (HEAP_SHARE * getHeapStatistics().heap_size_limit) / bytesPerSecond
  if (fits >= warmup + seconds) return { warmup, seconds, shortened: false }
  const shortWarmup = Math.min(warmup, Math.max(1, Math.round(fits / 4)))
  return { warmup: shortWarmup, seconds: Math.max(1, Math.floor(fits - shortWarmup)), shortened: true }
}

interface Result {
  readonly name: string
  readonly warmup: number
  readonly seconds: number
  readonly shortened: boolean
  readonly clients: number
  readonly typists: number
  readonly opsIn: number
  readonly delivered: number
  readonly expected: number
  readonly p50: number
  readonly p95: number
  readonly max: number
  readonly framesOut: number
  readonly opsFramesOut: number
  readonly relayCpuMs: number
  readonly relayLoop: LoopStats
  readonly clientLoop: LoopStats
  readonly logBytes: number
  /** Every client held every op before the wait ran out. */
  readonly settled: boolean
  /** Seconds from the end of typing until every client held every op. */
  readonly catchUpSeconds: number
  readonly sameText: boolean
  readonly length: number
  readonly relayErrors: number
  /** The most heap this process had in use during the case, garbage included. */
  readonly heapPeakBytes: number
  /** The most memory the relay process held during the case. */
  readonly relayPeakBytes: number
  /**
   * Seconds the relay needed to answer the request for its numbers, when it was too busy to read its
   * requests in time. Its CPU and loop delay for the measured time are then unknown. Null when it answered in time.
   */
  readonly relayLateSeconds: number | null
  /** CPU time and run time of the relay process over the whole case, warm up and catch up included. */
  readonly relayWholeCpuMs: number
  readonly relayWholeMs: number
}

interface Person {
  readonly doc: Doc
  readonly sync: SyncClient
  readonly queue: OfflineQueue
  /** The caret, as the ID of the character to its left. */
  caret: Id | null
}

const runCase = async (test: Case, plan: Plan, settle: number): Promise<Result> => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dipper-load-'))
  const relay = await RelayProcess.start(dataDir)
  const heapLimit = getHeapStatistics().heap_size_limit
  let heapPeakBytes = 0
  // Called while the case waits. It ends the case with a reason, before Node would abort without one.
  const check = (): void => {
    const used = getHeapStatistics().used_heap_size
    if (used > heapPeakBytes) heapPeakBytes = used
    if (used > HEAP_STOP * heapLimit) {
      throw new Error(
        `stopped with ${Math.round(used / MB)} MB of this program's ${Math.round(heapLimit / MB)} MB heap limit in use. That is this script, which holds ${test.clients} copies of the document in one process, not the relay. No edit is known to be lost. Use fewer --seconds, or give Node more memory with NODE_OPTIONS=--max-old-space-size=<MB>`,
      )
    }
    if (relay.ended !== null) throw new Error(`the relay process ended by itself (${relay.ended})`)
  }
  // Waits for an answer of the relay and keeps checking meanwhile. A busy relay can take long to answer.
  const guarded = async <T>(answer: Promise<T>): Promise<T> => {
    let done = false
    const settled = answer.finally(() => {
      done = true
    })
    settled.catch(() => {})
    while (!done) {
      check()
      await Promise.race([settled.catch(() => {}), sleep(100)])
    }
    return settled
  }
  const pause = async (ms: number): Promise<void> => {
    const end = performance.now() + ms
    for (;;) {
      check()
      const left = end - performance.now()
      if (left <= 0) return
      await sleep(Math.min(100, left))
    }
  }
  const rand = mulberry32(test.clients * 31 + test.typists)
  const timers: Array<ReturnType<typeof setTimeout>> = []
  const people: Person[] = []
  const delays = new Delays()
  // Send time of each op made in the measured window, by typist and then by seq.
  const sentAt = new Map<string, number[]>()
  let measuring = false
  let frames = 0
  let opsFrames = 0
  let opsIn = 0

  const counted: SocketFactory = (url, handlers) =>
    platformSocket(url, {
      ...handlers,
      message: (data) => {
        if (measuring) {
          frames++
          // The tag is near the start of a frame, so this reads a few dozen characters.
          if (data.startsWith('"t":"ops"', data.indexOf('"t":'))) opsFrames++
        }
        handlers.message(data)
      },
    })

  const addClient = async (index: number): Promise<Person> => {
    const doc = new Doc(`c${String(index).padStart(3, '0')}`)
    const queue = new OfflineQueue(new MemoryQueueStorage())
    await queue.restore(doc)
    const sync = new SyncClient({
      url: `ws://127.0.0.1:${relay.port}`,
      docName: DOC,
      doc,
      createSocket: counted,
      onAcked: (version) => queue.acked(version),
    })
    doc.onChange((change) => {
      if (change.kind !== 'ins' || change.local) return
      const at = sentAt.get(change.op.id.agent)?.[change.op.id.seq]
      if (at !== undefined) delays.add(performance.now() - at)
    })
    sync.start()
    const person: Person = { doc, sync, queue, caret: null }
    people.push(person)
    return person
  }

  try {
    // The first client writes the text everyone starts from.
    const first = await addClient(0)
    await waitFor('the first client to be live', () => first.sync.status === 'live')
    first.doc.insert(0, `${'the quick brown fox jumps over the lazy dog '.repeat(Math.ceil(SEED_TEXT / 44)).slice(0, SEED_TEXT - 1)}\n`)
    await waitFor('the relay to hold the starting text', () => first.sync.pending === 0)
    for (let i = 1; i < test.clients; i++) await addClient(i)
    await waitFor('every client to be live with the starting text', () => people.every((p) => p.sync.status === 'live' && p.doc.length === SEED_TEXT))

    // Typists are spread over the client list. Their carets are spread over the text, or all in the middle.
    const typists = people.filter((_, i) => i % Math.round(test.clients / test.typists) === 0).slice(0, test.typists)
    typists.forEach((person, i) => {
      const pos = test.onePlace ? SEED_TEXT / 2 : Math.floor(((i + 1) * SEED_TEXT) / (typists.length + 1))
      person.caret = person.doc.anchorAt(pos)
      sentAt.set(person.doc.agent, [])
    })

    const type = (person: Person): void => {
      const { doc } = person
      const pos = doc.posOfAnchor(person.caret) ?? doc.length
      const now = performance.now()
      const [op] = doc.insert(pos, String.fromCharCode(97 + randInt(rand, 26)))
      person.caret = op!.id
      person.sync.setPresence({ head: person.caret, anchor: person.caret })
      if (!measuring) return
      sentAt.get(doc.agent)![op!.id.seq] = now
      opsIn++
    }
    const moveCaret = (person: Person): void => {
      const caret = person.doc.anchorAt(randInt(rand, person.doc.length + 1))
      person.sync.setPresence({ head: caret, anchor: caret })
    }
    // Each client starts at its own point of the interval, so the load is even and not in bursts.
    // `run` gets the number of intervals that have passed since it last ran. A timer that fires late
    // would otherwise type less than asked, and a busy machine would quietly test a lighter load.
    let stopped = false
    const every = (ms: number, run: (times: number) => void): void => {
      let due = performance.now() + rand() * ms
      const tick = (): void => {
        if (stopped) return
        // A timer can fire a moment early. Then nothing is due yet, and it is set again.
        const times = Math.floor((performance.now() - due) / ms) + 1
        if (times > 0) {
          due += times * ms
          run(times)
        }
        timers.push(setTimeout(tick, Math.max(1, due - performance.now())))
      }
      timers.push(setTimeout(tick, due - performance.now()))
    }
    const typing = new Set(typists)
    for (const person of typists) {
      every(TYPE_EVERY_MS, (times) => {
        for (let n = 0; n < times; n++) type(person)
      })
    }
    for (const person of people) if (!typing.has(person)) every(CARET_EVERY_MS, () => moveCaret(person))

    await pause(plan.warmup * 1000)
    const clientLoop = monitorEventLoopDelay({ resolution: LOOP_RESOLUTION_MS })
    const bytesBefore = folderBytes(dataDir)
    relay.startWindow()
    const windowStart = performance.now()
    clientLoop.enable()
    measuring = true
    await pause(plan.seconds * 1000)
    measuring = false
    clientLoop.disable()
    const framesOut = frames
    const opsFramesOut = opsFrames
    // The typing stops here, before anything is awaited. A relay that is behind answers late,
    // and clients that typed on meanwhile would put it further behind.
    stopped = true
    for (const timer of timers) clearTimeout(timer)
    // The moment the typing stopped. The catch up time and the wait for the relay count from here.
    const askedAt = performance.now()
    const relayStats = await guarded(relay.stopWindow())
    // The relay sees its two requests as far apart as they were sent, unless it could not read them in time.
    const off = Math.abs(relayStats.windowMs - (askedAt - windowStart))
    const relayLateSeconds = off > Math.max(500, plan.seconds * 100) ? (performance.now() - askedAt) / 1000 : null

    // Everything sent must arrive everywhere before the texts are compared. A process that fell behind
    // while the clients typed needs time for this, and a delivery is timed only when it is applied.
    const total = (doc: Doc): number => Object.values(doc.version()).reduce((sum, seq) => sum + seq, 0)
    const settled = await reached(() => {
      check()
      const want = Math.max(...people.map((p) => total(p.doc)))
      return people.every((p) => p.sync.pending === 0 && p.doc.pendingCount === 0 && total(p.doc) === want)
    }, settle * 1000)
    const catchUpSeconds = (performance.now() - askedAt) / 1000
    const logBytes = folderBytes(dataDir) - bytesBefore
    const whole = await guarded(relay.whole())
    const text = people[0]!.doc.text()
    return {
      name: test.name,
      warmup: plan.warmup,
      seconds: plan.seconds,
      shortened: plan.shortened,
      clients: test.clients,
      typists: typists.length,
      opsIn,
      delivered: delays.count,
      expected: opsIn * (test.clients - 1),
      p50: delays.percentile(50),
      p95: delays.percentile(95),
      max: delays.max,
      framesOut,
      opsFramesOut,
      relayCpuMs: relayStats.cpuMs,
      relayLoop: relayStats.loop,
      clientLoop: loopStats(clientLoop),
      logBytes,
      settled,
      catchUpSeconds,
      sameText: people.every((p) => p.doc.text() === text),
      length: people[0]!.doc.length,
      relayErrors: relay.errors.length,
      heapPeakBytes,
      relayPeakBytes: whole.peakBytes,
      relayLateSeconds,
      relayWholeCpuMs: whole.cpuMs,
      relayWholeMs: whole.upMs,
    }
  } finally {
    for (const timer of timers) clearTimeout(timer)
    for (const person of people) {
      person.sync.stop()
      person.queue.detach()
    }
    await relay.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

// ----- the report -----

const CASES: Record<string, Case> = {
  '10': { name: '10 people, 1 typing', clients: 10, typists: 1, onePlace: false },
  '50': { name: '50 people, 5 typing', clients: 50, typists: 5, onePlace: false },
  '100': { name: '100 people, 10 typing', clients: 100, typists: 10, onePlace: false },
  worst: { name: '100 people, all typing at one place', clients: 100, typists: 100, onePlace: true },
}

const main = async (): Promise<void> => {
  const { values } = parseArgs({
    options: {
      cases: { type: 'string', default: '10,50,100,worst' },
      seconds: { type: 'string', default: '60' },
      warmup: { type: 'string', default: '10' },
      // How long to wait, after the typing stops, for every client to hold every op.
      settle: { type: 'string', default: '600' },
    },
  })
  const seconds = Number(values.seconds)
  const warmup = Number(values.warmup)
  const settle = Number(values.settle)
  const tests = values.cases.split(',').map((key) => {
    const test = CASES[key]
    if (test === undefined) throw new Error(`unknown case ${key}: use ${Object.keys(CASES).join(', ')}`)
    return test
  })

  console.log(`Node ${process.version}, ${os.cpus()[0]?.model ?? 'unknown CPU'}, ${os.cpus().length} cores, ${os.platform()} ${os.release()}`)
  console.log(`Each case: ${warmup} s warm up, then ${seconds} s measured, unless a line below says otherwise. Relay and clients on this one machine.\n`)

  const results: Result[] = []
  const problems: string[] = []
  for (const test of tests) {
    const plan = planFor(test, seconds, warmup)
    process.stderr.write(`running: ${test.name}${plan.shortened ? ` (${plan.warmup} s warm up, ${plan.seconds} s measured)` : ''}\n`)
    try {
      results.push(await runCase(test, plan, settle))
    } catch (error) {
      // The case is reported as failed, and the cases that ran keep their rows.
      problems.push(`${test.name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const ms = (n: number): string => n.toFixed(1)
  const mb = (bytes: number): string => Math.round(bytes / MB).toLocaleString('en-US')
  const perSecond = (n: number, r: Result): string => Math.round(n / r.seconds).toLocaleString('en-US')
  // The histogram records the 10 ms timer plus the delay, so the timer is taken off again.
  const loop = (stats: LoopStats): string => `${ms(Math.max(0, stats.meanMs - LOOP_RESOLUTION_MS))} / ${ms(Math.max(0, stats.p99Ms - LOOP_RESOLUTION_MS))} / ${ms(Math.max(0, stats.maxMs - LOOP_RESOLUTION_MS))}`

  console.log('| Case | Delay p50 | Delay p95 | Delay max | Ops in per s | Frames out per s | Of those, ops frames | Relay CPU | Relay loop delay mean / p99 / max | Client loop delay mean / p99 / max | Log bytes | Catch up | Same text |')
  console.log('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |')
  for (const r of results) {
    const late = r.relayLateSeconds !== null
    const cpu = late ? 'not measured' : `${Math.round(r.relayCpuMs).toLocaleString('en-US')} ms (${Math.round((r.relayCpuMs / (r.seconds * 1000)) * 100)}% of one core)`
    console.log(
      `| ${r.name} | ${ms(r.p50)} ms | ${ms(r.p95)} ms | ${ms(r.max)} ms | ${perSecond(r.opsIn, r)} | ${perSecond(r.framesOut, r)} | ${perSecond(r.opsFramesOut, r)} | ${cpu} | ${late ? 'not measured' : `${loop(r.relayLoop)} ms`} | ${loop(r.clientLoop)} ms | ${r.logBytes.toLocaleString('en-US')} | ${r.settled ? `${ms(r.catchUpSeconds)} s` : `not in ${settle} s`} | ${r.sameText ? 'yes' : 'NO'} |`,
    )
  }
  console.log('')
  for (const r of results) {
    console.log(`${r.name}: ${r.opsIn} ops typed, ${r.delivered} of ${r.expected} deliveries timed, text of ${r.length} characters, ${r.relayErrors} relay errors, memory at most ${mb(r.heapPeakBytes)} MB in this program and ${mb(r.relayPeakBytes)} MB in the relay`)
  }

  // A case that would not fit in memory typed for a shorter time.
  for (const r of results) {
    if (!r.shortened) continue
    console.log(
      `\nNote, ${r.name}: ${r.warmup} s warm up and ${r.seconds} s measured, not ${warmup} s and ${seconds} s. This program holds all ${r.clients} copies of the document, and with ${r.typists} typing one op costs about ${((OP_HEAP_BYTES + PARENT_HEAP_BYTES * r.typists) / 1024).toFixed(1)} KB in each copy. A longer run would not fit in Node's heap limit of ${mb(getHeapStatistics().heap_size_limit)} MB.`,
    )
  }

  // Who was the slow part: the process that plays the clients, when its own loop ran late. Otherwise the relay,
  // when it answered late or the clients had to wait for what it still held.
  for (const r of results) {
    const late = r.clientLoop.meanMs - LOOP_RESOLUTION_MS
    if (late >= 10) {
      console.log(
        `\nNote, ${r.name}: the process that plays the clients fell behind. Its event loop ran ${ms(late)} ms late on average, and it needed ${ms(r.catchUpSeconds)} s after the typing stopped to apply what was left. The delays in this row measure this script, not the relay.`,
      )
    } else if (r.relayLateSeconds !== null || r.catchUpSeconds >= 2) {
      const whole = `Over the whole case it used ${ms(r.relayWholeCpuMs / 1000)} s of CPU in ${ms(r.relayWholeMs / 1000)} s`
      console.log(
        `\nNote, ${r.name}: ${r.relayLateSeconds === null ? 'the relay was probably the slow part' : 'the relay fell behind'}. The process that plays the clients was on time (its event loop ran ${ms(Math.max(0, late))} ms late on average), and the clients still waited ${ms(r.catchUpSeconds)} s after the typing stopped for ops that had not reached them yet. ${r.relayLateSeconds === null ? '' : `The relay was too busy to read the request for its numbers and answered after ${ms(r.relayLateSeconds)} s, so its CPU and loop delay for the measured time are not known. `}${whole}. The delays in this row are the relay's on this machine, not this script's.`,
      )
    }
  }

  for (const r of results) {
    if (!r.settled) problems.push(`${r.name}: after ${settle} s some clients still lacked ops (${r.delivered} of ${r.expected} deliveries). Nothing shows them lost: try a longer --settle`)
    else if (!r.sameText) problems.push(`${r.name}: every client holds every op, but the texts differ`)
    else if (r.delivered !== r.expected) problems.push(`${r.name}: ${r.delivered} of ${r.expected} deliveries were timed`)
    if (r.relayErrors > 0) problems.push(`${r.name}: the relay reported ${r.relayErrors} errors`)
  }
  if (problems.length > 0) {
    console.error(`\nFAILED:\n${problems.map((p) => `- ${p}`).join('\n')}`)
    process.exit(1)
  }
  process.exit(0)
}

const relayDir = process.argv[2] === '--relay' ? process.argv[3] : undefined
await (relayDir === undefined ? main() : runRelay(relayDir))
