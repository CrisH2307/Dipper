import { describe, expect, it } from 'vitest'
import { Doc, PROTOCOL_VERSION, decode, encode, rgaIntegrate, welcomeParts } from '@dipper/core'
import type { ClientMessage, DocMeta, Op, PresenceState, ServerMessage, Snapshot, SnapshotRun, TextChange, Version, WelcomeMessage } from '@dipper/core'
import { SyncClient } from '../src/sync.ts'
import type { SocketHandlers, SocketLike, SyncStatus } from '../src/sync.ts'

type Body<T> = T extends unknown ? Omit<T, 'v' | 'algorithm'> : never
/** What a test hands to `receive`. A welcome may leave the title out: most tests are not about it. */
type Incoming = Body<Exclude<ServerMessage, WelcomeMessage>> | (Omit<WelcomeMessage, 'v' | 'algorithm' | 'meta'> & { readonly meta?: DocMeta })

/** A socket the test drives by hand: it opens, delivers and drops only when told to. */
class FakeSocket implements SocketLike {
  readonly url: string
  readonly sent: ClientMessage[] = []
  closed = false
  private readonly handlers: SocketHandlers

  constructor(url: string, handlers: SocketHandlers) {
    this.url = url
    this.handlers = handlers
  }

  send(data: string): void {
    if (this.closed) throw new Error('send on a closed socket')
    this.sent.push(decode(data) as ClientMessage)
  }

  close(): void {
    this.closed = true
  }

  open(): void {
    this.handlers.open()
  }

  receive(body: Incoming, algorithm = 'fuguemax'): void {
    const whole = body.t === 'welcome' ? { meta: { title: null }, ...body } : body
    this.handlers.message(encode({ v: PROTOCOL_VERSION, algorithm, ...whole } as ServerMessage))
  }

  receiveRaw(data: string): void {
    this.handlers.message(data)
  }

  /** The relay or the network ended the connection. */
  drop(): void {
    this.closed = true
    this.handlers.close()
  }

  /** Messages sent since the last call. */
  take(): ClientMessage[] {
    return this.sent.splice(0)
  }
}

interface Timer {
  readonly fn: () => void
  readonly ms: number
  cancelled: boolean
}

const harness = (agent = 'ann', docOptions: ConstructorParameters<typeof Doc>[1] = {}) => {
  const doc = new Doc(agent, docOptions)
  const sockets: FakeSocket[] = []
  const timers: Timer[] = []
  const statuses: [SyncStatus, string?][] = []
  const pendings: number[] = []
  const ackeds: Version[] = []
  const seen: [string, PresenceState | null][] = []
  const titles: (string | null)[] = []
  const startedOver = { times: 0 }
  const loadings: [number, number][] = []
  const client = new SyncClient({
    url: 'ws://relay.test',
    docName: 'notes',
    doc,
    createSocket: (url, handlers) => {
      const socket = new FakeSocket(url, handlers)
      sockets.push(socket)
      return socket
    },
    onStatus: (status, detail) => statuses.push(detail === undefined ? [status] : [status, detail]),
    onPending: (count) => pendings.push(count),
    onAcked: (version) => ackeds.push(version),
    onPresence: (who, state) => seen.push([who, state]),
    onTitle: (title) => titles.push(title),
    onStartOver: () => startedOver.times++,
    onLoading: (done, of) => loadings.push([done, of]),
    // The watch for a silent link has timers of its own. It is tested apart, with a clock, in "a link that goes silent".
    watchLink: false,
    setTimer: (fn, ms) => {
      const timer: Timer = { fn, ms, cancelled: false }
      timers.push(timer)
      return timer
    },
    clearTimer: (handle) => {
      ;(handle as Timer).cancelled = true
    },
  })
  const socket = (): FakeSocket => sockets[sockets.length - 1]!
  /** Timers that are still due. */
  const due = (): Timer[] => timers.filter((t) => !t.cancelled)
  /** Run the one timer that is due. */
  const fire = (): number => {
    const waiting = due()
    expect(waiting).toHaveLength(1)
    const timer = waiting[0]!
    timer.cancelled = true
    timer.fn()
    return timer.ms
  }
  /** Start and finish a handshake against a relay that holds `ops`. Returns the socket with nothing left to take. */
  const goLive = (ops: readonly Op[] = [], version: Version = {}): FakeSocket => {
    if (client.status === 'idle') client.start()
    const s = socket()
    s.open()
    s.receive({ t: 'welcome', doc: 'notes', version, ops })
    s.take()
    return s
  }
  return { doc, client, sockets, timers, statuses, pendings, ackeds, seen, titles, startedOver, loadings, socket, due, fire, goLive }
}

/** Local edits are sent in a microtask. */
const tick = (): Promise<void> => Promise.resolve()

/** Every frame carries the version. Only the handshake names the algorithm. */
const envelope = { v: PROTOCOL_VERSION }
const handshake = { v: PROTOCOL_VERSION, algorithm: 'fuguemax' }

describe('handshake', () => {
  it('opens a socket, says hello with its version, and goes live on the welcome', () => {
    const { doc, client, sockets, statuses, socket } = harness()
    doc.insert(0, 'ab')
    expect(client.status).toBe('idle')
    client.start()
    expect(sockets).toHaveLength(1)
    expect(socket().url).toBe('ws://relay.test')
    expect(socket().take()).toEqual([])
    expect(client.status).toBe('connecting')

    socket().open()
    expect(socket().take()).toEqual([{ ...handshake, t: 'hello', doc: 'notes', agent: 'ann', version: { ann: 2 } }])
    expect(client.status).toBe('syncing')

    socket().receive({ t: 'welcome', doc: 'notes', version: { ann: 2 }, ops: [] })
    expect(socket().take()).toEqual([])
    expect(client.status).toBe('live')
    expect(statuses).toEqual([['connecting'], ['syncing'], ['live']])
  })

  it('applies the ops in the welcome and sends the ops the relay lacks', () => {
    const { doc, client, socket } = harness()
    const mine = doc.insert(0, 'ab')
    const bob = new Doc('bob')
    const theirs = bob.insert(0, 'xy')
    client.start()
    socket().open()
    socket().take()
    socket().receive({ t: 'welcome', doc: 'notes', version: { bob: 2, ann: 1 }, ops: theirs })
    expect(socket().take()).toEqual([{ ...envelope, t: 'ops', ops: [mine[1]] }])
    bob.applyAll(mine)
    expect(doc.text()).toBe(bob.text())
  })

  it('sends edits made while waiting for the welcome once it arrives', () => {
    const { doc, client, socket } = harness()
    client.start()
    socket().open()
    socket().take()
    const ops = doc.insert(0, 'hi')
    socket().receive({ t: 'welcome', doc: 'notes', version: {}, ops: [] })
    expect(socket().take()).toEqual([{ ...envelope, t: 'ops', ops }])
  })

  it('starts only once', () => {
    const { client, sockets } = harness()
    client.start()
    client.start()
    expect(sockets).toHaveLength(1)
  })
})

