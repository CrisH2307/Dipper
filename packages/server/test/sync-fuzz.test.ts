import { describe, expect, it } from 'vitest'
import { Doc, PROTOCOL_VERSION, decode, mulberry32, pick, randInt } from '@dipper/core'
import type { Op, Version } from '@dipper/core'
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
 * starts to read it after its beginning, and noting in `seen.snapshot` the
 * version of the newest snapshot the relay saved.
 */
const watched = (stores: OpLogStores, counts: { resumed: number }, seen: { snapshot: Version | null }): OpLogStores => ({
  open: (docName, algorithm) => {
    const log = stores.open(docName, algorithm)
    const readFrom = log.readFrom
    let first = true
    log.readFrom = (seq) => {
      if (first && seq > 0) counts.resumed++
      first = false
      return readFrom(seq)
    }
    const saveSnapshot = log.saveSnapshot
    log.saveSnapshot = (saved) => {
      saveSnapshot(saved)
      seen.snapshot = saved.snapshot.version
    }
    return log
  },
})

interface SimOptions extends RelayOptions {
  /**
   * Move the base at random points, to the newest snapshot the relay saved,
   * as cutting the log will. Clients that are behind it are then told to
   * start over. The log itself stays whole: nothing cuts it yet.
   *
   * These runs restart the relay but never lose its log. A client that
   * started over holds the ops below its snapshot only as a snapshot, its own
   * ops too, so it cannot fill a lost log in again: it waits for a client that
   * can, and here there may be none. Lost logs are covered by the runs
   * without a base. See docs/DESIGN.md, "Start over".
   */
  readonly movingBase?: boolean
}

const simulate = async (seed: number, steps: number, { movingBase = false, ...options }: SimOptions = {}) => {
  const rand = mulberry32(seed)
  let stores = new MemoryStores()
  const counts = { edits: 0, deliveries: 0, drops: 0, toggles: 0, restarts: 0, wipes: 0, retries: 0, resumed: 0, moves: 0, startOvers: 0 }
  const seen: { snapshot: Version | null } = { snapshot: null }
  // Where the relay is told the log begins. It belongs to the store: a relay that restarts keeps it, a lost log loses it.
  let base: Version | null = null
  const relayOptions: RelayOptions = { ...options, baseOf: () => base }
  let relay = new Relay(watched(stores, counts, seen), relayOptions)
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
    if (wipe) {
      stores = new MemoryStores()
      seen.snapshot = null
      base = null
    }
    relay = new Relay(watched(stores, counts, seen), relayOptions)
  }

  for (let step = 0; step < steps; step++) {
    // Drawn only in a run with a moving base, so the other runs keep the events their seeds always gave.
    if (movingBase && rand() < 0.08 && seen.snapshot !== null && seen.snapshot !== base) {
      base = seen.snapshot
      counts.moves++
    }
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
    } else if (roll < 0.995 || movingBase) {
      // With a moving base the log is never lost: see `movingBase`.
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
    if (round > 100_000) throw new Error(`seed ${seed}: the network never went quiet: ${JSON.stringify(said)} ${JSON.stringify(peers.map((p) => p.doc.version()))} base ${JSON.stringify(base)}`)
    await tick()
    const actions = pending()
    if (actions.length === 0) break
    actions[0]!()
  }

  // The whole log. The version is not empty, so the relay sends ops and never a snapshot.
  // The base is lifted for this reader, or it would be told to start over.
  base = null
  let log: readonly Op[] = []
  const reader: Connection = {
    send: (data) => {
      const message = decode(data)
      if (message.t === 'welcome') log = message.ops
    },
    close: () => {},
    isOpen: () => true,
  }
  relay.receive(reader, JSON.stringify({ v: PROTOCOL_VERSION, algorithm: 'fuguemax', t: 'hello', doc: 'notes', agent: 'reader', version: { reader: 0 } }))
  relay.disconnect(reader)
  return { peers, log, counts }
}

describe('sync client and relay, simulated network', () => {
  /** Run `seeds` simulations and check each one. Returns how often each kind of event happened. */
  const converge = async (seeds: number, options: SimOptions) => {
    const loses = options.movingBase !== true
    const totals = { edits: 0, deliveries: 0, drops: 0, toggles: 0, restarts: 0, wipes: 0, retries: 0, resumed: 0, moves: 0, startOvers: 0 }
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
      // The relay's log holds every op once and replays, front to back, to the same document.
      // Counted from the version: a peer that began as a snapshot does not hold the ops before it.
      expect(log.length, label).toBe(Object.values(first!.doc.version()).reduce((sum, seq) => sum + seq, 0))
      const replica = new Doc('replica')
      for (const op of log) expect(replica.apply(op), label).toBe(1)
      expect(replica.itemIds(), label).toEqual(first!.doc.itemIds())
      expect(replica.text(), label).toBe(first!.doc.text())
    }
    // The generator must keep exercising every kind of event.
    for (const [key, total] of Object.entries(totals)) {
      if (key === 'resumed' || key === 'moves' || key === 'startOvers') continue
      if (key === 'wipes') expect(total, key).toBeGreaterThan(loses ? 100 : -1)
      else expect(total, key).toBeGreaterThan(500)
    }
    return totals
  }

  it('converges on 300 seeds of edits, drops, offline spells, restarts and lost logs', async () => {
    const totals = await converge(300, {})
    // By default the relay reads every log from its first op.
    expect(totals.resumed).toBe(0)
    // And no document has a base, so nobody is told to start over.
    expect([totals.moves, totals.startOvers]).toEqual([0, 0])
  })

  it('converges on the same 300 seeds when the relay opens a document from its snapshot', async () => {
    const totals = await converge(300, { flagsFromSnapshot: true })
    // The seeds must keep opening documents that have a snapshot.
    expect(totals.resumed).toBeGreaterThan(1000)
  })

  it('converges on the same 300 seeds when the base moves at random points and clients behind it start over', async () => {
    // A snapshot every 8 ops, so there is often a newer one for the base to move to.
    const totals = await converge(300, { movingBase: true, snapshotEvery: 8 })
    // The seeds must keep moving the base and leaving clients behind it: 1,776 moves and 1,554 start overs when written.
    expect(totals.moves).toBeGreaterThan(1000)
    expect(totals.startOvers).toBeGreaterThan(1000)
  })

  it('converges with a moving base when the relay also opens documents from their snapshot', async () => {
    const totals = await converge(300, { movingBase: true, snapshotEvery: 8, flagsFromSnapshot: true })
    expect(totals.startOvers).toBeGreaterThan(1000)
    expect(totals.resumed).toBeGreaterThan(1000)
  })
})
