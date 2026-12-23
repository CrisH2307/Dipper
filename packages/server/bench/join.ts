/**
 * How long a new client takes to open a very large document, and how long the
 * longest single step is on each side (NFR24, docs/DESIGN.md, "A snapshot in
 * parts").
 *
 * A relay with a real file store in a temporary folder holds a document made
 * by a script (`packages/core/bench/generated.ts`). Its writer leaves, so a
 * snapshot is saved. Then a real sync client joins with nothing, bound to a
 * CodeMirror editor state with no view and no browser. Frames go from the
 * relay to the client in memory, one at a time, and every step is timed:
 *
 * - a step of the client is one frame: parse it, check it, load it, and at
 *   the end hand the whole text to the editor state;
 * - a step of the relay is the `hello`, and then each part it sends.
 *
 * Each round makes a new relay over the same folder and joins twice: once
 * while the document is closed at the relay, so the `hello` has to open it,
 * and once while it is open. Both ways of sending are measured in turns: the
 * snapshot in one frame, as before protocol 8, and in parts.
 *
 *   node --expose-gc packages/server/bench/join.ts [--chars 200000,1000000] [--rounds 3] [--part-bytes 262144]
 *
 * 1,000,000 characters take about 3 minutes with three rounds. The process
 * peaked at 1.96 GB of memory in one measured run, with a heap limit of 4,096 MB.
 */
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EditorState } from '@codemirror/state'
import { Doc, PROTOCOL_VERSION, WELCOME_PART_BYTES, runLength } from '@dipper/core'
import type { OpRun, Version } from '@dipper/core'
import { bindDoc, bindingExtension, toText } from '../../client/src/binding.ts'
import { SyncClient } from '../../client/src/sync.ts'
import type { SocketHandlers } from '../../client/src/sync.ts'
import { generatedDoc } from '../../core/bench/generated.ts'
import { Relay } from '../src/relay.ts'
import type { Connection } from '../src/relay.ts'
import { FileStores } from '../src/store/file.ts'

const option = (name: string, fallback: string): string => {
  const at = process.argv.indexOf(name)
  return at > 0 ? process.argv[at + 1]! : fallback
}
const sizes = option('--chars', '200000').split(',').map(Number)
const rounds = Number(option('--rounds', '3'))
const partBytes = Number(option('--part-bytes', String(WELCOME_PART_BYTES)))

const DOC = 'bench'
/** Ops in one frame of the writer. The relay takes at most 16,384. */
const BATCH = 10_000
const collect = (): void => (globalThis as { gc?: () => void }).gc?.()

const frameOf = (body: object, handshake = false): string => JSON.stringify(handshake ? { v: PROTOCOL_VERSION, algorithm: 'fuguemax', ...body } : { v: PROTOCOL_VERSION, ...body })

/**
 * One sitting of the writer at a relay over `dir`: join holding `version`, send `runs`, leave.
 * The relay saves a snapshot when its last client leaves. Returns the ops sent.
 */
const sitting = (dir: string, version: Version, runs: readonly OpRun[]): number => {
  // No snapshot while the writer sends: the one that counts is taken when the writer leaves.
  const relay = new Relay(new FileStores(dir), { snapshotEvery: Number.MAX_SAFE_INTEGER })
  let last = ''
  const writer: Connection = {
    send: (data) => {
      last = data
    },
    close: () => {},
    isOpen: () => true,
  }
  relay.receive(writer, frameOf({ t: 'hello', doc: DOC, agent: 'writer', version }, true))
  let batch: OpRun[] = []
  let held = 0
  let sent = 0
  const flush = (): void => {
    if (batch.length === 0) return
    relay.receive(writer, frameOf({ t: 'ops', ops: batch }))
    sent += held
    batch = []
    held = 0
  }
  for (const run of runs) {
    const n = runLength(run)
    if (held + n > BATCH) flush()
    batch.push(run)
    held += n
  }
  flush()
  if (!last.includes('"ack"')) throw new Error(`the relay did not take the ops: ${last.slice(0, 200)}`)
  relay.disconnect(writer)
  relay.close()
  return sent
}

/**
 * Fill the folder as a document that was closed twice is left: the writer
 * sends the whole history and leaves, then comes back, types one more word
 * and leaves again. The second snapshot lets the relay cut the log at the
 * first, so opening the document reads the snapshot and a short log, as for
 * any document that has been in use for a while. Returns the ops sent.
 */
const fill = (dir: string, source: Doc): number => {
  const sent = sitting(dir, {}, source.runsSince({}))
  const before = source.version()
  source.insert(source.length, ' done')
  return sent + sitting(dir, before, source.runsSince(before))
}

interface Join {
  readonly frames: number
  readonly bytes: number
  readonly largest: number
  /** The relay's step that answers the hello. */
  readonly hello: number
  /** The longest of the relay's later steps, one per part. 0 when there is none. */
  readonly relayLater: number
  readonly relayTotal: number
  readonly clientLongest: number
  /** The client's last step: the last frame, and the editor takes the whole text. */
  readonly clientLast: number
  readonly clientTotal: number
}

const sum = (list: readonly number[]): number => list.reduce((a, b) => a + b, 0)
const longest = (list: readonly number[]): number => list.reduce((a, b) => Math.max(a, b), 0)

