import { describe, expect, it } from 'vitest'
import { Doc } from '@dipper/core'
import type { Op, Role, ServerMessage } from '@dipper/core'
import { Relay } from '../src/relay.ts'
import type { Access, AccessVerdict } from '../src/relay.ts'
import { MemoryStores } from '../src/store/memory.ts'
import type { OpLogStore, OpLogStores } from '../src/store/types.ts'
import { Conn, frame } from './helpers.ts'

/**
 * A stand-in for the check of tokens: the token is the role it gives, for
 * the document `notes`. What a real token is, is the business of `auth.ts`.
 */
const byWord: Access = (doc, token): AccessVerdict => {
  if (token === undefined) return { refused: 'missing' }
  if (token === 'old') return { refused: 'expired' }
  if (doc !== 'notes' || (token !== 'read' && token !== 'write' && token !== 'owner')) return { refused: 'invalid' }
  return { role: token }
}

/** Stores that count how often a document is opened, so a test can see that a refusal touched nothing. */
class CountingStores implements OpLogStores {
  readonly inner = new MemoryStores()
  opens = 0
  open(docName: string, algorithm: string): OpLogStore {
    this.opens++
    return this.inner.open(docName, algorithm)
  }
}

/** `access` null: a relay with no check. */
const setup = (access: Access | null = byWord) => {
  const stores = new CountingStores()
  const relay = new Relay(stores, access === null ? {} : { access })
  const hello = (agent: string, token?: string, doc = 'notes'): Conn => {
    const conn = new Conn()
    relay.receive(conn, frame({ t: 'hello', doc, agent, version: {}, ...(token === undefined ? {} : { token }) }))
    return conn
  }
  const join = (agent: string, role: Role): Conn => {
    const conn = hello(agent, role)
    const [welcome] = conn.take()
    expect(welcome).toMatchObject({ t: 'welcome', role })
    return conn
  }
  const send = (conn: Conn, ops: readonly Op[]): void => relay.receive(conn, frame({ t: 'ops', ops }))
  const logged = (): number => stores.inner.historyOf('notes').length
  return { relay, stores, hello, join, send, logged }
}

const errorOf = (conn: Conn): ServerMessage | undefined => conn.take().find((m) => m.t === 'error')

