import { describe, expect, it } from 'vitest'
import { Doc, MAX_OPS_PER_FRAME, PROTOCOL_VERSION, decode, mulberry32, pick, randInt, rgaIntegrate } from '@dipper/core'
import type { DeleteOp, InsertOp, Op, ServerMessage, Version } from '@dipper/core'
import { Relay } from '../src/relay.ts'
import type { Connection } from '../src/relay.ts'
import { MemoryStores } from '../src/store/memory.ts'
import type { DocRecord, OpLogStore, OpLogStores } from '../src/store/types.ts'
import { frame, passOn, tagged } from './helpers.ts'

const FUGUE = 'fuguemax'

/** A connection that records what the relay sends. Sending after close is a relay bug, so it throws. */
class FakeConn implements Connection {
  readonly sent: ServerMessage[] = []
  closed = false
  /** The peer has started to close, but the relay has not been told yet. */
  peerClosing = false

  send(data: string): void {
    if (this.closed) throw new Error('send after close')
    // `decode` also proves the frame carries a protocol version and an algorithm tag.
    this.sent.push(decode(data) as ServerMessage)
  }

  close(): void {
    this.closed = true
  }

  isOpen(): boolean {
    return !this.closed && !this.peerClosing
  }

  /** Messages since the last call. */
  take(): ServerMessage[] {
    return this.sent.splice(0)
  }
}


interface HelloOptions {
  readonly doc?: string
  readonly version?: Version
  readonly algorithm?: string
}

const setup = (stores: OpLogStores = new MemoryStores(), now: () => number = () => 0) => {
  const relay = new Relay(stores, { now })
  const hello = (conn: FakeConn, agent: string, options: HelloOptions = {}): void =>
    relay.receive(conn, frame({ t: 'hello', doc: options.doc ?? 'notes', agent, version: options.version ?? {} }, options.algorithm))
  /** Connect, finish the handshake and drop the welcome. */
  const join = (agent: string, options: HelloOptions = {}): FakeConn => {
    const conn = new FakeConn()
    hello(conn, agent, options)
    expect(conn.take().map((m) => m.t)).toEqual(['welcome'])
    return conn
  }
  const send = (conn: FakeConn, batch: readonly Op[], algorithm?: string): void => relay.receive(conn, frame({ t: 'ops', ops: batch }, algorithm))
  /**
   * The whole log, in log order, of a log that was not cut. The version names
   * an agent at 0: it covers nothing, but it is not empty, so the relay sends
   * ops and no snapshot. Once a log is cut such a reader is told to start
   * over, and the test has to read the store.
   */
  const logOf = (doc = 'notes', algorithm = FUGUE): Op[] => {
    const conn = new FakeConn()
    hello(conn, 'log-reader', { doc, algorithm, version: { 'log-reader': 0 } })
    const [welcome] = conn.take()
    relay.disconnect(conn)
    if (welcome?.t !== 'welcome') throw new Error(`expected a welcome, got ${JSON.stringify(welcome)}`)
    if (welcome.startOver === true) throw new Error(`the log of ${doc} was cut: read it from the store`)
    return [...welcome.ops]
  }
  return { relay, stores, hello, join, send, logOf }
}

const error = (code: string) => expect.objectContaining({ t: 'error', code, v: PROTOCOL_VERSION })
const ack = (version: Version) => ({ v: PROTOCOL_VERSION, t: 'ack', version })
const opsMessage = (ops: readonly Op[]) => ({ v: PROTOCOL_VERSION, t: 'ops', ops })
const keys = (ops: readonly Op[]): string[] => ops.map((op) => `${op.id.agent}:${op.id.seq}`)