describe('live edits', () => {
  it('sends the local edits of one tick as one ops message', async () => {
    const { doc, goLive } = harness()
    const s = goLive()
    const ops = [...doc.insert(0, 'hello'), ...doc.delete(0, 1), ...doc.insert(4, '!')]
    expect(s.take()).toEqual([])
    await tick()
    expect(s.take()).toEqual([{ ...envelope, t: 'ops', ops }])

    const more = doc.insert(0, 'x')
    await tick()
    expect(s.take()).toEqual([{ ...envelope, t: 'ops', ops: more }])
    await tick()
    expect(s.take()).toEqual([])
  })

  it('applies remote ops and does not send them back', async () => {
    const { doc, goLive } = harness()
    const s = goLive()
    s.receive({ t: 'ops', ops: new Doc('bob').insert(0, 'yo') })
    await tick()
    expect(doc.text()).toBe('yo')
    expect(s.take()).toEqual([])
  })

  it('counts local ops as pending until the relay acks them', async () => {
    const { doc, client, pendings, goLive } = harness()
    const s = goLive()
    doc.insert(0, 'abc')
    expect(client.pending).toBe(3)
    expect(pendings).toEqual([1, 2, 3])
    await tick()
    s.receive({ t: 'ack', version: { ann: 2 } })
    expect(client.pending).toBe(1)
    // An older ack that arrives late does not take anything back.
    s.receive({ t: 'ack', version: { ann: 1 } })
    expect(client.pending).toBe(1)
    s.receive({ t: 'ack', version: { ann: 3, bob: 4 } })
    expect(client.pending).toBe(0)
    expect(pendings).toEqual([1, 2, 3, 1, 0])
  })

  it('counts pending ops for an agent named like a built in object member', () => {
    for (const agent of ['constructor', '__proto__', 'toString']) {
      const { doc, client, pendings, goLive } = harness(agent)
      const s = goLive()
      doc.insert(0, 'ab')
      s.receive({ t: 'ack', version: JSON.parse(`{"${agent}":1}`) as Version })
      expect(client.pending, agent).toBe(1)
      s.receive({ t: 'ack', version: JSON.parse(`{"${agent}":2}`) as Version })
      expect(pendings, agent).toEqual([1, 2, 1, 0])
    }
  })

  it('counts ops made while offline, from the first one', () => {
    const { doc, client, pendings } = harness()
    client.start()
    client.setOnline(false)
    doc.insert(0, 'a')
    doc.insert(1, 'bc')
    doc.delete(0, 2)
    expect(client.pending).toBe(5)
    expect(pendings).toEqual([1, 2, 3, 4, 5])
  })

  it('reports ops the document held before syncing started, and clears them when the relay has them', () => {
    const { doc, client, pendings, socket } = harness()
    // Ops of an earlier page load, put back by the offline queue. That page died after sending and before the ack.
    doc.applyAll(new Doc('old').insert(0, 'kept'))
    client.start()
    expect(pendings).toEqual([4])
    socket().open()
    socket().receive({ t: 'welcome', doc: 'notes', version: { old: 4 }, ops: [] })
    expect(client.pending).toBe(0)
    expect(pendings).toEqual([4, 0])
  })

  it('does not count remote ops as pending', () => {
    const { client, pendings, goLive } = harness()
    const s = goLive()
    s.receive({ t: 'ops', ops: new Doc('bob').insert(0, 'yo') })
    expect(client.pending).toBe(0)
    expect(pendings).toEqual([])
  })

  it('takes the pending count from the welcome after a reconnect', () => {
    const { doc, client, pendings, goLive, socket, fire } = harness()
    const s = goLive()
    doc.insert(0, 'abcd')
    s.receive({ t: 'ack', version: { ann: 4 } })
    expect(client.pending).toBe(0)
    s.drop()
    fire()
    // The relay came back with less than it had acknowledged.
    socket().open()
    socket().receive({ t: 'welcome', doc: 'notes', version: { ann: 1 }, ops: [] })
    expect(client.pending).toBe(3)
    expect(pendings).toEqual([1, 2, 3, 4, 0, 3])
  })

  it('splits a large backlog into several ops messages, in order', () => {
    const { doc, client, socket } = harness()
    const ops = doc.insert(0, 'x'.repeat(1200))
    client.start()
    socket().open()
    socket().take()
    socket().receive({ t: 'welcome', doc: 'notes', version: {}, ops: [] })
    const sent = socket().take()
    expect(sent.map((m) => (m.t === 'ops' ? m.ops.length : m.t))).toEqual([500, 500, 200])
    expect(sent.flatMap((m) => (m.t === 'ops' ? m.ops : []))).toEqual(ops)
  })

  it('splits a large edit made while live the same way', async () => {
    const { doc, goLive } = harness()
    const s = goLive()
    const ops = doc.insert(0, 'x'.repeat(501))
    await tick()
    const sent = s.take()
    expect(sent.map((m) => (m.t === 'ops' ? m.ops.length : m.t))).toEqual([500, 1])
    expect(sent.flatMap((m) => (m.t === 'ops' ? m.ops : []))).toEqual(ops)
  })
})

describe('offline', () => {
  it('keeps editing while offline and merges after setOnline(true)', async () => {
    const { doc, client, statuses, sockets, socket, goLive, due } = harness()
    const first = goLive()
    client.setOnline(false)
    expect(first.closed).toBe(true)
    expect(client.status).toBe('offline')
    expect(due()).toEqual([])

    const mine = doc.insert(0, 'local')
    await tick()
    expect(first.take()).toEqual([])
    expect(client.pending).toBe(5)
    expect(sockets).toHaveLength(1)

    const bob = new Doc('bob')
    const theirs = bob.insert(0, 'remote')
    client.setOnline(true)
    expect(sockets).toHaveLength(2)
    socket().open()
    expect(socket().take()).toEqual([{ ...handshake, t: 'hello', doc: 'notes', agent: 'ann', version: { ann: 5 } }])
    socket().receive({ t: 'welcome', doc: 'notes', version: { bob: 6 }, ops: theirs })
    expect(socket().take()).toEqual([{ ...envelope, t: 'ops', ops: mine }])
    bob.applyAll(mine)
    expect(doc.text()).toBe(bob.text())
    expect(doc.text()).toHaveLength(11)
    expect(statuses.map(([s]) => s)).toEqual(['connecting', 'syncing', 'live', 'offline', 'connecting', 'syncing', 'live'])
  })

  it('does not connect when started offline, until switched on', () => {
    const { client, sockets } = harness()
    client.setOnline(false)
    client.start()
    expect(sockets).toHaveLength(0)
    client.setOnline(true)
    expect(sockets).toHaveLength(1)
  })

  it('ignores a socket that closes after it was replaced', () => {
    const { client, goLive, socket, due } = harness()
    const old = goLive()
    client.setOnline(false)
    client.setOnline(true)
    const next = socket()
    next.open()
    old.drop()
    old.receive({ t: 'welcome', doc: 'notes', version: {}, ops: new Doc('bob').insert(0, 'x') })
    expect(client.status).toBe('syncing')
    expect(due()).toEqual([])
    expect(next.closed).toBe(false)
  })
})

