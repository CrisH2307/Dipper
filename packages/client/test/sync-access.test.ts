import { describe, expect, it } from 'vitest'
import { Doc, PROTOCOL_VERSION, decode, encode } from '@dipper/core'
import type { ClientMessage, Role, ServerMessage } from '@dipper/core'
import { LOST_LOG, SyncClient } from '../src/sync.ts'
import type { SocketHandlers, SyncStatus } from '../src/sync.ts'

/** A sync client and the relay's end of its socket, played by the test. */
const connect = (options: { token?: string; before?: (doc: Doc) => void } = {}) => {
  const doc = new Doc('ann')
  options.before?.(doc)
  const sent: ClientMessage[] = []
  const statuses: [SyncStatus, string?][] = []
  const roles: (Role | undefined)[] = []
  const pendings: number[] = []
  const timers: (() => void)[] = []
  let handlers: SocketHandlers | null = null
  const client = new SyncClient({
    url: 'ws://relay.test',
    docName: 'notes',
    doc,
    ...(options.token === undefined ? {} : { token: options.token }),
    createSocket: (_url, h) => {
      handlers = h
      return { send: (data) => sent.push(decode(data) as ClientMessage), close: () => {} }
    },
    onStatus: (status, detail) => statuses.push(detail === undefined ? [status] : [status, detail]),
    onRole: (role) => roles.push(role),
    onPending: (count) => pendings.push(count),
    watchLink: false,
    setTimer: (fn) => {
      timers.push(fn)
      return fn
    },
    clearTimer: () => {},
  })
  client.start()
  const relay = (body: object): void => handlers!.message(encode({ v: PROTOCOL_VERSION, algorithm: 'fuguemax', ...body } as ServerMessage))
  const open = (): void => handlers!.open()
  const welcome = (role?: Role): void => relay({ t: 'welcome', doc: 'notes', version: {}, ops: [], meta: { title: null }, ...(role === undefined ? {} : { role }) })
  const take = (): ClientMessage[] => sent.splice(0)
  return { doc, client, sent, statuses, roles, pendings, timers, relay, open, welcome, take, drop: () => handlers!.close() }
}

/** Local edits go out in a microtask, so a burst of typing is one frame. */
const sent = (): Promise<void> => Promise.resolve()

describe('a page opened from a link that carries a key', () => {
  it('sends the token in its hello, and no token field when it has none', () => {
    const withToken = connect({ token: 'abc.def' })
    withToken.open()
    expect(withToken.take()).toEqual([expect.objectContaining({ t: 'hello', doc: 'notes', token: 'abc.def' })])
    const without = connect()
    without.open()
    const [hello] = without.take()
    expect(hello).toMatchObject({ t: 'hello' })
    expect(hello).not.toHaveProperty('token')
  })

  it('sends the token again in every hello after a dropped connection', () => {
    const c = connect({ token: 'abc.def' })
    c.open()
    c.welcome('write')
    c.take()
    c.drop()
    // The retry timer opens a new socket.
    c.timers.at(-1)!()
    c.open()
    expect(c.take()).toEqual([expect.objectContaining({ t: 'hello', token: 'abc.def' })])
  })

  it('tells the page the role of every welcome, and none when the relay names none', () => {
    const c = connect({ token: 'abc.def' })
    expect(c.client.role).toBeUndefined()
    c.open()
    c.welcome('read')
    expect(c.client.role).toBe('read')
    c.drop()
    c.timers.at(-1)!()
    c.open()
    c.welcome()
    expect(c.client.role).toBeUndefined()
    expect(c.roles).toEqual(['read', undefined])
  })

  it('as a reader sends no ops, no rename and no delete, and counts what it holds back', async () => {
    const c = connect({ token: 'abc.def' })
    c.open()
    c.welcome('read')
    c.take()
    expect(c.statuses.at(-1)).toEqual(['live'])
    // The page of a reader lets nobody type. If something still writes into the document, it must not reach the wire.
    c.doc.insert(0, 'hi')
    await sent()
    expect(c.take().filter((m) => m.t === 'ops')).toEqual([])
    expect(c.client.pending).toBe(2)
    expect(c.client.rename('Mine')).toBe(false)
    expect(c.client.deleteDocument()).toBe(false)
    expect(c.take()).toEqual([])
  })

  it('as a reader does not send edits kept from an earlier visit either', () => {
    const c = connect({ token: 'abc.def', before: (doc) => void doc.insert(0, 'old') })
    c.open()
    c.take()
    c.welcome('read')
    expect(c.take().filter((m) => m.t === 'ops')).toEqual([])
    expect(c.client.pending).toBe(3)
    expect(c.statuses.at(-1)).toEqual(['live'])
  })

  it('as a reader does not go live with text from a snapshot that the relay has lost', () => {
    const author = new Doc('bob')
    author.insert(0, 'old text')
    const c = connect({ token: 'abc.def', before: (doc) => void doc.loadSnapshot(author.snapshot()) })
    c.open()
    c.welcome('read')
    expect(c.statuses.at(-1)).toEqual(['connecting', LOST_LOG])
  })

  it('as a writer sends the edits kept from an earlier visit, as a page with no role does', () => {
    for (const role of ['write', 'owner', undefined] as const) {
      const c = connect({ token: 'abc.def', before: (doc) => void doc.insert(0, 'old') })
      c.open()
      c.take()
      c.welcome(role)
      const [ops] = c.take().filter((m) => m.t === 'ops')
      expect(ops).toMatchObject({ t: 'ops' })
      expect(ops?.t === 'ops' && ops.ops).toHaveLength(3)
    }
  })

  it('as a writer sends ops and a rename, and no delete', async () => {
    const c = connect({ token: 'abc.def' })
    c.open()
    c.welcome('write')
    c.take()
    c.doc.insert(0, 'hi')
    await sent()
    expect(c.take().map((m) => m.t)).toEqual(['ops'])
    expect(c.client.rename('Plans')).toBe(true)
    expect(c.client.deleteDocument()).toBe(false)
    expect(c.take().map((m) => m.t)).toEqual(['meta'])
  })

  it('as an owner, and on a relay that names no role, may delete', () => {
    for (const role of ['owner', undefined] as const) {
      const c = connect()
      c.open()
      c.welcome(role)
      c.take()
      expect(c.client.deleteDocument()).toBe(true)
      expect(c.take().map((m) => m.t)).toEqual(['delete'])
    }
  })

  it('stops and does not retry when the relay says forbidden', () => {
    const c = connect()
    c.open()
    const timersBefore = c.timers.length
    c.relay({ t: 'error', code: 'forbidden', message: 'this document opens only with a link that carries a key' })
    expect(c.statuses.at(-1)).toEqual(['refused', 'forbidden: this document opens only with a link that carries a key'])
    // Asking again would get the same answer.
    expect(c.timers.length).toBe(timersBefore)
  })
})
