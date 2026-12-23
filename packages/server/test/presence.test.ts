import { describe, expect, it } from 'vitest'
import { Doc, PROTOCOL_VERSION } from '@dipper/core'
import type { PresenceState } from '@dipper/core'
import { Relay } from '../src/relay.ts'
import { MemoryStores } from '../src/store/memory.ts'
import { Conn, frame, tagged } from './helpers.ts'

const setup = () => {
  const stores = new MemoryStores()
  const relay = new Relay(stores)
  const join = (agent: string): Conn => {
    const conn = new Conn()
    relay.receive(conn, frame({ t: 'hello', doc: 'notes', agent, version: {} }))
    return conn
  }
  const say = (conn: Conn, agent: string, state: PresenceState | null, algorithm?: string): void =>
    relay.receive(conn, frame({ t: 'presence', agent, state }, algorithm))
  return { relay, stores, join, say }
}

const presence = (agent: string, state: PresenceState | null) => ({ v: PROTOCOL_VERSION, t: 'presence', agent, state })
const at = (seq: number): PresenceState => ({ head: { agent: 'ann', seq }, anchor: { agent: 'ann', seq } })

describe('relay presence', () => {
  it('passes presence to the other clients, not back to its sender, and never into the log', () => {
    const { relay, stores, join, say } = setup()
    const [a, b, c] = [join('ann'), join('bob'), join('cat')]
    relay.receive(a, frame({ t: 'ops', ops: new Doc('ann').insert(0, 'hello') }))
    for (const conn of [a, b, c]) conn.take()

    say(a, 'ann', at(2))
    expect(a.take()).toEqual([])
    expect(b.take()).toEqual([presence('ann', at(2))])
    expect(c.take()).toEqual([presence('ann', at(2))])

    for (const conn of [a, b, c]) relay.disconnect(conn)
    const log = stores.open('notes', 'fuguemax')
    expect(log.size).toBe(5)
    log.close()
  })

  it('tells a client that joins later where the others are, after its welcome', () => {
    const { join, say } = setup()
    const [a, b, c] = [join('ann'), join('bob'), join('cat')]
    say(a, 'ann', at(0))
    say(a, 'ann', at(1))
    say(b, 'bob', { head: null, anchor: null })
    say(c, 'cat', at(3))
    say(c, 'cat', null)

    const late = join('dan')
    const messages = late.take()
    expect(messages[0]?.t).toBe('welcome')
    expect(messages.slice(1)).toEqual([presence('ann', at(1)), presence('bob', { head: null, anchor: null })])
  })

  it('tells the others when a client that showed a caret leaves, and only then', () => {
    const { relay, join, say } = setup()
    const [a, b, c] = [join('ann'), join('bob'), join('cat')]
    say(a, 'ann', at(0))
    for (const conn of [a, b, c]) conn.take()

    relay.disconnect(c)
    expect(a.take()).toEqual([])
    relay.disconnect(a)
    expect(b.take()).toEqual([presence('ann', null)])
  })

  it('passes on a cleared presence', () => {
    const { join, say } = setup()
    const [a, b] = [join('ann'), join('bob')]
    say(a, 'ann', at(0))
    say(a, 'ann', null)
    expect(b.take().slice(1)).toEqual([presence('ann', at(0)), presence('ann', null)])
  })

  it('refuses presence for another agent, before the handshake, or under another ordering rule', () => {
    const { relay, join, say } = setup()
    const [a, b] = [join('ann'), join('bob')]
    for (const conn of [a, b]) conn.take()

    say(a, 'bob', at(0))
    expect(a.take()).toEqual([expect.objectContaining({ t: 'error', code: 'bad-message' })])
    expect(a.closed).toBe(true)
    expect(b.take()).toEqual([])

    const early = new Conn()
    say(early, 'eve', at(0))
    expect(early.take()).toEqual([expect.objectContaining({ t: 'error', code: 'not-ready' })])

    relay.receive(b, tagged({ t: 'presence', agent: 'bob', state: at(0) }, 'rga'))
    expect(b.take()).toEqual([expect.objectContaining({ t: 'error', code: 'bad-message' })])
    relay.close()
  })
})