describe('reconnect', () => {
  it('retries after a drop, doubling the wait up to the cap, and starts over after a welcome', () => {
    const { client, sockets, socket, goLive, fire, due } = harness()
    goLive().drop()
    expect(client.status).toBe('connecting')
    expect(sockets).toHaveLength(1)

    const waits: number[] = []
    for (let attempt = 0; attempt < 7; attempt++) {
      waits.push(fire())
      expect(sockets).toHaveLength(attempt + 2)
      // The relay is still down: the new socket fails before it opens.
      socket().drop()
    }
    expect(waits).toEqual([250, 500, 1000, 2000, 4000, 5000, 5000])

    fire()
    socket().open()
    expect(socket().take().map((m) => m.t)).toEqual(['hello'])
    socket().receive({ t: 'welcome', doc: 'notes', version: {}, ops: [] })
    expect(client.status).toBe('live')
    expect(due()).toEqual([])
    socket().drop()
    expect(fire()).toBe(250)
  })

  it('uses the retry delays it was given', () => {
    const sockets: FakeSocket[] = []
    const waits: number[] = []
    let retry: () => void = () => {}
    const client = new SyncClient({
      url: 'ws://relay.test',
      docName: 'notes',
      doc: new Doc('ann'),
      retry: { baseMs: 10, maxMs: 25 },
      createSocket: (url, handlers) => {
        const s = new FakeSocket(url, handlers)
        sockets.push(s)
        return s
      },
      setTimer: (fn, ms) => {
        waits.push(ms)
        retry = fn
        return fn
      },
      clearTimer: () => {},
    })
    client.start()
    for (let attempt = 0; attempt < 4; attempt++) {
      sockets.at(-1)!.drop()
      retry()
    }
    expect(waits).toEqual([10, 20, 25, 25])
    expect(sockets).toHaveLength(5)
  })

  it('reconnects with a new handshake after a gap error', () => {
    const { doc, client, sockets, socket, goLive, fire } = harness()
    const ops = doc.insert(0, 'ab')
    const first = goLive([], { ann: 2 })
    first.receive({ t: 'error', code: 'gap', message: 'op ann:5 is ahead of the log' })
    expect(first.closed).toBe(true)
    expect(client.status).toBe('connecting')
    fire()
    expect(sockets).toHaveLength(2)
    socket().open()
    expect(socket().take()).toEqual([{ ...handshake, t: 'hello', doc: 'notes', agent: 'ann', version: { ann: 2 } }])
    socket().receive({ t: 'welcome', doc: 'notes', version: {}, ops: [] })
    expect(socket().take()).toEqual([{ ...envelope, t: 'ops', ops }])
    expect(client.status).toBe('live')
  })

  it('reconnects after a frame it cannot read', () => {
    const { client, goLive, fire, sockets } = harness()
    const s = goLive()
    s.receiveRaw('not json')
    expect(s.closed).toBe(true)
    expect(client.status).toBe('connecting')
    fire()
    expect(sockets).toHaveLength(2)
  })

  it('drops the edits waiting to be sent when the socket goes, and lets the handshake resend them', async () => {
    const { doc, goLive, socket, fire } = harness()
    const s = goLive()
    const ops = doc.insert(0, 'ab')
    s.drop()
    await tick()
    expect(s.take()).toEqual([])
    fire()
    socket().open()
    socket().take()
    socket().receive({ t: 'welcome', doc: 'notes', version: {}, ops: [] })
    expect(socket().take()).toEqual([{ ...envelope, t: 'ops', ops }])
    await tick()
    expect(socket().take()).toEqual([])
  })
})

describe('a deleted document', () => {
  const gone = { t: 'error', code: 'gone', message: 'document notes was deleted' } as const

  it('stops for good on gone: no retry, no new socket, and the unsent edits still count as pending', () => {
    const { doc, client, statuses, sockets, socket, goLive, due, fire } = harness()
    const first = goLive()
    first.drop()
    doc.insert(0, 'abc')
    expect(client.pending).toBe(3)
    // The retry reaches a relay that deleted the document in the meantime.
    fire()
    socket().open()
    socket().take()
    socket().receive(gone)
    expect(client.status).toBe('gone')
    expect(statuses.at(-1)).toEqual(['gone', 'document notes was deleted'])
    expect(socket().closed).toBe(true)
    // The relay closing its end afterwards changes nothing.
    socket().drop()
    expect(due()).toEqual([])
    expect(sockets).toHaveLength(2)
    expect(client.status).toBe('gone')
    // Nothing was acknowledged, so nothing leaves the offline queue.
    expect(client.pending).toBe(3)
    expect(doc.text()).toBe('abc')
  })

  it('stops on gone while live, when someone else deleted the document', () => {
    const { client, goLive, due, sockets } = harness()
    const s = goLive()
    s.receive(gone)
    expect(client.status).toBe('gone')
    expect(s.closed).toBe(true)
    s.drop()
    expect(due()).toEqual([])
    expect(sockets).toHaveLength(1)
  })

  it('reads gone whatever ordering the relay has for the document: an error names none', () => {
    const { client, socket, due } = harness()
    client.start()
    socket().open()
    socket().receive(gone, 'rga')
    expect(client.status).toBe('gone')
    expect(due()).toEqual([])
  })

  it('sends a delete only while live, and calls nothing deleted before the relay says gone', () => {
    const { client, goLive, statuses } = harness()
    expect(client.deleteDocument()).toBe(false)
    const s = goLive()
    expect(client.deleteDocument()).toBe(true)
    expect(s.take()).toEqual([{ ...envelope, t: 'delete' }])
    expect(client.status).toBe('live')
    expect(statuses.at(-1)).toEqual(['live'])
    client.setOnline(false)
    expect(client.deleteDocument()).toBe(false)
  })

  it('does not queue a delete: one asked for while the connection is down is not sent later', () => {
    const { client, goLive, socket } = harness()
    const first = goLive()
    first.drop()
    expect(client.deleteDocument()).toBe(false)
    client.setOnline(false)
    client.setOnline(true)
    socket().open()
    socket().receive({ t: 'welcome', doc: 'notes', version: {}, ops: [] })
    expect(socket().take().filter((m) => m.t === 'delete')).toEqual([])
  })
})