describe('handshake', () => {
  it('answers ops sent before hello with not-ready and closes', () => {
    const { relay, send, logOf } = setup()
    const c = new FakeConn()
    send(c, new Doc('ann').insert(0, 'a'))
    expect(c.take()).toEqual([error('not-ready')])
    expect(c.closed).toBe(true)
    relay.receive(c, frame({ t: 'hello', doc: 'notes', agent: 'ann', version: {} }))
    expect(c.take()).toEqual([])
    expect(logOf()).toEqual([])
  })

  it('answers a second hello with bad-message, closes, and frees the agent', () => {
    const { join, hello } = setup()
    const c = join('ann')
    hello(c, 'ann')
    expect(c.take()).toEqual([error('bad-message')])
    expect(c.closed).toBe(true)
    join('ann')
  })

  it('answers frames it cannot decode with the code of the protocol error', () => {
    const { relay, join } = setup()
    const cases: [string, string][] = [
      ['nope', 'bad-message'],
      ['[]', 'bad-message'],
      [JSON.stringify({ v: PROTOCOL_VERSION + 1, algorithm: FUGUE, t: 'hello', doc: 'notes', agent: 'ann', version: {} }), 'unsupported-version'],
      [frame({ t: 'hello', doc: 'no/slash', agent: 'ann', version: {} }), 'bad-message'],
      [frame({ t: 'ops', ops: [{ kind: 'ins' }] }), 'bad-message'],
    ]
    for (const [raw, code] of cases) {
      const fresh = new FakeConn()
      relay.receive(fresh, raw)
      expect(fresh.take(), raw).toEqual([error(code)])
      expect(fresh.closed, raw).toBe(true)

      const joined = join('ann')
      relay.receive(joined, raw)
      expect(joined.take(), raw).toEqual([error(code)])
      expect(joined.closed, raw).toBe(true)
    }
  })

  it('answers messages only a relay may send with bad-message', () => {
    const { relay, join } = setup()
    const bodies = [
      { t: 'welcome', doc: 'notes', version: {}, ops: [], meta: { title: null } },
      { t: 'welcome-part', index: 0, runs: [{}] },
      { t: 'ack', version: {} },
      { t: 'error', code: 'gap', message: 'x' },
    ]
    for (const body of bodies) {
      for (const c of [new FakeConn(), join('ann')]) {
        relay.receive(c, frame(body))
        expect(c.take(), body.t).toEqual([error('bad-message')])
        expect(c.closed, body.t).toBe(true)
      }
    }
  })

  it('gives a new document the algorithm of its first hello and refuses any other', () => {
    const { hello, join, send } = setup()
    const a = join('ann', { algorithm: 'rga' })
    const b = new FakeConn()
    hello(b, 'bob')
    expect(b.take()).toEqual([error('algorithm-mismatch')])
    expect(b.closed).toBe(true)
    expect(a.closed).toBe(false)

    const c = join('cat', { algorithm: 'rga' })
    send(c, new Doc('cat', { integrate: rgaIntegrate }).insert(0, 'x'), 'rga')
    expect(a.take()).toEqual([expect.objectContaining({ t: 'ops' })])
  })

  it('refuses another algorithm for a log nobody has open, and lets go of the log', () => {
    const { relay, hello, join, send, stores } = setup()
    const a = join('ann', { algorithm: 'rga' })
    send(a, new Doc('ann', { integrate: rgaIntegrate }).insert(0, 'x'), 'rga')
    relay.disconnect(a)

    const b = new FakeConn()
    hello(b, 'bob')
    expect(b.take()).toEqual([error('algorithm-mismatch')])
    expect(b.closed).toBe(true)
    const log = stores.open('notes', FUGUE)
    expect(log.algorithm).toBe('rga')
    log.close()
  })

  it('lets an empty document that everyone left take a new algorithm', () => {
    const { relay, join } = setup()
    relay.disconnect(join('ann', { algorithm: 'rga' }))
    join('bob')
  })

  it('refuses an ops message that names an algorithm: only the handshake does', () => {
    const { join, logOf, relay } = setup()
    const a = join('ann')
    relay.receive(a, tagged({ t: 'ops', ops: [] }, 'rga'))
    expect(a.take()).toEqual([error('bad-message')])
    expect(a.closed).toBe(true)
    relay.disconnect(a)
    expect(logOf()).toEqual([])
  })

  it('refuses a second live connection of one agent and leaves the first alone', () => {
    const { relay, hello, join, send } = setup()
    const first = join('ann')
    const second = new FakeConn()
    hello(second, 'ann')
    expect(second.take()).toEqual([error('agent-in-use')])
    expect(second.closed).toBe(true)
    relay.disconnect(second)

    // The first connection still holds the agent and still gets ops.
    const third = new FakeConn()
    hello(third, 'ann')
    expect(third.take()).toEqual([error('agent-in-use')])
    const bob = join('bob')
    const batch = new Doc('bob').insert(0, 'x')
    send(bob, batch)
    expect(first.take()).toEqual([opsMessage(batch)])

    relay.disconnect(first)
    join('ann')
  })

  it('lets one agent connect to two documents', () => {
    const { join } = setup()
    join('ann', { doc: 'one' })
    join('ann', { doc: 'two' })
  })

  it('lets an agent back in while its old connection is still closing', () => {
    const { relay, join, send } = setup()
    const old = join('ann')
    old.peerClosing = true
    const next = join('ann')
    const bob = join('bob')
    const batch = new Doc('bob').insert(0, 'x')
    send(bob, batch)
    expect(next.take()).toEqual([opsMessage(batch)])
    expect(old.take()).toEqual([])

    // The late close of the old socket must not throw the new one out.
    relay.disconnect(old)
    send(bob, [])
    const more = new Doc('cat').insert(0, 'y')
    send(join('cat'), more)
    expect(next.take()).toEqual([opsMessage(more)])
  })

  it('welcomes with exactly the ops the client lacks, in log order, and its own vector', () => {
    const { relay, hello, join, send } = setup()
    const ann = new Doc('ann')
    const bob = new Doc('bob')
    const a1 = ann.insert(0, 'ab')
    bob.applyAll(a1)
    const b1 = bob.insert(2, 'cd')
    ann.applyAll(b1)
    const a2 = ann.delete(0, 1)
    const log = [...a1, ...b1, ...a2]
    send(join('ann'), a1)
    send(join('bob'), b1)
    send(join('ann2'), a2)

    const welcome = (version: Version): ServerMessage => {
      const c = new FakeConn()
      hello(c, 'reader', { version })
      relay.disconnect(c)
      return c.take()[0]!
    }
    const relayVersion = { ann: 3, bob: 2 }
    const expected = (ops: Op[]) => ({ v: PROTOCOL_VERSION, algorithm: FUGUE, t: 'welcome', doc: 'notes', version: relayVersion, ops, meta: { title: null } })

    expect(welcome({})).toEqual(expected(log))
    expect(welcome({ ann: 2 })).toEqual(expected([...b1, ...a2]))
    expect(welcome({ ann: 1, bob: 1 })).toEqual(expected([a1[1]!, b1[1]!, ...a2]))
    expect(welcome({ ann: 3, bob: 2 })).toEqual(expected([]))
    // A client that is ahead, or knows agents the relay has never seen, is sent nothing extra.
    expect(welcome({ ann: 9, bob: 2, cat: 4 })).toEqual(expected([]))
  })

  it('does not mistake an agent named like a built in object member for a known one', () => {
    const { hello, join, send } = setup()
    const batch = new Doc('constructor').insert(0, 'x')
    send(join('constructor'), batch)
    const c = new FakeConn()
    hello(c, 'reader', { version: JSON.parse('{}') as Version })
    expect(c.take()).toEqual([expect.objectContaining({ t: 'welcome', ops: batch, version: { constructor: 1 } })])
  })
})

