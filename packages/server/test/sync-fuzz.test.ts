import { describe, expect, it } from 'vitest'
import { Doc, mulberry32, pick, randInt } from '@dipper/core'
import type { Op } from '@dipper/core'
import { SyncClient } from '../../client/src/sync.ts'
import type { SocketHandlers, SocketLike } from '../../client/src/sync.ts'
import { Relay } from '../src/relay.ts'
import type { Connection, RelayOptions } from '../src/relay.ts'
import { MemoryStores } from '../src/store/memory.ts'
import type { OpLogStores } from '../src/store/types.ts'

/**
 * The sync client and the relay wired together in memory, with every
 * delivery, drop, retry and restart chosen by a seeded generator. Frames on
 * one connection keep their order, as on TCP. Everything else may interleave.
 *
 * One thing is assumed of the network: when a client closes a socket, the
 * relay learns of it before that client's next connection says hello. A dead
 * connection the relay cannot see is a known limit, covered in DESIGN.md.
 */

type Item = { readonly kind: 'open' } | { readonly kind: 'frame'; readonly data: string } | { readonly kind: 'close' } | { readonly kind: 'disconnect' }

class Link implements Connection {
  readonly relay: Relay
  readonly toRelay: Item[] = []
  readonly toClient: Item[] = [{ kind: 'open' }]
  /** Client side of the pipe. */
  readonly socket: SocketLike
  private readonly handlers: SocketHandlers
  private clientClosed = false
  /** Cut off from its relay: the network dropped it, or the relay was stopped. */
  private severed = false

  constructor(relay: Relay, handlers: SocketHandlers) {
    this.relay = relay
    this.handlers = handlers
    this.socket = {
      send: (data) => {
        if (!this.clientClosed && !this.severed) this.toRelay.push({ kind: 'frame', data })
      },
      close: () => {
        if (this.clientClosed) return
        this.clientClosed = true
        this.toClient.length = 0
        if (!this.severed) this.toRelay.push({ kind: 'disconnect' })
      },
    }
  }

  send(data: string): void {
    if (!this.clientClosed) this.toClient.push({ kind: 'frame', data })
  }

  close(): void {
    if (!this.clientClosed) this.toClient.push({ kind: 'close' })
  }

  isOpen(): boolean {
    return !this.clientClosed
  }

  get idle(): boolean {
    return this.toRelay.length === 0 && this.toClient.length === 0
  }

  get live(): boolean {
    return !this.clientClosed && !this.severed
  }

  deliverToRelay(): void {
    const item = this.toRelay.shift()
    if (item?.kind === 'frame') this.relay.receive(this, item.data)
    else if (item?.kind === 'disconnect') this.relay.disconnect(this)
  }

  deliverToClient(): void {
    const item = this.toClient.shift()
    if (item === undefined || this.clientClosed) return
    if (item.kind === 'open') this.handlers.open()
    else if (item.kind === 'frame') this.handlers.message(item.data)
    else if (item.kind === 'close') this.handlers.close()
  }

  /** The network drops the connection: frames in flight are lost, each side hears of it by itself. */
  sever(tellRelay: boolean): void {
    if (this.severed) return
    this.severed = true
    this.toRelay.length = 0
    if (tellRelay) this.relay.disconnect(this)
    if (!this.clientClosed) {
      this.toClient.length = 0
      this.toClient.push({ kind: 'close' })
    }
  }
}

interface Timer {
  readonly fn: () => void
  cancelled: boolean
}

const tick = (): Promise<void> => Promise.resolve()

/**
 * `stores`, counting in `counts.resumed` each time the relay opens a log and
 * starts to read it after its beginning, and in `counts.cuts` each time it
 * cuts one.
 */