describe('a link that goes silent', () => {
  const quietDetail = 'nothing arrived from the relay for 30 seconds: connecting again'

  /** A client with the watch on, a clock the test moves, and timers that run when the clock reaches them. */
  const timed = () => {
    const doc = new Doc('ann')
    const sockets: FakeSocket[] = []
    const statuses: [SyncStatus, string?][] = []
    let now = 1_000_000
    let visible = true
    let order = 0
    const timers: { fn: () => void; at: number; order: number; cancelled: boolean }[] = []
    const client = new SyncClient({
      url: 'ws://relay.test',
      docName: 'notes',
      doc,
      createSocket: (url, handlers) => {
        const socket = new FakeSocket(url, handlers)
        sockets.push(socket)
        return socket
      },
      onStatus: (status, detail) => statuses.push(detail === undefined ? [status] : [status, detail]),
      now: () => now,
      isVisible: () => visible,
      setTimer: (fn, ms) => {
        const timer = { fn, at: now + ms, order: order++, cancelled: false }
        timers.push(timer)
        return timer
      },
      clearTimer: (handle) => {
        ;(handle as { cancelled: boolean }).cancelled = true
      },
    })
    const left = () => timers.filter((t) => !t.cancelled)
    /** Move the clock forward and run every timer it reaches, in the order a browser would. */
    const advance = (ms: number): void => {
      const end = now + ms
      for (;;) {
        const next = left()
          .filter((t) => t.at <= end)
          .sort((a, b) => a.at - b.at || a.order - b.order)[0]
        if (next === undefined) break
        now = Math.max(now, next.at)
        next.cancelled = true
        next.fn()
      }
      now = end
    }
    /** The clock moves and no timer runs: a laptop asleep, or a page too busy to run timers. The timers run late, on the next `advance`. */
    const freeze = (ms: number): void => {
      now += ms
    }
    const socket = (): FakeSocket => sockets[sockets.length - 1]!
    const goLive = (): FakeSocket => {
      client.start()
      socket().open()
      socket().receive({ t: 'welcome', doc: 'notes', version: {}, ops: [] })
      socket().take()
      return socket()
    }
    const pings = (s: FakeSocket): number => s.sent.filter((m) => m.t === 'ping').length
    return {
      doc,
      client,
      sockets,
      statuses,
      socket,
      goLive,
      advance,
      freeze,
      left,
      pings,
      show: (shown: boolean): void => {
        visible = shown
      },
    }
  }

  it('closes a socket that takes sends and never answers, 30 seconds after the last thing it heard, and retries', () => {
    const { client, statuses, sockets, goLive, advance, pings } = timed()
    const s = goLive()
    advance(14_999)
    expect(pings(s)).toBe(0)
    advance(1)
    expect(s.take()).toEqual([{ ...envelope, t: 'ping' }])
    advance(14_999)
    expect(client.status).toBe('live')
    expect(s.closed).toBe(false)
    advance(1)
    expect(s.closed).toBe(true)
    expect(client.status).toBe('connecting')
    expect(statuses.at(-1)).toEqual(['connecting', quietDetail])
    // The usual retry takes over.
    advance(250)
    expect(sockets).toHaveLength(2)
  })

  it('stays live for 10 minutes on a socket that answers each ping with a pong', () => {
    const { client, sockets, goLive, advance, pings } = timed()
    const s = goLive()
    for (let i = 0; i < 40; i++) {
      advance(15_000)
      expect(s.take()).toEqual([{ ...envelope, t: 'ping' }])
      s.receive({ t: 'pong' })
    }
    expect(client.status).toBe('live')
    expect(sockets).toHaveLength(1)
    expect(pings(s)).toBe(0)
  })

  it('takes any message as a sign of life, not only a pong', () => {
    const { doc, client, goLive, advance } = timed()
    const s = goLive()
    const bob = new Doc('bob')
    // The relay is busy sending other people's edits and never gets to the pongs.
    for (let i = 0; i < 12; i++) {
      advance(20_000)
      s.receive({ t: 'ops', ops: bob.insert(i, 'x') })
    }
    expect(client.status).toBe('live')
    expect(s.closed).toBe(false)
    expect(doc.text()).toBe('x'.repeat(12))
    // Then nothing at all: 30 seconds after the last message the link counts as dead.
    advance(29_999)
    expect(s.closed).toBe(false)
    advance(1)
    expect(s.closed).toBe(true)
  })

  it('watches from the moment the socket opens, so a handshake that never ends is noticed too', () => {
    const { client, statuses, socket, advance, pings } = timed()
    client.start()
    socket().open()
    expect(client.status).toBe('syncing')
    advance(15_000)
    expect(pings(socket())).toBe(1)
    // A relay that is only slow answers the ping, and is given more time.
    socket().receive({ t: 'pong' })
    advance(29_999)
    expect(socket().closed).toBe(false)
    advance(1)
    expect(socket().closed).toBe(true)
    expect(statuses.at(-1)).toEqual(['connecting', quietDetail])
  })

  it('does not judge the link while the page is hidden, pings at once when it is shown again, and then gives it 30 seconds', () => {
    const { client, goLive, advance, show, pings } = timed()
    const s = goLive()
    show(false)
    // A hidden page gets slow timers, so silence there proves nothing.
    advance(5 * 60_000)
    expect(client.status).toBe('live')
    expect(s.closed).toBe(false)
    s.take()
    show(true)
    client.resume()
    expect(s.take()).toEqual([{ ...envelope, t: 'ping' }])
    advance(29_999)
    expect(s.closed).toBe(false)
    advance(1)
    expect(s.closed).toBe(true)
    expect(pings(s)).toBeGreaterThan(0)
  })

  it('does not judge the link by a timer that ran late: it pings and waits a full 30 seconds more', () => {
    const { client, goLive, advance, freeze, pings } = timed()
    const s = goLive()
    advance(10_000)
    // The laptop sleeps for an hour. Nothing was heard, but nothing could have been.
    freeze(3_600_000)
    advance(0)
    expect(client.status).toBe('live')
    expect(s.closed).toBe(false)
    expect(pings(s)).toBeGreaterThan(0)
    // A link that died in that hour is noticed 30 seconds after waking.
    advance(29_999)
    expect(s.closed).toBe(false)
    advance(1)
    expect(s.closed).toBe(true)
  })

  it('leaves no timer behind after stop, after going offline, after a refusal and after gone', () => {
    for (const end of ['stop', 'offline', 'refused', 'gone'] as const) {
      const { client, goLive, left, advance } = timed()
      const s = goLive()
      advance(20_000)
      s.receive({ t: 'pong' })
      expect(left().length, end).toBeGreaterThan(0)
      if (end === 'stop') client.stop()
      else if (end === 'offline') client.setOnline(false)
      else if (end === 'refused') s.receive({ t: 'error', code: 'agent-in-use', message: 'no' })
      else s.receive({ t: 'error', code: 'gone', message: 'document notes was deleted' })
      expect(left(), end).toEqual([])
      // Nothing comes back later either.
      advance(120_000)
      expect(left(), end).toEqual([])
      expect(s.sent.filter((m) => m.t === 'ping').length, end).toBe(1)
    }
  })

  it('sends no ping and never gives up on a quiet link when the watch is switched off', () => {
    const { client, goLive, due, timers } = harness()
    const s = goLive()
    expect(due()).toEqual([])
    expect(timers).toEqual([])
    client.resume()
    expect(s.take()).toEqual([])
    expect(client.status).toBe('live')
  })

  it('gives a socket that has been opening for more than 30 seconds one new attempt, and no more', () => {
    const { client, sockets, advance } = timed()
    client.start()
    advance(10_000)
    client.resume()
    expect(sockets).toHaveLength(1)
    // A phone that slept: the attempt began long ago and nothing will say whether it failed.
    advance(30_000)
    client.resume()
    expect(sockets).toHaveLength(2)
    expect(sockets[0]!.closed).toBe(true)
    client.resume()
    expect(sockets).toHaveLength(2)
  })

  it('sends no ping while no socket is open, and connects on resume instead of waiting for the retry', () => {
    const { client, sockets, socket, goLive } = timed()
    client.resume()
    expect(sockets).toEqual([])
    const s = goLive()
    s.drop()
    client.resume()
    expect(sockets).toHaveLength(2)
    expect(s.take()).toEqual([])
    // The new socket is not open yet, so there is nothing to ping.
    expect(socket().take()).toEqual([])
    client.resume()
    expect(sockets).toHaveLength(2)
    expect(socket().take()).toEqual([])
  })
})

describe('resume, for a page that is shown again', () => {
  it('connects at once while a retry is waiting, and the cancelled retry opens no second socket', () => {
    const { client, sockets, socket, goLive, due } = harness()
    goLive()
    socket().drop()
    expect(due()).toHaveLength(1)
    client.resume()
    expect(sockets).toHaveLength(2)
    expect(due()).toEqual([])
    expect(client.status).toBe('connecting')
  })

  it('answers two calls in a row with one socket', () => {
    const { client, sockets, socket, goLive } = harness()
    goLive()
    socket().drop()
    client.resume()
    client.resume()
    expect(sockets).toHaveLength(2)
  })

  it('leaves a socket that is still opening alone, however often it is asked', () => {
    const { client, sockets, socket, due } = harness()
    client.start()
    client.resume()
    client.resume()
    expect(sockets).toHaveLength(1)
    expect(client.status).toBe('connecting')
    expect(due()).toEqual([])
    socket().open()
    socket().receive({ t: 'welcome', doc: 'notes', version: {}, ops: [] })
    expect(client.status).toBe('live')
  })

  it('does nothing after setOnline(false), also while a retry is waiting', () => {
    const { client, sockets, socket, goLive, due } = harness()
    goLive()
    socket().drop()
    client.setOnline(false)
    client.resume()
    expect(sockets).toHaveLength(1)
    expect(due()).toEqual([])
    expect(client.status).toBe('offline')
  })

  it('does nothing when refused, gone, stopped, or not started yet', () => {
    const notStarted = harness()
    notStarted.client.resume()
    expect(notStarted.sockets).toEqual([])

    const stopped = harness()
    stopped.goLive()
    stopped.client.stop()
    stopped.client.resume()
    expect(stopped.sockets).toHaveLength(1)
    expect(stopped.client.status).toBe('idle')

    const refused = harness()
    refused.goLive()
    refused.socket().receive({ t: 'error', code: 'agent-in-use', message: 'no' })
    refused.client.resume()
    expect(refused.sockets).toHaveLength(1)
    expect(refused.client.status).toBe('refused')

    const gone = harness()
    gone.goLive()
    gone.socket().receive({ t: 'error', code: 'gone', message: 'document notes was deleted' })
    gone.client.resume()
    expect(gone.sockets).toHaveLength(1)
    expect(gone.client.status).toBe('gone')
  })

  it('starts the retry delays again from the first one after a resume that connects', () => {
    const sockets: FakeSocket[] = []
    const waits: number[] = []
    let retry: () => void = () => {}
    const client = new SyncClient({
      url: 'ws://relay.test',
      docName: 'notes',
      doc: new Doc('ann'),
      retry: { baseMs: 10, maxMs: 40 },
      createSocket: (url, handlers) => {
        const s = new FakeSocket(url, handlers)
        sockets.push(s)
        return s
      },
      setTimer: (fn, ms) => {
        waits.push(ms)
        retry = fn
        return fn
      },
      clearTimer: () => {},
    })
    client.start()
    for (let attempt = 0; attempt < 3; attempt++) {
      sockets.at(-1)!.drop()
      retry()
    }
    // The socket made by the last retry drops too, so the client is waiting again, at the cap.
    sockets.at(-1)!.drop()
    expect(waits).toEqual([10, 20, 40, 40])
    client.resume()
    expect(sockets).toHaveLength(5)
    sockets.at(-1)!.drop()
    expect(waits.at(-1)).toBe(10)
  })
})