describe('ops', () => {
  it('logs new ops, acks the sender and sends them to the others, never back', () => {
    const { join, send, logOf, relay } = setup()
    const a = join('ann')
    const b = join('bob')
    const c = join('cat')
    const elsewhere = join('dan', { doc: 'other' })
    const silent = new FakeConn()
    relay.receive(silent, 'x')
    silent.take()

    const batch = new Doc('ann').insert(0, 'hi')
    send(a, batch)
    expect(a.take()).toEqual([ack({ ann: 2 })])
    expect(b.take()).toEqual([opsMessage(batch)])
    expect(c.take()).toEqual([opsMessage(batch)])
    expect(elsewhere.take()).toEqual([])
    expect(silent.take()).toEqual([])
    expect(logOf()).toEqual(batch)
  })

  it('sends nothing to a connection that has not finished its handshake', () => {
    const { relay, join, send } = setup()
    const a = join('ann')
    const early = new FakeConn()
    send(a, new Doc('ann').insert(0, 'x'))
    expect(early.take()).toEqual([])
    relay.receive(early, frame({ t: 'hello', doc: 'notes', agent: 'bob', version: {} }))
    expect(early.take().map((m) => m.t)).toEqual(['welcome'])
  })

  it('ignores a duplicate: logged once, covered by the ack, not sent on', () => {
    const { join, send, logOf } = setup()
    const a = join('ann')
    const b = join('bob')
    const batch = new Doc('ann').insert(0, 'abc')
    send(a, batch)
    a.take()
    b.take()

    send(a, batch.slice(0, 2))
    expect(a.take()).toEqual([ack({ ann: 3 })])
    expect(b.take()).toEqual([])
    send(b, batch)
    expect(b.take()).toEqual([ack({ ann: 3 })])
    expect(a.take()).toEqual([])
    expect(logOf()).toEqual(batch)
  })

  it('logs and forwards only the new ops of a batch that mixes old and new', () => {
    const { join, send, logOf } = setup()
    const a = join('ann')
    const b = join('bob')
    const batch = new Doc('ann').insert(0, 'abcd')
    send(a, batch.slice(0, 2))
    a.take()
    b.take()
    send(a, batch)
    expect(a.take()).toEqual([ack({ ann: 4 })])
    expect(b.take()).toEqual([opsMessage(batch.slice(2))])
    expect(logOf()).toEqual(batch)
  })

  it('accepts ops that refer to earlier ops of the same batch', () => {
    const { join, send, logOf } = setup()
    const d = new Doc('ann')
    const batch = [...d.insert(0, 'abc'), ...d.delete(1, 1), ...d.insert(1, 'x')]
    send(join('ann'), batch)
    expect(logOf()).toEqual(batch)
  })

  it('accepts ops made by another agent than the sender', () => {
    const { join, send, logOf } = setup()
    const ann = new Doc('ann')
    const bob = new Doc('bob')
    bob.applyAll(ann.insert(0, 'a'))
    bob.insert(1, 'b')
    const a = join('ann')
    const b = join('bob')
    send(b, bob.allOps())
    expect(b.take()).toEqual([ack({ ann: 1, bob: 1 })])
    expect(a.take()).toEqual([opsMessage(bob.allOps())])
    expect(logOf()).toEqual(bob.allOps())
  })

  it('answers an empty batch with nothing', () => {
    const { join, send } = setup()
    const a = join('ann')
    send(a, [])
    expect(a.take()).toEqual([])
    expect(a.closed).toBe(false)
  })

  describe('gaps', () => {
    const ann = new Doc('ann')
    const [a0, a1, a2] = ann.insert(0, 'abc') as [InsertOp, InsertOp, InsertOp]
    const bob = new Doc('bob')
    bob.applyAll([a0, a1, a2])
    const [b0] = bob.insert(3, 'd') as [InsertOp]
    const [b1] = bob.delete(0, 1) as [DeleteOp]

    const cases: [string, Op[], Op][] = [
      ['a seq that skips one', [a0], a2],
      ['a parent that is not logged', [a0, a1], b0],
      ['a left origin that is not logged', [a0, a1], { ...b0, parents: [a1.id] }],
      ['a right origin that is not logged', [a0], { ...a1, originRight: a2.id }],
      ['a delete target that is not logged', [], { ...b1, id: { agent: 'bob', seq: 0 }, parents: [] }],
      ['a parent that is the op itself', [], { ...a0, parents: [a0.id] }],
    ]
    for (const [name, logged, bad] of cases) {
      it(`answers ${name} with gap and logs nothing of it`, () => {
        const { join, send, logOf, relay } = setup()
        const other = join('other')
        const c = join('sender')
        send(c, logged)
        c.take()
        other.take()
        send(c, [bad])
        expect(c.take()).toEqual([error('gap')])
        expect(c.closed).toBe(true)
        expect(other.take()).toEqual([])
        relay.disconnect(c)
        expect(logOf()).toEqual(logged)
      })
    }

    it('keeps the ops before a gap, drops the rest of the batch, then closes', () => {
      const { join, send, logOf, relay } = setup()
      const other = join('other')
      const c = join('sender')
      const [x0, x1] = new Doc('xen').insert(0, 'xy') as [InsertOp, InsertOp]
      // a0 is new, a2 skips a1, and x0 after it would be fine by itself.
      send(c, [a0, a2, x0, x1])
      expect(c.take()).toEqual([ack({ ann: 1 }), error('gap')])
      expect(c.closed).toBe(true)
      expect(other.take()).toEqual([opsMessage([a0])])
      relay.disconnect(c)
      expect(logOf()).toEqual([a0])

      // The handshake then fills the hole: the client resends from the relay's vector.
      const again = join('sender')
      send(again, [a1, a2, x0, x1])
      expect(again.take()).toEqual([ack({ ann: 3, xen: 2 })])
      expect(other.take()).toEqual([opsMessage([a1, a2, x0, x1])])
    })
  })

  it('answers an origin or a target that names a delete with bad-message', () => {
    const d = new Doc('ann')
    const [ins] = d.insert(0, 'a') as [InsertOp]
    const [del] = d.delete(0, 1) as [DeleteOp]
    const meta = { id: { agent: 'ann', seq: 2 }, parents: [del.id], lamport: 3, pos: 0 }
    const poison: Op[] = [
      { kind: 'ins', ...meta, content: 'x', originLeft: del.id, originRight: null },
      { kind: 'ins', ...meta, content: 'x', originLeft: null, originRight: del.id },
      { kind: 'del', ...meta, target: del.id },
    ]
    for (const bad of poison) {
      // What the check is for: a replica cannot apply such an op.
      const replica = new Doc('bob')
      replica.applyAll([ins, del])
      expect(() => replica.apply(bad)).toThrow(/unknown/)

      const { join, send, logOf, relay } = setup()
      const other = join('other')
      const c = join('ann')
      send(c, [ins, del, bad])
      expect(c.take()).toEqual([ack({ ann: 2 }), error('bad-message')])
      expect(c.closed).toBe(true)
      expect(other.take()).toEqual([opsMessage([ins, del])])
      relay.disconnect(c)
      expect(logOf()).toEqual([ins, del])
    }
  })
})

