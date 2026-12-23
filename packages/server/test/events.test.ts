import { describe, expect, it } from 'vitest'
import { Doc } from '@dipper/core'
import { Relay } from '../src/relay.ts'
import type { Access, AccessVerdict, RelayEvent } from '../src/relay.ts'
import { MemoryStores } from '../src/store/memory.ts'
import type { OpLogStore, OpLogStores } from '../src/store/types.ts'
import { Conn, frame, passOn } from './helpers.ts'

/** A stand-in for the check of tokens: the token is the role it gives, for the document `notes`. */
const byWord: Access = (doc, token): AccessVerdict => {
  if (token === undefined) return { refused: 'missing' }
  if (doc !== 'notes' || (token !== 'read' && token !== 'write' && token !== 'owner')) return { refused: 'invalid' }
  return { role: token }
}

const setup = (options: { access?: Access; stores?: OpLogStores } = {}) => {
  const events: RelayEvent[] = []
  const relay = new Relay(options.stores ?? new MemoryStores(), { onEvent: (event) => events.push(event), ...(options.access === undefined ? {} : { access: options.access }) })
  const hello = (agent: string, doc = 'notes', token?: string): Conn => {
    const conn = new Conn()
    relay.receive(conn, frame({ t: 'hello', doc, agent, version: {}, ...(token === undefined ? {} : { token }) }))
    return conn
  }
  /** Events since the last call. */
  const take = (): RelayEvent[] => events.splice(0)
  return { relay, hello, take }
}

describe('what the relay tells whoever keeps its log', () => {
  it('tells of a join, with the document and how many are in it now', () => {
    const { hello, take } = setup()
    hello('ann')
    expect(take()).toEqual([{ kind: 'join', doc: 'notes', room: 1, role: null }])
    hello('bob')
    expect(take()).toEqual([{ kind: 'join', doc: 'notes', room: 2, role: null }])
    hello('cat', 'plans')
    expect(take()).toEqual([{ kind: 'join', doc: 'plans', room: 1, role: null }])
  })

  it('tells the role a link gave', () => {
    const { hello, take } = setup({ access: byWord })
    hello('ann', 'notes', 'read')
    hello('bob', 'notes', 'owner')
    expect(take()).toEqual([
      { kind: 'join', doc: 'notes', room: 1, role: 'read' },
      { kind: 'join', doc: 'notes', room: 2, role: 'owner' },
    ])
  })

  it('tells of a leave, with how many are left', () => {
    const { relay, hello, take } = setup()
    const ann = hello('ann')
    const bob = hello('bob')
    take()
    relay.disconnect(ann)
    expect(take()).toEqual([{ kind: 'leave', doc: 'notes', room: 1 }])
    relay.disconnect(bob)
    expect(take()).toEqual([{ kind: 'leave', doc: 'notes', room: 0 }])
  })

  it('tells of a leave once, however often the socket is reported closed', () => {
    const { relay, hello, take } = setup()
    const ann = hello('ann')
    take()
    relay.disconnect(ann)
    relay.disconnect(ann)
    expect(take()).toEqual([{ kind: 'leave', doc: 'notes', room: 0 }])
  })

  it('tells nothing of a socket that closed before it opened a document', () => {
    const { relay, take } = setup()
    const conn = new Conn()
    relay.receive(conn, frame({ t: 'ping' }))
    relay.disconnect(conn)
    expect(take()).toEqual([])
  })

  it('tells of a hello it refused, with the code and the document that was asked for', () => {
    const { hello, take } = setup({ access: byWord })
    hello('ann', 'notes')
    expect(take()).toEqual([{ kind: 'refused', code: 'forbidden', doc: 'notes' }])
    hello('bob', 'plans', 'write')
    expect(take()).toEqual([{ kind: 'refused', code: 'forbidden', doc: 'plans' }])
  })

  it('tells of a frame it could not read, with no document when none was named yet', () => {
    const { relay, take } = setup()
    relay.receive(new Conn(), 'this is no frame at all')
    expect(take()).toEqual([{ kind: 'refused', code: 'bad-message', doc: null }])
  })

  it('tells of a refusal after the join with the document, and then of the leave', () => {
    const { relay, hello, take } = setup({ access: byWord })
    const reader = hello('ann', 'notes', 'read')
    hello('bob', 'notes', 'write')
    take()
    relay.receive(reader, frame({ t: 'ops', ops: new Doc('ann').insert(0, 'x') }))
    expect(take()).toEqual([
      { kind: 'refused', code: 'forbidden', doc: 'notes' },
      { kind: 'leave', doc: 'notes', room: 1 },
    ])
  })

  it('tells of a second agent of the same name as refused, and the room stays as it was', () => {
    const { hello, take } = setup()
    hello('ann')
    take()
    hello('ann')
    expect(take()).toEqual([{ kind: 'refused', code: 'agent-in-use', doc: 'notes' }])
  })

  it('tells of the leave of a socket that is closing when its own reconnect takes its place', () => {
    const { relay, take } = setup()
    // The peer has started to close, and the relay has not been told yet.
    let closing = false
    const old = { send: () => {}, close: () => {}, isOpen: () => !closing }
    relay.receive(old, frame({ t: 'hello', doc: 'notes', agent: 'ann', version: {} }))
    take()
    closing = true
    relay.receive(new Conn(), frame({ t: 'hello', doc: 'notes', agent: 'ann', version: {} }))
    expect(take()).toEqual([
      { kind: 'leave', doc: 'notes', room: 0 },
      { kind: 'join', doc: 'notes', room: 1, role: null },
    ])
    // The old socket finishes closing: it left already.
    relay.disconnect(old)
    expect(take()).toEqual([])
  })

  it('tells of a leave for everyone who is still in a document when the relay closes', () => {
    const { relay, hello, take } = setup()
    const ann = hello('ann')
    hello('bob')
    hello('cat', 'plans')
    relay.receive(new Conn(), frame({ t: 'ping' }))
    take()
    relay.close()
    expect(take()).toEqual([
      { kind: 'leave', doc: 'notes', room: 1 },
      { kind: 'leave', doc: 'notes', room: 0 },
      { kind: 'leave', doc: 'plans', room: 0 },
    ])
    // Their sockets finish closing after that: they left already.
    relay.disconnect(ann)
    expect(take()).toEqual([])
  })

  it('tells of a delete, with how many it closed, and of no leave for those', () => {
    const { relay, hello, take } = setup()
    const ann = hello('ann')
    const bob = hello('bob')
    take()
    relay.receive(ann, frame({ t: 'delete' }))
    expect(take()).toEqual([{ kind: 'delete', doc: 'notes', room: 2 }])
    relay.disconnect(ann)
    relay.disconnect(bob)
    expect(take()).toEqual([])
  })

  it('tells of a hello for a deleted document as refused', () => {
    const { relay, hello, take } = setup()
    relay.receive(hello('ann'), frame({ t: 'delete' }))
    take()
    hello('bob')
    expect(take()).toEqual([{ kind: 'refused', code: 'gone', doc: 'notes' }])
  })

  it('never puts what a client wrote into an event, only names, counts and codes', () => {
    const { relay, hello, take } = setup()
    const ann = hello('ann')
    relay.receive(ann, frame({ t: 'ops', ops: new Doc('ann').insert(0, 'my secret diary') }))
    relay.receive(ann, frame({ t: 'meta', title: 'A private title' }))
    relay.receive(ann, '{"v":0,"t":"ops","text":"my secret diary"}')
    const all = JSON.stringify(take())
    expect(all).not.toContain('secret')
    expect(all).not.toContain('private')
  })

  it('carries on when the one who keeps the log throws', () => {
    const relay = new Relay(new MemoryStores(), {
      onEvent: () => {
        throw new Error('the log is broken')
      },
    })
    const conn = new Conn()
    expect(() => relay.receive(conn, frame({ t: 'hello', doc: 'notes', agent: 'ann', version: {} }))).not.toThrow()
    expect(conn.take().map((m) => m.t)).toEqual(['welcome'])
    expect(() => relay.disconnect(conn)).not.toThrow()
  })
})