describe('another protocol version', () => {
  it('stops with a refusal when the relay answers in another protocol version, and does not retry', () => {
    const { client, statuses, sockets, socket, due } = harness()
    client.start()
    socket().open()
    // What a newer relay sends to an older page: an error this page cannot even read, because its version differs.
    socket().receiveRaw(JSON.stringify({ v: PROTOCOL_VERSION + 1, algorithm: 'fuguemax', t: 'error', code: 'unsupported-version', message: 'expected protocol version 99' }))
    expect(client.status).toBe('refused')
    expect(statuses.at(-1)?.[1]).toMatch(/^unsupported-version/)
    expect(socket().closed).toBe(true)
    socket().drop()
    expect(due()).toEqual([])
    expect(sockets).toHaveLength(1)
  })

  it('still starts over on any other frame it cannot read', () => {
    const { client, socket, due } = harness()
    client.start()
    socket().open()
    socket().receiveRaw('not json')
    expect(client.status).toBe('connecting')
    expect(due()).toHaveLength(1)
  })
})

describe('refusal', () => {
  for (const code of ['algorithm-mismatch', 'agent-in-use', 'bad-message', 'unsupported-version'] as const) {
    it(`does not retry after ${code}`, () => {
      const { client, statuses, sockets, socket, due } = harness()
      client.start()
      socket().open()
      socket().receive({ t: 'error', code, message: 'no' })
      expect(client.status).toBe('refused')
      expect(statuses.at(-1)).toEqual(['refused', `${code}: no`])
      expect(socket().closed).toBe(true)
      // The relay closing its end afterwards changes nothing.
      socket().drop()
      expect(due()).toEqual([])
      expect(sockets).toHaveLength(1)
      expect(client.status).toBe('refused')
    })
  }

  it('reports the reason of an algorithm mismatch from the text of the error, which names no algorithm itself', () => {
    const { client, statuses, socket, due } = harness()
    client.start()
    socket().open()
    socket().receive({ t: 'error', code: 'algorithm-mismatch', message: 'document notes uses rga, not fuguemax' }, 'rga')
    expect(statuses.at(-1)).toEqual(['refused', 'algorithm-mismatch: document notes uses rga, not fuguemax'])
    expect(due()).toEqual([])
    expect(client.status).toBe('refused')
  })

  it('refuses a relay that answers with another algorithm, without applying its ops', () => {
    const { doc, client, socket, due } = harness()
    client.start()
    socket().open()
    const foreign = new Doc('bob', { integrate: rgaIntegrate }).insert(0, 'x')
    socket().receive({ t: 'welcome', doc: 'notes', version: { bob: 1 }, ops: foreign }, 'rga')
    expect(client.status).toBe('refused')
    expect(doc.text()).toBe('')
    expect(due()).toEqual([])
  })

  it('tries again when switched offline and back on', () => {
    const { client, sockets, socket } = harness()
    client.start()
    socket().open()
    socket().receive({ t: 'error', code: 'agent-in-use', message: 'no' })
    client.setOnline(false)
    client.setOnline(true)
    expect(sockets).toHaveLength(2)
    expect(client.status).toBe('connecting')
  })
})

describe('stop', () => {
  it('closes the socket, cancels the retry and stops watching the document', async () => {
    const { doc, client, sockets, goLive, due, pendings } = harness()
    const s = goLive()
    client.stop()
    expect(s.closed).toBe(true)
    expect(client.status).toBe('idle')
    doc.insert(0, 'x')
    await tick()
    expect(s.take()).toEqual([])
    expect(pendings).toEqual([])
    s.drop()
    expect(due()).toEqual([])
    expect(sockets).toHaveLength(1)
  })

  it('cancels a retry that is already scheduled', () => {
    const { client, goLive, due, sockets } = harness()
    goLive().drop()
    expect(due()).toHaveLength(1)
    client.stop()
    expect(due()).toEqual([])
    expect(sockets).toHaveLength(1)
  })

  it('can be started again', () => {
    const { client, goLive, sockets } = harness()
    goLive()
    client.stop()
    client.start()
    expect(sockets).toHaveLength(2)
    expect(client.status).toBe('connecting')
  })
})

describe('snapshot in the welcome', () => {
  /** A document other replicas wrote, as a relay would hand it over: a snapshot, then the ops after it. */
  const served = () => {
    const author = new Doc('bob')
    author.insert(0, 'hello')
    author.delete(0, 1)
    const snapshot = author.snapshot()
    const tail = author.insert(4, '!')
    return { author, snapshot, tail }
  }

  it('loads the snapshot, applies the ops after it, and sends nothing back', () => {
    const { doc, client, socket } = harness()
    const { author, snapshot, tail } = served()
    client.start()
    socket().open()
    socket().take()
    socket().receive({ t: 'welcome', doc: 'notes', version: author.version(), ops: tail, snapshot })
    expect(doc.text()).toBe('ello!')
    expect(doc.itemIds()).toEqual(author.itemIds())
    expect(socket().take()).toEqual([])
    expect(client.status).toBe('live')
    expect(client.pending).toBe(0)
  })

  it('keeps syncing edits made on top of a snapshot, across a reconnect', async () => {
    const { doc, client, socket, fire } = harness()
    const { author, snapshot, tail } = served()
    client.start()
    socket().open()
    socket().receive({ t: 'welcome', doc: 'notes', version: author.version(), ops: tail, snapshot })
    socket().take()
    const mine = doc.insert(0, 'X')
    await tick()
    expect(socket().take()).toEqual([{ ...envelope, t: 'ops', ops: mine }])

    // The relay never acked: the next handshake sends the edit again.
    socket().drop()
    fire()
    socket().open()
    expect(socket().take()).toEqual([{ ...handshake, t: 'hello', doc: 'notes', agent: 'ann', version: { bob: 7, ann: 1 } }])
    socket().receive({ t: 'welcome', doc: 'notes', version: author.version(), ops: [] })
    expect(socket().take()).toEqual([{ ...envelope, t: 'ops', ops: mine }])
    expect(client.status).toBe('live')
  })

  it('asks again when an edit was made before the snapshot arrived', () => {
    const { doc, client, socket, fire, statuses } = harness()
    const { author, snapshot, tail } = served()
    client.start()
    socket().open()
    expect(socket().take()).toEqual([expect.objectContaining({ t: 'hello', version: {} })])
    const mine = doc.insert(0, 'X')
    const first = socket()
    first.receive({ t: 'welcome', doc: 'notes', version: author.version(), ops: tail, snapshot })
    expect(first.closed).toBe(true)
    expect(doc.text()).toBe('X')
    expect(client.status).toBe('connecting')

    fire()
    socket().open()
    expect(socket().take()).toEqual([expect.objectContaining({ t: 'hello', version: { ann: 1 } })])
    socket().receive({ t: 'welcome', doc: 'notes', version: author.version(), ops: author.allOps() })
    expect(socket().take()).toEqual([{ ...envelope, t: 'ops', ops: mine }])
    expect(doc.text()).toBe('Xello!')
    expect(statuses.at(-1)).toEqual(['live'])
  })

  it('counts only what is above the version the relay is known to hold, from the start', () => {
    const { doc, client } = harness()
    const { snapshot } = served()
    doc.loadSnapshot(snapshot)
    const held = doc.version()
    doc.insert(0, 'new')
    client.start(held)
    expect(client.pending).toBe(3)
  })

  it('waits and tries again when the relay asks for ops from before the snapshot', () => {
    const { doc, client, socket, fire, statuses, due } = harness()
    const { author, snapshot, tail } = served()
    client.start()
    socket().open()
    socket().receive({ t: 'welcome', doc: 'notes', version: author.version(), ops: tail, snapshot })
    socket().drop()
    fire()
    socket().open()
    socket().take()
    // A relay whose log is gone: it holds nothing and expects the client to fill it in.
    socket().receive({ t: 'welcome', doc: 'notes', version: {}, ops: [] })
    expect(client.status).toBe('connecting')
    expect(statuses.at(-1)?.[1]).toMatch(/lacks ops/)
    expect(socket().closed).toBe(true)
    expect(due()).toHaveLength(1)
    expect(doc.text()).toBe('ello!')
    // Once a client that holds the whole history has filled the log in again, the next try goes through.
    fire()
    socket().open()
    socket().take()
    socket().receive({ t: 'welcome', doc: 'notes', version: author.version(), ops: [] })
    expect(client.status).toBe('live')
    expect(client.pending).toBe(0)
  })
})