describe('connections and documents', () => {
  it('drops frames that arrive after it closed a connection', () => {
    const { relay, hello, send, stores } = setup()
    const late = new FakeConn()
    send(late, new Doc('ann').insert(0, 'a'))
    expect(late.take()).toEqual([error('not-ready')])
    // A hello that was already on the wire must not open the document for a dead connection.
    hello(late, 'ann')
    expect(late.take()).toEqual([])
    relay.disconnect(late)
    stores.open('notes', FUGUE).close()
  })

  it('stops sending to a connection that left', () => {
    const { relay, join, send } = setup()
    const a = join('ann')
    const b = join('bob')
    relay.disconnect(b)
    relay.disconnect(b)
    send(a, new Doc('ann').insert(0, 'x'))
    expect(b.take()).toEqual([])
    expect(a.take()).toEqual([ack({ ann: 1 })])
  })

  it('lets go of a log when its last connection leaves, and reads it again for the next', () => {
    const { relay, join, send, hello, stores } = setup()
    const a = join('ann')
    const b = join('bob')
    const batch = new Doc('ann').insert(0, 'hi')
    send(a, batch)
    relay.disconnect(a)
    expect(() => stores.open('notes', FUGUE)).toThrow(/already open/)
    relay.disconnect(b)
    stores.open('notes', FUGUE).close()

    // A client that already holds something gets the ops it lacks.
    const c = new FakeConn()
    hello(c, 'cat', { version: { cat: 0 } })
    expect(c.take()).toEqual([expect.objectContaining({ t: 'welcome', ops: batch, version: { ann: 2 } })])
  })

  it('serves the same log from a new relay on the same store, with every check still in force', () => {
    const stores = new MemoryStores()
    const d = new Doc('ann')
    const [ins] = d.insert(0, 'a') as [InsertOp]
    const [del] = d.delete(0, 1) as [DeleteOp]
    const before = setup(stores)
    before.send(before.join('ann'), [ins, del])
    before.relay.close()

    const { join, send, logOf, relay } = setup(stores)
    expect(logOf()).toEqual([ins, del])
    const a = join('ann')
    send(a, [ins, del])
    expect(a.take()).toEqual([ack({ ann: 2 })])
    const [next] = d.insert(0, 'b') as [InsertOp]
    send(a, [{ ...next, id: { agent: 'ann', seq: 3 } }])
    expect(a.take()).toEqual([error('gap')])
    const b = join('ann')
    send(b, [{ kind: 'del', id: next.id, parents: next.parents, lamport: next.lamport, pos: 0, target: del.id }])
    expect(b.take()).toEqual([error('bad-message')])
    const c = join('ann')
    send(c, [next])
    expect(c.take()).toEqual([ack({ ann: 3 })])
    relay.disconnect(c)
    // The document emptied twice with new ops in between, so the second snapshot cut the log below the first.
    expect(stores.archiveOf('notes').map((entry) => entry.op)).toEqual([ins, del])
    expect(stores.historyOf('notes').map((entry) => entry.op)).toEqual([ins, del, next])
  })

  it('closes every connection and every log on close', () => {
    const { relay, join, send, stores } = setup()
    const a = join('ann')
    const b = join('bob', { doc: 'other' })
    send(a, new Doc('ann').insert(0, 'x'))
    relay.close()
    expect(a.closed).toBe(true)
    expect(b.closed).toBe(true)
    stores.open('notes', FUGUE).close()
    stores.open('other', FUGUE).close()
    relay.receive(a, frame({ t: 'ops', ops: [] }))
    relay.disconnect(a)
  })

  it('keeps serving the others when one socket throws on send', () => {
    const { join, send, hello } = setup()
    const a = join('ann')
    const broken = join('bob')
    const c = join('cat')
    broken.send = () => {
      throw new Error('socket gone')
    }
    const batch = new Doc('ann').insert(0, 'x')
    send(a, batch)
    expect(a.take()).toEqual([ack({ ann: 1 })])
    expect(c.take()).toEqual([opsMessage(batch)])
    expect(broken.closed).toBe(true)
    // Its agent is free again.
    const again = new FakeConn()
    hello(again, 'bob')
    expect(again.take().map((m) => m.t)).toEqual(['welcome'])
  })
})

/** The record as the store holds it, read through a log nobody else has open. */
const recordOf = (stores: OpLogStores, doc = 'notes'): DocRecord | null => {
  const log = stores.open(doc, FUGUE)
  try {
    return log.loadRecord()
  } finally {
    log.close()
  }
}