/** One client joins with nothing and takes every frame, a step at a time. */
const joinOnce = (relay: Relay, steps: Array<() => void>, agent: string, text: string): Join => {
  const toClient: string[] = []
  const conn: Connection = { send: (data) => toClient.push(data), close: () => {}, isOpen: () => true }
  const relayTimes: number[] = []
  const clientTimes: number[] = []
  const timed = (into: number[], step: () => void): void => {
    const start = performance.now()
    step()
    into.push(performance.now() - start)
  }
  const doc = new Doc(agent)
  let state = EditorState.create({ doc: toText(''), extensions: [bindingExtension] })
  bindDoc(doc, {
    state: () => state,
    dispatch: (spec) => {
      state = state.update(spec).state
    },
  })
  let handlers: SocketHandlers | null = null
  const client = new SyncClient({
    url: 'bench',
    docName: DOC,
    doc,
    watchLink: false,
    createSocket: (_url, given) => {
      handlers = given
      return { send: (data) => timed(relayTimes, () => relay.receive(conn, data)), close: () => {} }
    },
  })
  client.start()
  ;(handlers as SocketHandlers | null)!.open()
  // The relay and the client share one process here. What the relay left behind while it
  // opened the document is collected now, so that it does not count as a pause of the client.
  collect()
  const sizes: number[] = []
  while (toClient.length > 0 || steps.length > 0) {
    if (toClient.length > 0) {
      const frame = toClient.shift()!
      sizes.push(Buffer.byteLength(frame))
      timed(clientTimes, () => (handlers as SocketHandlers | null)!.message(frame))
    } else {
      timed(relayTimes, steps.shift()!)
    }
  }
  if (client.status !== 'live') throw new Error(`the client ended ${client.status}`)
  if (doc.text() !== text || state.doc.toString() !== text) throw new Error('the client did not end with the text of the document')
  return {
    frames: sizes.length,
    bytes: sum(sizes),
    largest: longest(sizes),
    hello: relayTimes[0]!,
    relayLater: longest(relayTimes.slice(1)),
    relayTotal: sum(relayTimes),
    clientLongest: longest(clientTimes),
    clientLast: clientTimes.at(-1)!,
    clientTotal: sum(clientTimes),
  }
}

const range = (values: readonly number[], digits = 0): string => {
  const lo = Math.min(...values)
  const hi = Math.max(...values)
  const show = (n: number): string => n.toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: digits })
  return lo === hi || show(lo) === show(hi) ? show(lo) : `${show(lo)} to ${show(hi)}`
}

const row = (label: string, whole: string, parts: string): void => console.log(`| ${label} | ${whole} | ${parts} |`)

for (const chars of sizes) {
  let start = performance.now()
  const { doc: source, ops: made } = generatedDoc(chars)
  console.log(`\nA document of ${chars.toLocaleString('en-US')} characters: ${made.toLocaleString('en-US')} ops, made in ${((performance.now() - start) / 1000).toFixed(1)} s`)
  const dir = mkdtempSync(join(tmpdir(), 'dipper-join-'))
  try {
    start = performance.now()
    const sent = fill(dir, source)
    const text = source.text()
    if (sent !== made + 5) throw new Error(`sent ${sent} ops of ${made + 5}`)
    const files = readdirSync(dir).map((name) => `${name} ${statSync(join(dir, name)).size.toLocaleString('en-US')}`)
    console.log(`the relay logged it in ${((performance.now() - start) / 1000).toFixed(1)} s; on disk, in bytes: ${files.join(', ')}`)
    const results: Record<'whole' | 'parts', { closed: Join[]; open: Join[] }> = { whole: { closed: [], open: [] }, parts: { closed: [], open: [] } }
    for (let round = 0; round < rounds; round++) {
      for (const mode of ['whole', 'parts'] as const) {
        const steps: Array<() => void> = []
        const relay = new Relay(new FileStores(dir), { welcomePartBytes: mode === 'whole' ? Number.POSITIVE_INFINITY : partBytes, defer: (step) => steps.push(step) })
        collect()
        results[mode].closed.push(joinOnce(relay, steps, `closed-${mode}-${round}`, text))
        collect()
        results[mode].open.push(joinOnce(relay, steps, `open-${mode}-${round}`, text))
        relay.close()
      }
    }
    const of = (mode: 'whole' | 'parts', which: 'closed' | 'open', pick: (j: Join) => number): number[] => results[mode][which].map(pick)
    const both = (label: string, which: 'closed' | 'open', pick: (j: Join) => number, unit: string, digits = 0): void =>
      row(label, `${range(of('whole', which, pick), digits)}${unit}`, `${range(of('parts', which, pick), digits)}${unit}`)
    console.log(`\n| A join with nothing, ${rounds} rounds | One frame | In parts of about ${Math.round(partBytes / 1024)} KiB |`)
    console.log('| --- | --- | --- |')
    both('Frames to the client', 'open', (j) => j.frames, '')
    both('Bytes to the client', 'open', (j) => j.bytes, '')
    both('Largest frame, bytes', 'open', (j) => j.largest, '')
    both('Client: longest step', 'open', (j) => j.clientLongest, ' ms')
    both('Client: the last step, where the editor gets the text', 'open', (j) => j.clientLast, ' ms')
    both('Client: all steps together', 'open', (j) => j.clientTotal, ' ms')
    both('Relay, document open: the hello step', 'open', (j) => j.hello, ' ms', 1)
    both('Relay, document open: longest later step', 'open', (j) => j.relayLater, ' ms', 1)
    both('Relay, document closed: the hello step', 'closed', (j) => j.hello, ' ms')
    both('Client and relay together, document open', 'open', (j) => j.clientTotal + j.relayTotal, ' ms')
    both('Client and relay together, document closed', 'closed', (j) => j.clientTotal + j.relayTotal, ' ms')
    const worst = longest(of('parts', 'open', (j) => j.clientLongest).concat(of('parts', 'closed', (j) => j.clientLongest)))
    console.log(`\nLongest step of the client in parts, over all ${rounds * 2} joins: ${worst.toFixed(0)} ms (the brief asks for 50 ms or less)`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