describe('start over in the welcome', () => {
  /**
   * A client that synced "hello" and then lost its connection, and the author
   * who went on without it. Returns what a relay sends a client it can no
   * longer bring up to date with ops: a snapshot and the ops after it.
   */
  const away = () => {
    const h = harness()
    const author = new Doc('bob')
    const first = author.insert(0, 'hello')
    h.goLive(first, author.version()).drop()
    author.delete(0, 1)
    const snapshot = author.snapshot()
    const tail = author.insert(4, '?')
    return { ...h, author, snapshot, tail }
  }

  it('starts the document over, keeps the unsent edits, sends them and goes live', () => {
    const { doc, client, socket, fire, startedOver, author, snapshot, tail, pendings } = away()
    const mine = doc.insert(5, '!')
    expect(client.pending).toBe(1)
    fire()
    socket().open()
    expect(socket().take()).toEqual([{ ...handshake, t: 'hello', doc: 'notes', agent: 'ann', version: { bob: 5, ann: 1 } }])
    socket().receive({ t: 'welcome', doc: 'notes', version: author.version(), ops: tail, snapshot, startOver: true })

    expect(startedOver.times).toBe(1)
    expect(socket().take()).toEqual([{ ...envelope, t: 'ops', ops: mine }])
    expect(client.status).toBe('live')
    author.applyAll(mine)
    expect(doc.text()).toBe(author.text())
    expect(doc.itemIds()).toEqual(author.itemIds())
    // The unsent edit still counts until the relay acks it.
    expect(client.pending).toBe(1)
    socket().receive({ t: 'ack', version: { ann: 1 } })
    expect(client.pending).toBe(0)
    expect(pendings).toEqual([1, 0])
  })

  it('sends nothing back when the document holds nothing that the relay lacks', () => {
    const { doc, client, socket, fire, startedOver, author, snapshot, tail } = away()
    fire()
    socket().open()
    socket().take()
    socket().receive({ t: 'welcome', doc: 'notes', version: author.version(), ops: tail, snapshot, startOver: true })
    expect(startedOver.times).toBe(1)
    expect(socket().take()).toEqual([])
    expect(client.status).toBe('live')
    expect(doc.text()).toBe('ello?')
    expect(doc.itemIds()).toEqual(author.itemIds())
  })

  it('keeps an edit made between the hello and the welcome', () => {
    const { doc, socket, fire, author, snapshot, tail } = away()
    fire()
    socket().open()
    socket().take()
    const late = doc.insert(0, '>')
    socket().receive({ t: 'welcome', doc: 'notes', version: author.version(), ops: tail, snapshot, startOver: true })
    expect(socket().take()).toEqual([{ ...envelope, t: 'ops', ops: late }])
    expect(doc.text()).toBe('>ello?')
  })

  it('goes on syncing afterwards: edits go out and ops come in', async () => {
    const { doc, socket, fire, author, snapshot, tail } = away()
    fire()
    socket().open()
    socket().receive({ t: 'welcome', doc: 'notes', version: author.version(), ops: tail, snapshot, startOver: true })
    socket().take()
    const mine = doc.insert(0, 'A')
    await tick()
    expect(socket().take()).toEqual([{ ...envelope, t: 'ops', ops: mine }])
    socket().receive({ t: 'ops', ops: author.insert(0, 'B') })
    author.applyAll(mine)
    expect(doc.text()).toBe(author.text())
  })

  it('cannot fill a lost log in again after starting over: it waits for a client that can', () => {
    const { doc, client, socket, fire, statuses, author, snapshot, tail } = away()
    doc.insert(5, '!')
    fire()
    socket().open()
    socket().receive({ t: 'welcome', doc: 'notes', version: author.version(), ops: tail, snapshot, startOver: true })
    expect(client.status).toBe('live')
    const text = doc.text()
    // The relay loses everything. This document now holds "hello" only inside the snapshot it started over from.
    socket().drop()
    fire()
    socket().open()
    socket().take()
    socket().receive({ t: 'welcome', doc: 'notes', version: {}, ops: [] })
    expect(client.status).toBe('connecting')
    expect(statuses.at(-1)?.[1]).toMatch(/lacks ops/)
    expect(doc.text()).toBe(text)
  })

  it('waits and tries again when it cannot start over without losing text, and changes nothing', () => {
    const { doc, client, socket, fire, statuses, due, startedOver } = harness()
    const author = new Doc('bob')
    author.insert(0, 'hello')
    const early = author.snapshot()
    author.insert(5, ' there')
    // This client began as the later snapshot. It cannot hand over single ops from below it.
    client.start()
    socket().open()
    socket().receive({ t: 'welcome', doc: 'notes', version: author.version(), ops: [], snapshot: author.snapshot() })
    socket().drop()
    doc.insert(0, 'X')
    fire()
    socket().open()
    socket().take()
    // A relay that lost the end of its log and is back at the earlier snapshot.
    socket().receive({ t: 'welcome', doc: 'notes', version: { bob: 5 }, ops: [], snapshot: early, startOver: true })
    expect(startedOver.times).toBe(0)
    expect(client.status).toBe('connecting')
    expect(statuses.at(-1)?.[1]).toMatch(/lacks ops/)
    expect(socket().closed).toBe(true)
    expect(due()).toHaveLength(1)
    expect(doc.text()).toBe('Xhello there')
    // Once the log is whole again, the next try goes through as a plain handshake.
    fire()
    socket().open()
    socket().take()
    socket().receive({ t: 'welcome', doc: 'notes', version: author.version(), ops: [] })
    expect(client.status).toBe('live')
    expect(client.pending).toBe(1)
  })
})