describe('which document a connection is about', () => {
  it('is the one it opened', () => {
    const { relay, hello } = setup()
    expect(relay.docOf(hello('ann'))).toBe('notes')
  })

  it('is null for a connection that named none', () => {
    const { relay } = setup()
    const conn = new Conn()
    expect(relay.docOf(conn)).toBeNull()
    relay.receive(conn, frame({ t: 'ping' }))
    expect(relay.docOf(conn)).toBeNull()
  })

  it('is the one it asked for when the store failed to open it', () => {
    const inner = new MemoryStores()
    const failing: OpLogStores = {
      open: (docName: string, algorithm: string): OpLogStore => {
        if (docName === 'broken') throw new Error('corrupt log: "my secret diary"')
        return inner.open(docName, algorithm)
      },
    }
    const { relay } = setup({ stores: failing })
    const conn = new Conn()
    expect(() => relay.receive(conn, frame({ t: 'hello', doc: 'broken', agent: 'ann', version: {} }))).toThrow()
    expect(relay.docOf(conn)).toBe('broken')
  })

  it('is still the one it had open after a write to the store failed', () => {
    const inner = new MemoryStores()
    const failing: OpLogStores = {
      open: (docName: string, algorithm: string): OpLogStore =>
        passOn(inner.open(docName, algorithm), {
          append: () => {
            throw new Error('disk full')
          },
        }),
    }
    const { relay, hello } = setup({ stores: failing })
    const ann = hello('ann')
    expect(() => relay.receive(ann, frame({ t: 'ops', ops: new Doc('ann').insert(0, 'x') }))).toThrow('disk full')
    expect(relay.docOf(ann)).toBe('notes')
  })
})