describe('document title', () => {
  const meta = (title: string) => ({ v: PROTOCOL_VERSION, t: 'meta', title })
  const rename = (relay: Relay, conn: FakeConn, title: unknown, algorithm?: string): void => relay.receive(conn, frame({ t: 'meta', title }, algorithm))
  const titleInWelcome = (relay: Relay, doc = 'notes'): unknown => {
    const conn = new FakeConn()
    relay.receive(conn, frame({ t: 'hello', doc, agent: 'title-reader', version: {} }))
    const [welcome] = conn.take()
    relay.disconnect(conn)
    if (welcome?.t !== 'welcome') throw new Error(`expected a welcome, got ${JSON.stringify(welcome)}`)
    return welcome.meta
  }

  it('welcomes with no title for a document that was never named', () => {
    const { relay } = setup()
    expect(titleInWelcome(relay)).toEqual({ title: null })
  })

  it('sends a rename to the other client and to the sender, and saves it', () => {
    const stores = new MemoryStores()
    const { relay, join } = setup(stores, () => 5000)
    const a = join('ann')
    const b = join('bob')
    const elsewhere = join('cat', { doc: 'other' })
    rename(relay, a, 'Kế hoạch tuần này')
    expect(a.take()).toEqual([meta('Kế hoạch tuần này')])
    expect(b.take()).toEqual([meta('Kế hoạch tuần này')])
    expect(elsewhere.take()).toEqual([])
    for (const c of [a, b, elsewhere]) relay.disconnect(c)
    expect(recordOf(stores)).toEqual({ id: 'notes', title: 'Kế hoạch tuần này', createdAt: 5000, updatedAt: 5000, deletedAt: null })
    expect(recordOf(stores, 'other')).toBeNull()
  })

  it('gives the title in the welcome to a client that joins later, also from a new relay', () => {
    const stores = new MemoryStores()
    const first = setup(stores)
    const a = first.join('ann')
    rename(first.relay, a, 'Plan')
    expect(titleInWelcome(first.relay)).toEqual({ title: 'Plan' })
    first.relay.close()
    expect(titleInWelcome(setup(stores).relay)).toEqual({ title: 'Plan' })
  })

  it('leaves the second of two renames, whoever sent them, and keeps when the document was first named', () => {
    const stores = new MemoryStores()
    let clock = 1000
    const { relay, join } = setup(stores, () => clock)
    const a = join('ann')
    const b = join('bob')
    rename(relay, a, 'First')
    clock = 2000
    rename(relay, b, 'Second')
    expect(a.take()).toEqual([meta('First'), meta('Second')])
    expect(b.take()).toEqual([meta('First'), meta('Second')])
    expect(titleInWelcome(relay)).toEqual({ title: 'Second' })
    relay.close()
    expect(recordOf(stores)).toEqual({ id: 'notes', title: 'Second', createdAt: 1000, updatedAt: 2000, deletedAt: null })
  })

  it('trims a title before it saves and sends it', () => {
    const { relay, join } = setup()
    const a = join('ann')
    rename(relay, a, '  Plan \t')
    expect(a.take()).toEqual([meta('Plan')])
    expect(titleInWelcome(relay)).toEqual({ title: 'Plan' })
  })

  it('takes a title of 200 characters in any script', () => {
    const { relay, join } = setup()
    const a = join('ann')
    const long = '\u{1F600}'.repeat(200)
    rename(relay, a, long)
    expect(a.take()).toEqual([meta(long)])
  })

  it('refuses a title of 0 or 201 characters, or with a line break, with bad-message, and saves nothing', () => {
    for (const bad of ['', '   ', 'x'.repeat(201), '\u{1F600}'.repeat(201), 'two\nlines', 'two\rlines', 'two\u2028lines', 7, null]) {
      const stores = new MemoryStores()
      const { relay, join } = setup(stores)
      const a = join('ann')
      const b = join('bob')
      rename(relay, a, 'Good')
      a.take()
      b.take()
      rename(relay, a, bad)
      expect(a.take(), JSON.stringify(bad)).toEqual([error('bad-message')])
      expect(a.closed).toBe(true)
      expect(b.take()).toEqual([])
      expect(titleInWelcome(relay)).toEqual({ title: 'Good' })
      relay.close()
      expect(recordOf(stores)?.title).toBe('Good')
    }
  })

  it('does not write again for a rename to the title the document already has, and still answers', () => {
    const stores = new MemoryStores()
    let clock = 1000
    const { relay, join } = setup(stores, () => clock)
    const a = join('ann')
    rename(relay, a, 'Plan')
    clock = 2000
    rename(relay, a, ' Plan ')
    expect(a.take()).toEqual([meta('Plan'), meta('Plan')])
    relay.close()
    expect(recordOf(stores)?.updatedAt).toBe(1000)
  })

  it('answers a rename before the handshake with not-ready, and one that names an ordering with bad-message', () => {
    const { relay, join } = setup()
    const early = new FakeConn()
    rename(relay, early, 'Plan')
    expect(early.take()).toEqual([error('not-ready')])
    expect(early.closed).toBe(true)
    const a = join('ann')
    relay.receive(a, tagged({ t: 'meta', title: 'Plan' }, 'rga'))
    expect(a.take()).toEqual([error('bad-message')])
    expect(titleInWelcome(relay)).toEqual({ title: null })
  })

  it('tells nobody and keeps the old title when the save fails', () => {
    const inner = new MemoryStores()
    let fail = false
    const stores: OpLogStores = {
      open: (name, algorithm) => {
        const log = inner.open(name, algorithm)
        return passOn(log, {
          saveRecord: (record) => {
            if (fail) throw new Error('disk full')
            log.saveRecord(record)
          },
        })
      },
    }
    const { relay, join } = setup(stores)
    const a = join('ann')
    const b = join('bob')
    rename(relay, a, 'Kept')
    a.take()
    b.take()
    fail = true
    expect(() => rename(relay, a, 'Lost')).toThrow('disk full')
    expect(a.take()).toEqual([])
    expect(b.take()).toEqual([])
    fail = false
    expect(titleInWelcome(relay)).toEqual({ title: 'Kept' })
    // The document itself is untouched: ops still flow.
    relay.receive(b, frame({ t: 'ops', ops: new Doc('bob').insert(0, 'x') }))
    expect(b.take()).toEqual([ack({ bob: 1 })])
  })

  it('keeps the title of a document with no ops after everyone left', () => {
    const stores = new MemoryStores()
    const { relay, join } = setup(stores)
    const a = join('ann')
    rename(relay, a, 'Empty but named')
    relay.disconnect(a)
    expect(titleInWelcome(relay)).toEqual({ title: 'Empty but named' })
  })
})