describe('what the relay holds', () => {
  it('reports the version of every welcome and every ack', async () => {
    const { doc, ackeds, goLive } = harness()
    const s = goLive([], { bob: 3 })
    expect(ackeds).toEqual([{ bob: 3 }])
    doc.insert(0, 'ab')
    await tick()
    s.receive({ t: 'ack', version: { ann: 2 } })
    expect(ackeds).toEqual([{ bob: 3 }, { ann: 2 }])
  })

  it('counts ops restored under an earlier replica ID as pending until the relay holds them', () => {
    const { doc, client, pendings, socket } = harness()
    // What an offline queue puts back after a reload: edits of the page that was closed.
    const earlier = new Doc('ann-before-reload').insert(0, 'abc')
    doc.applyAll(earlier)
    doc.insert(3, 'd')
    expect(client.pending).toBe(4)

    client.start()
    socket().open()
    socket().take()
    socket().receive({ t: 'welcome', doc: 'notes', version: {}, ops: [] })
    expect(socket().take()).toEqual([{ ...envelope, t: 'ops', ops: doc.allOps() }])
    expect(client.pending).toBe(4)
    socket().receive({ t: 'ack', version: { 'ann-before-reload': 3, ann: 1 } })
    expect(client.pending).toBe(0)
    expect(pendings.at(-1)).toBe(0)
  })

  it('does not count ops as pending when the relay itself sent them, whoever made them', () => {
    const { doc, client, goLive } = harness()
    const s = goLive()
    const remote = new Doc('bob').insert(0, 'xyz')
    s.receive({ t: 'ops', ops: remote })
    expect(doc.text()).toBe('xyz')
    expect(client.pending).toBe(0)
    // Still none after a drop: the relay is known to hold them.
    s.drop()
    expect(client.pending).toBe(0)
  })
})

describe('presence', () => {
  const at = (seq: number): PresenceState => ({ head: { agent: 'ann', seq }, anchor: { agent: 'ann', seq } })
  const presence = (state: PresenceState | null) => ({ ...envelope, t: 'presence', agent: 'ann', state })

  it('sends its presence once per tick while live, after the ops of that tick', async () => {
    const { doc, client, goLive } = harness()
    const s = goLive()
    const ops = doc.insert(0, 'ab')
    client.setPresence(at(0))
    client.setPresence(at(1))
    expect(s.take()).toEqual([])
    await tick()
    expect(s.take()).toEqual([{ ...envelope, t: 'ops', ops }, presence(at(1))])

    // Setting the same place again sends nothing.
    client.setPresence(at(1))
    await tick()
    expect(s.take()).toEqual([])
  })

  it('repeats its presence every heartbeat while live, and stops when it is cleared', async () => {
    const { client, goLive, fire, due } = harness()
    const s = goLive()
    client.setPresence(at(0))
    await tick()
    s.take()
    expect(fire()).toBe(15_000)
    expect(s.take()).toEqual([presence(at(0))])
    expect(fire()).toBe(15_000)
    expect(s.take()).toEqual([presence(at(0))])

    client.setPresence(null)
    await tick()
    expect(s.take()).toEqual([presence(null)])
    expect(due()).toEqual([])
  })

  it('keeps its presence while disconnected and sends it after the next welcome', async () => {
    const { client, goLive, fire, socket, due } = harness()
    const s = goLive()
    client.setPresence(at(0))
    await tick()
    s.drop()
    // Only the retry is due: the heartbeat stopped with the connection.
    expect(due()).toHaveLength(1)
    client.setPresence(at(1))
    await tick()
    fire()
    socket().open()
    socket().take()
    socket().receive({ t: 'welcome', doc: 'notes', version: {}, ops: [] })
    expect(socket().take()).toEqual([presence(at(1))])
    expect(due()).toHaveLength(1)
  })

  it('sends no presence before it is live or when none was set', async () => {
    const { client, socket, goLive, due } = harness()
    client.start()
    client.setPresence(at(0))
    await tick()
    socket().open()
    expect(socket().take().map((m) => m.t)).toEqual(['hello'])
    client.setPresence(null)
    goLive()
    await tick()
    expect(socket().take()).toEqual([])
    expect(due()).toEqual([])
  })

  it('reports the presence of other clients', () => {
    const { seen, goLive } = harness()
    const s = goLive()
    const there: PresenceState = { head: { agent: 'bob', seq: 4 }, anchor: null }
    s.receive({ t: 'presence', agent: 'bob', state: there })
    s.receive({ t: 'presence', agent: 'bob', state: null })
    expect(seen).toEqual([['bob', there], ['bob', null]])
  })

  it('stops the heartbeat when stopped or switched offline', async () => {
    const { client, goLive, due } = harness()
    goLive()
    client.setPresence(at(0))
    await tick()
    expect(due()).toHaveLength(1)
    client.setOnline(false)
    expect(due()).toEqual([])
    client.stop()
    expect(due()).toEqual([])
  })
})

describe('document title', () => {
  it('reports the title of every welcome, and null for a document with none', () => {
    const { client, socket, titles, statuses } = harness()
    client.start()
    socket().open()
    socket().receive({ t: 'welcome', doc: 'notes', version: {}, ops: [], meta: { title: 'Kế hoạch' } })
    expect(titles).toEqual(['Kế hoạch'])
    // The title is known by the time the page hears that it is live.
    expect(statuses.at(-1)).toEqual(['live'])
    socket().drop()
    client.setOnline(false)
    client.setOnline(true)
    socket().open()
    socket().receive({ t: 'welcome', doc: 'notes', version: {}, ops: [] })
    expect(titles).toEqual(['Kế hoạch', null])
  })

  it('reports a rename by anyone, its own included', () => {
    const { goLive, titles } = harness()
    const s = goLive()
    s.receive({ t: 'meta', title: 'From bob' })
    expect(titles).toEqual([null, 'From bob'])
  })

  it('sends a rename only while live, trimmed, and does not report it before the relay does', () => {
    const { client, goLive, titles } = harness()
    expect(client.rename('Too early')).toBe(false)
    const s = goLive()
    expect(client.rename('  Plan  ')).toBe(true)
    expect(s.take()).toEqual([{ ...envelope, t: 'meta', title: 'Plan' }])
    expect(titles).toEqual([null])
    client.setOnline(false)
    expect(client.rename('While offline')).toBe(false)
  })

  it('sends nothing for a title the relay would refuse', () => {
    const { client, goLive } = harness()
    const s = goLive()
    for (const bad of ['', '   ', 'x'.repeat(201), 'two\nlines']) expect(client.rename(bad), JSON.stringify(bad)).toBe(false)
    expect(s.take()).toEqual([])
  })

  it('does not queue a rename: one made while the connection is down is not sent later', () => {
    const { client, goLive, socket } = harness()
    const first = goLive()
    first.drop()
    expect(client.rename('Lost')).toBe(false)
    client.setOnline(false)
    client.setOnline(true)
    socket().open()
    socket().receive({ t: 'welcome', doc: 'notes', version: {}, ops: [] })
    expect(socket().take().filter((m) => m.t === 'meta')).toEqual([])
  })
})