const watched = (stores: OpLogStores, counts: { resumed: number; cuts: number }): OpLogStores => ({
  open: (docName, algorithm) => {
    const log = stores.open(docName, algorithm)
    const readFrom = log.readFrom
    let first = true
    log.readFrom = (seq) => {
      if (first && seq > 0) counts.resumed++
      first = false
      return readFrom(seq)
    }
    const runsFrom = log.runsFrom
    log.runsFrom = (seq) => {
      if (first && seq > 0) counts.resumed++
      first = false
      return runsFrom(seq)
    }
    const cutBelow = log.cutBelow
    log.cutBelow = (base) => {
      cutBelow(base)
      counts.cuts++
    }
    return log
  },
})

interface SimOptions extends RelayOptions {
  /**
   * Whether the relay loses its log at random points, with every snapshot
   * and base. Only in runs that never cut a log.
   *
   * A client that was told to start over holds the ops below its snapshot
   * only as a snapshot, its own ops too, so it cannot fill a lost log in
   * again: it waits for a client that can, and here there may be none. So
   * the runs that cut restart the relay but never lose what it stored. See
   * docs/DESIGN.md, "Start over".
   */
  readonly losesLogs: boolean
  /**
   * Whether a snapshot of two runs or more goes to a client in parts, one run a part. Each next
   * part is one more thing that may happen at any time, so edits, drops and restarts land between parts.
   */
  readonly inParts?: boolean
}

const simulate = async (seed: number, steps: number, { losesLogs, inParts = false, ...given }: SimOptions) => {
  const rand = mulberry32(seed)
  let stores = new MemoryStores()
  /** The next parts the relay has yet to send. */
  const deferred: Array<() => void> = []
  const relayOptions: RelayOptions = inParts ? { ...given, welcomePartBytes: 1, defer: (step) => deferred.push(step) } : given
  const counts = { edits: 0, deliveries: 0, drops: 0, toggles: 0, restarts: 0, wipes: 0, retries: 0, resumed: 0, cuts: 0, startOvers: 0, loads: 0, loadsBegun: 0, partsSent: 0 }
  let relay = new Relay(watched(stores, counts), relayOptions)
  const links: Link[] = []
  const timers: Timer[] = []
  /** What each client last said about its connection, for the message of a run that never ends. */
  const said: Record<string, string> = {}
  const peers = ['ann', 'bob', 'cat'].map((agent) => {
    const doc = new Doc(agent)
    const client = new SyncClient({
      url: 'sim',
      docName: 'notes',
      doc,
      createSocket: (_url, handlers) => {
        const link = new Link(relay, handlers)
        links.push(link)
        return link.socket
      },
      onStartOver: () => counts.startOvers++,
      onLoading: (done, of) => {
        if (done === 0) counts.loadsBegun++
        if (done === of) counts.loads++
      },
      onStatus: (status, detail) => {
        said[agent] = detail === undefined ? status : `${status} (${detail})`
      },
      // This simulation runs every timer it is given until none is left. A ping timer sets itself again for
      // ever, so the watch for a silent link is off here. It is tested with a clock in the client's sync tests.
      watchLink: false,
      setTimer: (fn) => {
        const timer: Timer = { fn, cancelled: false }
        timers.push(timer)
        return timer
      },
      clearTimer: (handle) => {
        ;(handle as Timer).cancelled = true
      },
    })
    client.start()
    return { doc, client, online: true }
  })

  /** Everything that could happen next on the network or a timer. */
  const pending = (): (() => void)[] => {
    const out: (() => void)[] = []
    for (const link of links) {
      if (link.toRelay.length > 0) out.push(() => link.deliverToRelay())
      if (link.toClient.length > 0) out.push(() => link.deliverToClient())
    }
    for (let i = 0; i < deferred.length; i++) {
      out.push(() => {
        const [step] = deferred.splice(i, 1)
        counts.partsSent++
        step!()
      })
    }
    for (const timer of timers) {
      if (timer.cancelled) continue
      out.push(() => {
        timer.cancelled = true
        counts.retries++
        timer.fn()
      })
    }
    return out
  }

  const restart = (wipe: boolean): void => {
    relay.close()
    for (const link of links) link.sever(false)
    if (wipe) stores = new MemoryStores()
    relay = new Relay(watched(stores, counts), relayOptions)
  }

  for (let step = 0; step < steps; step++) {
    const roll = rand()
    if (roll < 0.3) {
      const { doc } = pick(rand, peers)
      if (doc.length > 0 && rand() < 0.3) doc.delete(randInt(rand, doc.length), 1)
      else doc.insert(randInt(rand, doc.length + 1), String.fromCharCode(97 + randInt(rand, 26)).repeat(1 + randInt(rand, 3)))
      counts.edits++
    } else if (roll < 0.88) {
      const actions = pending()
      if (actions.length > 0) {
        pick(rand, actions)()
        counts.deliveries++
      }
    } else if (roll < 0.92) {
      const open = links.filter((link) => link.live)
      if (open.length > 0) {
        pick(rand, open).sever(true)
        counts.drops++
      }
    } else if (roll < 0.98) {
      const peer = pick(rand, peers)
      peer.online = !peer.online
      peer.client.setOnline(peer.online)
      counts.toggles++
    } else if (roll < 0.995 || !losesLogs) {
      restart(false)
      counts.restarts++
    } else {
      restart(true)
      counts.wipes++
    }
    await tick()
    for (const peer of peers) expect(peer.client.status, `seed ${seed} step ${step} ${peer.doc.agent}`).not.toBe('refused')
  }

  // Heal: everyone online, then let the network and the timers run dry.
  for (const peer of peers) peer.client.setOnline(true)
  for (let round = 0; ; round++) {
    if (round > 100_000) throw new Error(`seed ${seed}: the network never went quiet: ${JSON.stringify(said)} ${JSON.stringify(peers.map((p) => p.doc.version()))} cut at ${stores.archiveOf('notes').length}`)
    await tick()
    const actions = pending()
    if (actions.length === 0) break
    actions[0]!()
  }

  // Everything the relay ever logged: the archive, then the log. Read from the store, because
  // the relay no longer sends the ops below the base of a log that was cut.
  const entries = stores.historyOf('notes')
  // An entry keeps its sequence number through every cut, and none is there twice or missing.
  expect(entries.map((entry) => entry.seq), `seed ${seed}`).toEqual(entries.map((_, seq) => seq))
  const log: readonly Op[] = entries.map((entry) => entry.op)
  relay.close()
  return { peers, log, counts }
}