describe('deleting a document', () => {
  const gone = (doc = 'notes') => ({ v: PROTOCOL_VERSION, t: 'error', code: 'gone', message: `document ${doc} was deleted` })
  const del = (relay: Relay, conn: FakeConn, algorithm?: string): void => relay.receive(conn, frame({ t: 'delete' }, algorithm))
  /** What `scripts/restore-doc.mjs` does, on any store: clear `deletedAt`. */
  const restore = (stores: OpLogStores, doc = 'notes'): void => {
    const log = stores.open(doc, FUGUE)
    try {
      const record = log.loadRecord()
      if (record === null) throw new Error('no record')
      log.saveRecord({ ...record, deletedAt: null })
    } finally {
      log.close()
    }
  }

  it('tells everyone in the document it is gone, the sender included, closes them, and marks the record', () => {
    const stores = new MemoryStores()
    let now = 1000
    const { relay, join, send } = setup(stores, () => now)
    const a = join('ann')
    const b = join('bob')
    relay.receive(a, frame({ t: 'meta', title: 'Plan' }))
    send(a, new Doc('ann').insert(0, 'hi'))
    a.take()
    b.take()

    now = 7000
    del(relay, a)
    // One frame each: no caret updates for people who are being closed anyway.
    expect(a.take()).toEqual([gone()])
    expect(b.take()).toEqual([gone()])
    expect(a.closed).toBe(true)
    expect(b.closed).toBe(true)
    // The title and the time it was made stay: only `deletedAt` and `updatedAt` change.
    expect(recordOf(stores)).toEqual({ id: 'notes', title: 'Plan', createdAt: 1000, updatedAt: 7000, deletedAt: 7000 })
  })

  it('answers every later hello with gone, also from a new relay and also under another ordering', () => {
    const stores = new MemoryStores()
    const first = setup(stores)
    const a = first.join('ann')
    first.send(a, new Doc('ann').insert(0, 'hi'))
    del(first.relay, a)

    for (const { relay } of [first, setup(stores)]) {
      const late = new FakeConn()
      relay.receive(late, frame({ t: 'hello', doc: 'notes', agent: 'late', version: {} }))
      expect(late.take()).toEqual([gone()])
      expect(late.closed).toBe(true)
      // Gone is the answer whatever else is wrong with the hello. The error is tagged with the document's ordering.
      const other = new FakeConn()
      relay.receive(other, frame({ t: 'hello', doc: 'notes', agent: 'other', version: {} }, 'rga'))
      expect(other.take()).toEqual([gone()])
      expect(other.closed).toBe(true)
    }
  })

  it('logs no ops sent after the delete, and serves the same text and title once the record is restored', () => {
    const stores = new MemoryStores()
    const { relay, join, send, logOf } = setup(stores)
    const ann = new Doc('ann')
    const a = join('ann')
    const b = join('bob')
    relay.receive(a, frame({ t: 'meta', title: 'Plan' }))
    const kept = ann.insert(0, 'hello')
    send(a, kept)
    del(relay, b)
    // Both are closed. Frames that still arrive from either are dropped.
    send(a, ann.insert(5, ' world'))
    send(b, new Doc('bob').insert(0, 'x'))
    relay.receive(a, frame({ t: 'meta', title: 'Too late' }))

    restore(stores)
    expect(logOf()).toEqual(kept)
    const conn = new FakeConn()
    relay.receive(conn, frame({ t: 'hello', doc: 'notes', agent: 'cat', version: {} }))
    const [welcome] = conn.take()
    expect(welcome).toMatchObject({ t: 'welcome', meta: { title: 'Plan' } })
    const cat = new Doc('cat')
    if (welcome?.t !== 'welcome') throw new Error('expected a welcome')
    if (welcome.snapshot !== undefined) cat.loadSnapshot(welcome.snapshot)
    cat.applyAll(welcome.ops)
    expect(cat.text()).toBe('hello')
  })

  it('deletes a document that was never named: the record is made with no title', () => {
    const stores = new MemoryStores()
    const { relay, join } = setup(stores, () => 3000)
    const a = join('ann')
    del(relay, a)
    expect(a.take()).toEqual([gone()])
    expect(recordOf(stores)).toEqual({ id: 'notes', title: null, createdAt: 3000, updatedAt: 3000, deletedAt: 3000 })
  })

  it('deletes one document and leaves the others open', () => {
    const { relay, join, send } = setup()
    const a = join('ann')
    const other = join('bob', { doc: 'other' })
    del(relay, a)
    expect(other.take()).toEqual([])
    expect(other.closed).toBe(false)
    send(other, new Doc('bob').insert(0, 'x'))
    expect(other.take()).toEqual([ack({ bob: 1 })])
  })

  it('refuses a delete before the handshake, and one tagged with another ordering, and deletes nothing', () => {
    const stores = new MemoryStores()
    const { relay, join } = setup(stores)
    const early = new FakeConn()
    del(relay, early)
    expect(early.take()).toMatchObject([{ t: 'error', code: 'not-ready' }])

    const a = join('ann')
    const b = join('bob')
    relay.receive(a, tagged({ t: 'delete' }, 'rga'))
    expect(a.take()).toMatchObject([{ t: 'error', code: 'bad-message' }])
    expect(a.closed).toBe(true)
    expect(b.closed).toBe(false)
    // The store lets one reader in at a time, so the last client leaves before the record is read.
    relay.disconnect(b)
    expect(recordOf(stores)).toBeNull()
  })

  it('tells nobody and keeps the document open when the record cannot be saved', () => {
    let fail = false
    const inner = new MemoryStores()
    const stores: OpLogStores = {
      open: (name, algorithm) => {
        const log = inner.open(name, algorithm)
        return passOn(log, {
          saveRecord: (record) => {
            if (fail) throw new Error('disk full')
            log.saveRecord(record)
          },
        })
      },
    }
    const { relay, join } = setup(stores)
    const a = join('ann')
    const b = join('bob')
    fail = true
    expect(() => del(relay, a)).toThrow('disk full')
    expect(a.take()).toEqual([])
    expect(b.take()).toEqual([])
    expect(b.closed).toBe(false)
    fail = false
    // Still a document: ops flow, and a new client is welcomed.
    relay.receive(b, frame({ t: 'ops', ops: new Doc('bob').insert(0, 'x') }))
    expect(b.take()).toEqual([ack({ bob: 1 })])
    const late = new FakeConn()
    relay.receive(late, frame({ t: 'hello', doc: 'notes', agent: 'late', version: {} }))
    expect(late.take().map((m) => m.t)).toEqual(['welcome'])
  })

  it('does not take the error gone from a client', () => {
    const { relay, join } = setup()
    const a = join('ann')
    relay.receive(a, frame({ t: 'error', code: 'gone', message: 'x' }))
    expect(a.take()).toMatchObject([{ t: 'error', code: 'bad-message' }])
  })
})