describe('a large document that arrives in parts', () => {
  /** What a relay holds: a document of five runs as a snapshot, cut into five parts, and two ops after it. */
  const relayState = (): { snapshot: Snapshot; parts: SnapshotRun[][]; after: Op[]; source: Doc } => {
    const source = new Doc('writer')
    for (const word of ['one ', 'two ', 'three ', 'four ', 'five ']) source.insert(0, word)
    const snapshot = source.snapshot()
    const parts = welcomeParts(snapshot.runs, 1)!
    expect(parts).toHaveLength(5)
    const after = source.insert(source.length, '!?')
    return { snapshot, parts, after, source }
  }
  const head = (snapshot: Snapshot): Snapshot => ({ ...snapshot, runs: [] })
  /** Open the newest socket and send it the welcome that names five parts. */
  const begin = (h: ReturnType<typeof harness>, relay: ReturnType<typeof relayState>, extra: { startOver?: true } = {}): FakeSocket => {
    if (h.client.status === 'idle') h.client.start()
    const s = h.socket()
    s.open()
    s.receive({ t: 'welcome', doc: 'notes', version: relay.source.version(), ops: relay.after, snapshot: head(relay.snapshot), parts: 5, ...extra })
    return s
  }
  const part = (s: FakeSocket, relay: ReturnType<typeof relayState>, index: number): void => s.receive({ t: 'welcome-part', index, runs: relay.parts[index]! })

  it('loads apart from the document on screen, says how far it is, and goes live after the last part', () => {
    const h = harness('reader')
    const relay = relayState()
    const heard: TextChange[] = []
    h.doc.onChange((change) => heard.push(change))
    const s = begin(h, relay)
    for (let i = 0; i < 4; i++) part(s, relay, i)
    // Four of five parts in: nothing on screen yet, not live, nothing sent.
    expect(h.doc.text()).toBe('')
    expect(heard).toEqual([])
    expect(h.client.status).toBe('syncing')
    expect(h.loadings).toEqual([[0, 5], [1, 5], [2, 5], [3, 5], [4, 5]])
    expect(h.startedOver.times).toBe(0)
    expect(s.take().map((m) => m.t)).toEqual(['hello'])
    part(s, relay, 4)
    expect(h.doc.text()).toBe(relay.source.text())
    expect(heard).toEqual([{ kind: 'load', text: relay.source.text(), local: false }])
    expect(h.client.status).toBe('live')
    expect(h.loadings.at(-1)).toEqual([5, 5])
    expect(h.startedOver.times).toBe(1)
    expect(h.doc.snapshot()).toEqual(relay.source.snapshot())
    // The relay holds everything this client holds, so nothing is sent back.
    expect(s.take()).toEqual([])
    expect(h.ackeds.at(-1)).toEqual(relay.source.version())
    // The load is over: an op that comes now goes straight into the document on screen.
    s.receive({ t: 'ops', ops: relay.source.insert(0, 'now ') })
    expect(h.doc.text()).toBe(relay.source.text())
    expect(heard.length).toBeGreaterThan(1)
  })

  it('starts over from hello when the socket closes after part 2 of 5, and ends with the full document, no op twice', () => {
    const h = harness('reader')
    const relay = relayState()
    const heard: TextChange[] = []
    h.doc.onChange((change) => heard.push(change))
    const first = begin(h, relay)
    part(first, relay, 0)
    part(first, relay, 1)
    first.drop()
    expect(h.doc.text()).toBe('')
    expect(h.doc.version()).toEqual({})
    expect(h.client.status).toBe('connecting')
    h.fire()
    const second = begin(h, relay)
    // The new hello claims nothing: nothing of the first try was kept.
    expect(second.take()).toEqual([{ ...handshake, t: 'hello', doc: 'notes', agent: 'reader', version: {} }])
    for (let i = 0; i < 5; i++) part(second, relay, i)
    expect(h.client.status).toBe('live')
    expect(h.doc.snapshot()).toEqual(relay.source.snapshot())
    expect(heard).toEqual([{ kind: 'load', text: relay.source.text(), local: false }])
    // A part of the first try that turns up late does nothing.
    part(first, relay, 2)
    expect(h.doc.snapshot()).toEqual(relay.source.snapshot())
  })

  it('keeps what is typed while the parts arrive, and sends it once live', async () => {
    const h = harness('reader')
    const relay = relayState()
    const s = begin(h, relay)
    part(s, relay, 0)
    const typed = h.doc.insert(0, 'mine ')
    expect(h.doc.text()).toBe('mine ')
    for (let i = 1; i < 5; i++) part(s, relay, i)
    expect(h.client.status).toBe('live')
    expect(h.doc.text()).toContain('mine ')
    expect(h.doc.length).toBe(relay.source.length + 5)
    await tick()
    const sent = s.take().filter((m) => m.t === 'ops')
    expect(sent.flatMap((m) => (m.t === 'ops' ? m.ops : []))).toEqual(typed)
    // A document that takes the relay's ops and the typed ops ends the same.
    const check = new Doc('check')
    check.loadSnapshot(relay.snapshot)
    check.applyAll(relay.after)
    check.applyAll(typed)
    expect(h.doc.text()).toBe(check.text())
  })

  it('applies ops that come during the parts after the last part, once', async () => {
    const h = harness('reader')
    const relay = relayState()
    const s = begin(h, relay)
    part(s, relay, 0)
    const later = relay.source.insert(0, '>> ')
    s.receive({ t: 'ops', ops: later })
    expect(h.doc.text()).toBe('')
    for (let i = 1; i < 5; i++) part(s, relay, i)
    expect(h.doc.text()).toBe(relay.source.text())
    expect(h.doc.snapshot()).toEqual(relay.source.snapshot())
    // The relay sent those ops, so it holds them: none is pending and none goes back.
    expect(h.client.pending).toBe(0)
    expect(h.pendings).toEqual([])
    expect(h.ackeds.at(-1)).toEqual(relay.source.version())
    await tick()
    expect(s.take().map((m) => m.t)).toEqual(['hello'])
  })

  it('asks again when a part comes out of order, unasked, or malformed, and shows nothing of it', () => {
    const relay = relayState()
    const cases: Array<[string, (s: FakeSocket) => void]> = [
      ['the second part first', (s) => part(s, relay, 1)],
      ['a part twice', (s) => (part(s, relay, 0), part(s, relay, 0))],
      ['a run that is no run', (s) => s.receive({ t: 'welcome-part', index: 0, runs: [{ agent: 'x' } as unknown as SnapshotRun] })],
      ['a run of another snapshot', (s) => (part(s, relay, 0), s.receive({ t: 'welcome-part', index: 1, runs: relay.parts[0]! }))],
      ['a second welcome', (s) => s.receive({ t: 'welcome', doc: 'notes', version: {}, ops: [] })],
    ]
    for (const [name, wrong] of cases) {
      const h = harness('reader')
      const s = begin(h, relay)
      wrong(s)
      expect(s.closed, name).toBe(true)
      expect(h.client.status, name).toBe('connecting')
      expect(h.doc.text(), name).toBe('')
      // The retry works.
      h.fire()
      const again = begin(h, relay)
      for (let i = 0; i < 5; i++) part(again, relay, i)
      expect(h.doc.text(), name).toBe(relay.source.text())
    }
    // A part with no welcome before it.
    const h = harness('reader')
    h.client.start()
    h.socket().open()
    part(h.socket(), relay, 0)
    expect(h.socket().closed).toBe(true)
    // And a part after the last one.
    const done = harness('reader')
    const s = begin(done, relay)
    for (let i = 0; i < 5; i++) part(s, relay, i)
    part(s, relay, 5)
    expect(done.client.status).toBe('connecting')
  })

  it('starts over in parts as it does from one frame', () => {
    const relay = relayState()
    // The client holds an op of its own that the relay never saw, and claims a version behind the relay's log.
    const whole = new Doc('reader')
    const mine = whole.insert(0, 'kept ')
    expect(whole.startOver(relay.snapshot, relay.after)).toBe(true)

    const h = harness('reader')
    h.doc.applyAll(mine)
    const s = begin(h, relay, { startOver: true })
    for (let i = 0; i < 5; i++) part(s, relay, i)
    expect(h.client.status).toBe('live')
    expect(h.startedOver.times).toBe(1)
    expect(h.doc.snapshot()).toEqual(whole.snapshot())
  })
})