describe('sync client and relay, simulated network', () => {
  /** Run `seeds` simulations and check each one. Returns how often each kind of event happened. */
  const converge = async (seeds: number, options: SimOptions) => {
    const totals = { edits: 0, deliveries: 0, drops: 0, toggles: 0, restarts: 0, wipes: 0, retries: 0, resumed: 0, cuts: 0, startOvers: 0, loads: 0, loadsBegun: 0, partsSent: 0 }
    for (let seed = 0; seed < seeds; seed++) {
      const { peers, log, counts } = await simulate(seed, 250, options)
      for (const key of Object.keys(totals) as (keyof typeof totals)[]) totals[key] += counts[key]
      const [first, ...rest] = peers
      const label = `seed ${seed}`
      for (const peer of peers) {
        expect(peer.client.status, label).toBe('live')
        expect(peer.client.pending, label).toBe(0)
        expect(peer.doc.pendingCount, label).toBe(0)
      }
      for (const peer of rest) {
        expect(peer.doc.text(), label).toBe(first!.doc.text())
        expect(peer.doc.itemIds(), label).toEqual(first!.doc.itemIds())
      }
      // The archive and the log together hold every op once and replay, front to back, to the same document.
      // Counted from the version: a peer that began as a snapshot does not hold the ops before it.
      expect(log.length, label).toBe(Object.values(first!.doc.version()).reduce((sum, seq) => sum + seq, 0))
      const replica = new Doc('replica')
      for (const op of log) expect(replica.apply(op), label).toBe(1)
      expect(replica.itemIds(), label).toEqual(first!.doc.itemIds())
      expect(replica.text(), label).toBe(first!.doc.text())
    }
    // The generator must keep exercising every kind of event.
    for (const [key, total] of Object.entries(totals)) {
      if (key === 'resumed' || key === 'cuts' || key === 'startOvers' || key === 'loads' || key === 'loadsBegun' || key === 'partsSent') continue
      if (key === 'wipes') expect(total, key).toBeGreaterThan(options.losesLogs ? 100 : -1)
      else expect(total, key).toBeGreaterThan(500)
    }
    return totals
  }

  it('converges on 300 seeds of edits, drops, offline spells, restarts and lost logs, with logs that are never cut', async () => {
    const totals = await converge(300, { losesLogs: true, cutLog: false })
    // Without cuts the relay reads every log from its first op.
    expect(totals.resumed).toBe(0)
    // And no log has a base, so nobody is told to start over.
    expect([totals.cuts, totals.startOvers]).toEqual([0, 0])
  })

  it('converges on the same 300 seeds when the relay opens a document from its snapshot', async () => {
    const totals = await converge(300, { losesLogs: true, cutLog: false, flagsFromSnapshot: true })
    // The seeds must keep opening documents that have a snapshot.
    expect(totals.resumed).toBeGreaterThan(1000)
  })

  it('converges on the same 300 seeds when the log is cut at every second snapshot and clients behind it start over', async () => {
    // A snapshot every 8 ops, so the log is cut again and again in each run.
    const totals = await converge(300, { losesLogs: false, snapshotEvery: 8 })
    // The seeds must keep cutting logs and leaving clients behind the base: 1,967 cuts and 941 start overs when written.
    expect(totals.cuts).toBeGreaterThan(1000)
    expect(totals.startOvers).toBeGreaterThan(500)
    // A relay that restarts opens a cut log from its base.
    expect(totals.resumed).toBeGreaterThan(1000)
  })

  it('converges with cuts when the relay also opens documents from their snapshot', async () => {
    const totals = await converge(300, { losesLogs: false, snapshotEvery: 8, flagsFromSnapshot: true })
    expect(totals.cuts).toBeGreaterThan(1000)
    expect(totals.startOvers).toBeGreaterThan(500)
    expect(totals.resumed).toBeGreaterThan(1000)
  })

  it('converges with the default rule, where a log is cut only as clients come and go', async () => {
    // No run here reaches the 1,000 ops of the default rule. A snapshot is saved when the last
    // client leaves a document, and the second one cuts: 784 cuts and 497 start overs when written.
    const totals = await converge(300, { losesLogs: false })
    expect(totals.cuts).toBeGreaterThan(400)
    expect(totals.startOvers).toBeGreaterThan(200)
    // No relay here sends a snapshot in parts: the default part is far larger than these documents.
    expect([totals.loads, totals.loadsBegun, totals.partsSent]).toEqual([0, 0, 0])
  })

  it('converges when every snapshot of two runs or more arrives in parts, with anything else happening between two parts', async () => {
    const totals = await converge(300, { losesLogs: false, snapshotEvery: 8, inParts: true })
    // When written: 1,442 loads begun, 591 finished, 21,453 parts sent.
    expect(totals.cuts).toBeGreaterThan(1000)
    // Loads that reached their last part, and loads that a drop, a restart or an offline spell ended before it.
    expect(totals.loads).toBeGreaterThan(400)
    expect(totals.loadsBegun - totals.loads).toBeGreaterThan(100)
    expect(totals.partsSent).toBeGreaterThan(10_000)
  })

  it('converges with parts under the default rule too', async () => {
    const totals = await converge(300, { losesLogs: false, inParts: true })
    // When written: 814 loads begun, 414 finished.
    expect(totals.loads).toBeGreaterThan(300)
    expect(totals.loadsBegun - totals.loads).toBeGreaterThan(50)
  })
})