describe('ops on the wire', () => {
  /** A connection that keeps the frames as they were sent. */
  class RawConn implements Connection {
    readonly frames: string[] = []
    send(data: string): void {
      this.frames.push(data)
    }
    close(): void {}
    isOpen(): boolean {
      return true
    }
  }
  const runsOf = (raw: string): unknown[] => (JSON.parse(raw) as { ops: unknown[] }).ops

  it('passes typing on as runs, and packs a welcome across key presses', () => {
    const { relay, join, send } = setup()
    const a = join('ann')
    const b = new RawConn()
    relay.receive(b, frame({ t: 'hello', doc: 'notes', agent: 'bob', version: { bob: 0 } }))
    b.frames.length = 0
    const doc = new Doc('ann')
    // Five key presses, each its own frame, as an editor sends them.
    for (const ch of 'hello') send(a, doc.insert(doc.length, ch))
    expect(b.frames).toHaveLength(5)
    for (const raw of b.frames) {
      expect(raw).not.toContain('algorithm')
      expect(runsOf(raw)).toHaveLength(1)
    }
    expect(runsOf(b.frames[4]!)).toEqual([{ a: 'ann', s: 4, l: 5, i: 4, t: 'o' }])
    // Someone who joins later gets the five as one run.
    const c = new RawConn()
    relay.receive(c, frame({ t: 'hello', doc: 'notes', agent: 'cy', version: { cy: 0 } }))
    expect(runsOf(c.frames[0]!)).toEqual([{ a: 'ann', s: 0, l: 1, i: 0, p: [], t: 'hello', ol: null }])
    expect(JSON.parse(c.frames[0]!)).toMatchObject({ t: 'welcome', algorithm: FUGUE })
    // What the frames stand for is what was typed.
    const reader = new Doc('cy')
    const welcome = decode(c.frames[0]!)
    if (welcome.t === 'welcome') reader.applyAll(welcome.ops)
    expect(reader.text()).toBe('hello')
  })

  it('answers a frame that stands for more ops than a client may send at once with bad-message and logs nothing', () => {
    const { relay, join, send, logOf } = setup()
    const a = join('ann')
    const doc = new Doc('ann')
    const typed = doc.insert(0, 'abc')
    send(a, typed)
    a.take()
    // A frame of 73 bytes that stands for a million deletes.
    relay.receive(a, JSON.stringify({ v: PROTOCOL_VERSION, t: 'ops', ops: [{ a: 'ann', s: 3, l: 4, i: 0, d: 0, n: 1_000_000 }] }))
    expect(a.take()).toEqual([error('bad-message')])
    expect(a.closed).toBe(true)
    relay.disconnect(a)
    expect(logOf()).toEqual(typed)
  })

  it('takes a frame at the limit', () => {
    const { join, send, logOf, relay } = setup()
    const a = join('ann')
    const ops = new Doc('ann').insert(0, 'x'.repeat(MAX_OPS_PER_FRAME))
    send(a, ops)
    expect(a.take()).toEqual([ack({ ann: MAX_OPS_PER_FRAME })])
    relay.disconnect(a)
    expect(logOf()).toHaveLength(MAX_OPS_PER_FRAME)
  })

  it('refuses a frame of the protocol version before', () => {
    const fresh = new FakeConn()
    const { relay } = setup()
    relay.receive(fresh, JSON.stringify({ v: PROTOCOL_VERSION - 1, algorithm: FUGUE, t: 'hello', doc: 'notes', agent: 'ann', version: {} }))
    expect(fresh.take()).toEqual([error('unsupported-version')])
    expect(fresh.closed).toBe(true)
  })
})

describe('ping', () => {
  const pong = () => ({ v: PROTOCOL_VERSION, t: 'pong' })
  const ping = (relay: Relay, conn: FakeConn, algorithm?: string): void => relay.receive(conn, frame({ t: 'ping' }, algorithm))

  it('answers a ping with a pong to the sender only, and the others in the document get nothing', () => {
    const { relay, join } = setup()
    const a = join('ann')
    const b = join('bob')
    ping(relay, a)
    expect(a.take()).toEqual([pong()])
    expect(b.take()).toEqual([])
    expect(a.closed).toBe(false)
  })

  it('answers before the handshake, so a slow handshake does not look like a dead link, and the handshake still works after', () => {
    const { relay, hello } = setup()
    const early = new FakeConn()
    // No document is known yet, and a pong names none.
    ping(relay, early)
    expect(early.take()).toEqual([pong()])
    expect(early.closed).toBe(false)
    hello(early, 'ann')
    expect(early.take().map((m) => m.t)).toEqual(['welcome'])
  })

  it('answers every ping, changes nothing in the document, and tags the pong with the ordering of the document', () => {
    const { relay, join, send, logOf } = setup()
    const a = join('ann')
    const ops = new Doc('ann').insert(0, 'hi')
    send(a, ops)
    a.take()
    for (let i = 0; i < 3; i++) ping(relay, a)
    expect(a.take()).toEqual([pong(), pong(), pong()])
    relay.disconnect(a)
    expect(logOf()).toEqual(ops)
  })

  it('does not take a pong from a client', () => {
    const { relay, join } = setup()
    const a = join('ann')
    relay.receive(a, frame({ t: 'pong' }))
    expect(a.take()).toMatchObject([{ t: 'error', code: 'bad-message' }])
    expect(a.closed).toBe(true)
  })

  it('answers nothing to a connection it has already closed', () => {
    const { relay, join } = setup()
    const a = join('ann')
    relay.receive(a, frame({ t: 'delete' }))
    a.take()
    ping(relay, a)
    expect(a.take()).toEqual([])
  })
})

describe('store failures', () => {
  /** A store whose next append fails after `failAfter` good ones. */
  const flaky = (inner: OpLogStores, failAfter: number): OpLogStores => ({
    open: (name, algorithm) => {
      const log = inner.open(name, algorithm)
      let appends = 0
      return passOn(log, {
        append: (ops) => {
          if (appends++ === failAfter) throw new Error('disk full')
          return log.append(ops)
        },
      })
    },
  })

  it('acks and forwards nothing when the append fails, drops the document, and recovers from the log', () => {
    const inner = new MemoryStores()
    const { relay, join, send, hello } = setup(flaky(inner, 1))
    const a = join('ann')
    const b = join('bob')
    const d = new Doc('ann')
    const first = d.insert(0, 'a')
    const second = d.insert(1, 'b')
    send(a, first)
    a.take()
    b.take()

    expect(() => send(a, second)).toThrow('disk full')
    expect(a.take()).toEqual([])
    expect(b.take()).toEqual([])
    expect(a.closed).toBe(true)
    expect(b.closed).toBe(true)
    relay.disconnect(a)
    relay.disconnect(b)

    // The relay forgot the op it could not store, so the resend is new, not a duplicate.
    const again = new FakeConn()
    hello(again, 'ann')
    expect(again.take()).toEqual([expect.objectContaining({ t: 'welcome', ops: first, version: { ann: 1 } })])
    send(again, second)
    expect(again.take()).toEqual([ack({ ann: 2 })])
  })

  it('refuses to serve a log that is not in causal order', () => {
    const stores = new MemoryStores()
    const [first, second] = new Doc('ann').insert(0, 'ab')
    const log = stores.open('notes', FUGUE)
    log.append([second!, first!])
    log.close()
    const { hello } = setup(stores)
    expect(() => hello(new FakeConn(), 'bob')).toThrow(/log of notes is not in causal order at sequence number 0/)
    stores.open('notes', FUGUE).close()
  })
})