describe('a relay that checks who may do what', () => {
  it('refuses a hello without a token, with a wrong one and with one that ran out, and opens nothing for it', () => {
    const { hello, stores } = setup()
    const cases: [string | undefined, RegExp][] = [
      [undefined, /only with a link/],
      ['nonsense', /not valid/],
      ['old', /ran out/],
    ]
    for (const [token, text] of cases) {
      const conn = hello('ann', token)
      const sent = conn.take()
      expect(sent).toHaveLength(1)
      expect(sent[0]).toMatchObject({ t: 'error', code: 'forbidden' })
      expect((sent[0] as { message: string }).message).toMatch(text)
      expect(conn.closed).toBe(true)
    }
    // A token for one document opens no other.
    expect(errorOf(hello('ann', 'owner', 'diary'))).toMatchObject({ code: 'forbidden' })
    // Not one document was read from the store: a stranger costs the relay no disk work.
    expect(stores.opens).toBe(0)
  })

  it('tells nobody without a valid token that a document was deleted', () => {
    const { relay, join, hello } = setup()
    const owner = join('ann', 'owner')
    relay.receive(owner, frame({ t: 'delete' }))
    expect(errorOf(owner)).toMatchObject({ code: 'gone' })
    // With a token the truth, without one only "forbidden".
    expect(errorOf(hello('bob', 'read'))).toMatchObject({ code: 'gone' })
    expect(errorOf(hello('cat'))).toMatchObject({ code: 'forbidden' })
    expect(errorOf(hello('dan', 'nonsense'))).toMatchObject({ code: 'forbidden' })
  })

  it('says the role in the welcome, so the page knows what it may offer', () => {
    const { join } = setup()
    join('ann', 'read')
    join('bob', 'write')
    join('cat', 'owner')
  })

  it('takes the ops and the title of a writer and of an owner', () => {
    const { relay, join, send, logged } = setup()
    const writer = join('ann', 'write')
    const owner = join('bob', 'owner')
    const a = new Doc('ann')
    send(writer, a.insert(0, 'hi'))
    expect(writer.take().map((m) => m.t)).toEqual(['ack'])
    expect(owner.take().map((m) => m.t)).toEqual(['ops'])
    const b = new Doc('bob')
    send(owner, b.insert(0, 'yo'))
    expect(owner.take().map((m) => m.t)).toEqual(['ack'])
    // Two characters each.
    expect(logged()).toBe(4)
    relay.receive(writer, frame({ t: 'meta', title: 'Plans' }))
    expect(writer.take()).toContainEqual(expect.objectContaining({ t: 'meta', title: 'Plans' }))
  })

  it('refuses the ops of a reader and logs none of them', () => {
    const { join, send, logged } = setup()
    const writer = join('ann', 'write')
    const reader = join('bob', 'read')
    send(reader, new Doc('bob').insert(0, 'sneaky'))
    expect(errorOf(reader)).toMatchObject({ code: 'forbidden' })
    expect(reader.closed).toBe(true)
    expect(logged()).toBe(0)
    // The writer saw nothing of it.
    expect(writer.take().filter((m) => m.t === 'ops')).toEqual([])
  })

  it('still sends a reader the ops and the carets of the others, and takes the caret of a reader', () => {
    const { relay, join, send } = setup()
    const writer = join('ann', 'write')
    const reader = join('bob', 'read')
    const a = new Doc('ann')
    const ops = a.insert(0, 'hello')
    send(writer, ops)
    expect(reader.take()).toEqual([expect.objectContaining({ t: 'ops', ops })])
    const caret = { head: ops[0]!.id, anchor: ops[0]!.id }
    relay.receive(writer, frame({ t: 'presence', agent: 'ann', state: caret }))
    expect(reader.take()).toEqual([expect.objectContaining({ t: 'presence', agent: 'ann' })])
    writer.take()
    relay.receive(reader, frame({ t: 'presence', agent: 'bob', state: caret }))
    expect(reader.closed).toBe(false)
    expect(writer.take()).toEqual([expect.objectContaining({ t: 'presence', agent: 'bob' })])
  })

  it('refuses a rename by a reader and keeps the title', () => {
    const { relay, join, hello } = setup()
    const writer = join('ann', 'write')
    relay.receive(writer, frame({ t: 'meta', title: 'Plans' }))
    const reader = join('bob', 'read')
    relay.receive(reader, frame({ t: 'meta', title: 'Mine now' }))
    expect(errorOf(reader)).toMatchObject({ code: 'forbidden' })
    expect(reader.closed).toBe(true)
    const [welcome] = hello('cat', 'read').take()
    expect(welcome).toMatchObject({ t: 'welcome', meta: { title: 'Plans' } })
  })

  it('lets only an owner delete the document', () => {
    const { relay, join, hello } = setup()
    const writer = join('ann', 'write')
    const reader = join('bob', 'read')
    const other = join('cat', 'write')
    relay.receive(reader, frame({ t: 'delete' }))
    expect(errorOf(reader)).toMatchObject({ code: 'forbidden' })
    relay.receive(writer, frame({ t: 'delete' }))
    expect(errorOf(writer)).toMatchObject({ code: 'forbidden' })
    expect(writer.closed).toBe(true)
    // Nobody else was turned away, and the document still opens.
    expect(other.closed).toBe(false)
    expect(other.take().filter((m) => m.t === 'error')).toEqual([])
    expect(hello('dan', 'read').take()[0]).toMatchObject({ t: 'welcome' })
    const owner = join('eve', 'owner')
    relay.receive(owner, frame({ t: 'delete' }))
    expect(errorOf(owner)).toMatchObject({ code: 'gone' })
    expect(errorOf(other)).toMatchObject({ code: 'gone' })
  })

  it('hands the check the document and the token of the hello, once', () => {
    const seen: [string, string | undefined][] = []
    const { hello } = setup((doc, token) => {
      seen.push([doc, token])
      return { role: 'write' }
    })
    hello('ann', 'abc.def')
    hello('bob', undefined, 'diary')
    expect(seen).toEqual([
      ['notes', 'abc.def'],
      ['diary', undefined],
    ])
  })
})

describe('a relay with no check, as on one machine', () => {
  it('lets everyone do everything and names no role', () => {
    const { relay, hello, send, logged } = setup(null)
    const ann = hello('ann')
    const [welcome] = ann.take()
    expect(welcome).toMatchObject({ t: 'welcome' })
    expect(welcome).not.toHaveProperty('role')
    // A token nobody asked for is ignored.
    expect(hello('bob', 'anything').take()[0]).toMatchObject({ t: 'welcome' })
    send(ann, new Doc('ann').insert(0, 'x'))
    expect(logged()).toBe(1)
    relay.receive(ann, frame({ t: 'meta', title: 'Plans' }))
    relay.receive(ann, frame({ t: 'delete' }))
    expect(errorOf(ann)).toMatchObject({ code: 'gone' })
  })
})