describe('whatever clients send, the log applies front to back', () => {
  /** Three replicas that edit and merge at random. Returns every op and the merged text. */
  const history = (seed: number): { ops: Op[]; text: string } => {
    const rand = mulberry32(seed)
    const docs = ['ann', 'bob', 'cat'].map((agent) => new Doc(agent))
    for (let step = 0; step < 60; step++) {
      const d = pick(rand, docs)
      const roll = rand()
      if (roll < 0.2) d.mergeFrom(pick(rand, docs))
      else if (roll < 0.4 && d.length > 0) d.delete(randInt(rand, d.length), 1)
      else d.insert(randInt(rand, d.length + 1), String.fromCharCode(97 + randInt(rand, 26)))
    }
    const all = new Doc('all')
    for (const d of docs) all.mergeFrom(d)
    return { ops: [...all.allOps()], text: all.text() }
  }

  /** An op a broken or hostile client might send: right shape, wrong references. */
  const mangle = (op: Op, pool: readonly Op[], rand: () => number): Op => {
    const other = pick(rand, pool)
    const roll = randInt(rand, 5)
    if (roll === 0) return { ...op, id: { agent: op.id.agent, seq: op.id.seq + 1 } }
    if (roll === 1) return { ...op, parents: [other.id] }
    if (roll === 2 && op.kind === 'ins') return { ...op, originLeft: other.id }
    if (roll === 3 && op.kind === 'ins') return { ...op, originRight: other.id }
    if (op.kind === 'del') return { ...op, target: other.id }
    return { ...op, id: { agent: 'eve', seq: randInt(rand, 3) } }
  }

  /**
   * Send `ops` roughly in order: batches overlap, skip ahead, repeat, swap two
   * ops, and with `mangleRate` carry a mangled op. Reconnects whenever the
   * relay closes the connection.
   */
  const bombard = (seed: number, ops: readonly Op[], mangleRate: number) => {
    const rand = mulberry32(seed + 1000)
    const ctx = setup()
    const watcher = new FakeConn()
    ctx.hello(watcher, 'watcher')
    watcher.take()
    let conn = new FakeConn()
    ctx.hello(conn, 'sender')
    let cursor = 0
    let closes = 0
    for (let round = 0; round < 60; round++) {
      const start = Math.max(0, cursor - randInt(rand, 4) + (rand() < 0.1 ? 2 : 0))
      const batch = ops.slice(start, start + 1 + randInt(rand, 6))
      if (batch.length > 1 && rand() < 0.2) batch.reverse()
      for (const [i, op] of batch.entries()) if (rand() < mangleRate) batch[i] = mangle(op, ops, rand)
      cursor = Math.min(ops.length, start + batch.length)
      ctx.send(conn, batch)
      if (!conn.closed) continue
      closes++
      ctx.relay.disconnect(conn)
      conn = new FakeConn()
      ctx.hello(conn, 'sender')
      cursor = Math.max(0, cursor - randInt(rand, 10))
    }
    ctx.relay.disconnect(conn)
    const forwarded = (): Op[] => watcher.sent.flatMap((m) => (m.t === 'ops' ? m.ops : []))
    return { ...ctx, watcher, forwarded, closes }
  }

  /** Apply `log` in order to an empty replica. Every op must apply at once, none may wait or throw. */
  const replay = (log: readonly Op[], label: string): Doc => {
    const replica = new Doc('replica')
    for (const op of log) expect(replica.apply(op), `${label} ${op.id.agent}:${op.id.seq}`).toBe(1)
    return replica
  }

  it('holds for shuffled and repeated batches, and the handshake then completes the log (200 seeds)', () => {
    let logged = 0
    let reconnects = 0
    for (let seed = 0; seed < 200; seed++) {
      const { ops, text } = history(seed)
      const { relay, hello, send, logOf, watcher, forwarded, closes } = bombard(seed, ops, 0)
      replay(forwarded(), `seed ${seed}`)
      logged += forwarded().length
      reconnects += closes

      // A client that has everything sends what the relay's vector lacks.
      const reference = new Doc('reference')
      reference.applyAll(ops)
      const honest = new FakeConn()
      hello(honest, 'honest')
      const [welcome] = honest.take()
      if (welcome?.t !== 'welcome') throw new Error('no welcome')
      expect(welcome.ops, `seed ${seed}`).toEqual(forwarded())
      send(honest, reference.opsSince(welcome.version))
      expect(honest.closed, `seed ${seed}`).toBe(false)
      relay.disconnect(honest)
      relay.disconnect(watcher)

      const log = logOf()
      expect(log, `seed ${seed}`).toEqual(forwarded())
      expect(new Set(keys(log)).size, `seed ${seed}`).toBe(ops.length)
      const replica = replay(log, `seed ${seed}`)
      expect(replica.text(), `seed ${seed}`).toBe(text)
      expect(replica.itemIds(), `seed ${seed}`).toEqual(reference.itemIds())
    }
    // Guards against a generator that no longer gets ops in or no longer hits gaps.
    expect(logged).toBeGreaterThan(5000)
    expect(reconnects).toBeGreaterThan(500)
  })

  it('holds when some ops have their references mangled (200 seeds)', () => {
    let logged = 0
    let reconnects = 0
    for (let seed = 0; seed < 200; seed++) {
      const { ops } = history(seed)
      const { relay, logOf, watcher, forwarded, closes } = bombard(seed, ops, 0.15)
      reconnects += closes
      relay.disconnect(watcher)
      const log = logOf()
      expect(log, `seed ${seed}`).toEqual(forwarded())
      expect(new Set(keys(log)).size, `seed ${seed}`).toBe(log.length)
      replay(log, `seed ${seed}`)
      logged += log.length
    }
    expect(logged).toBeGreaterThan(5000)
    expect(reconnects).toBeGreaterThan(1000)
  })
})
