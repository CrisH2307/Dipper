import { describe, expect, it } from 'vitest'
import { PROTOCOL_VERSION, decode, encode } from '@dipper/core'
import type { ClientMessage, ServerMessage } from '@dipper/core'
import { deleteFailedText, deleteOnRelay } from '../src/delete-doc.ts'
import type { DeleteOutcome } from '../src/delete-doc.ts'
import type { SocketHandlers } from '../src/sync.ts'

/** Every frame carries the version. Only the handshake names the algorithm. */
const envelope = { v: PROTOCOL_VERSION }
const handshake = { v: PROTOCOL_VERSION, algorithm: 'fuguemax' }

/** One delete against a relay the test plays by hand. */
const start = (token?: string) => {
  const sent: ClientMessage[] = []
  let handlers: SocketHandlers | null = null
  let closed = 0
  let url = ''
  const timers: { fn: () => void; ms: number; cancelled: boolean }[] = []
  let outcome: DeleteOutcome | null = null
  const promise = deleteOnRelay({
    url: 'ws://relay.test',
    docName: 'notes',
    algorithm: 'fuguemax',
    agent: 'aaaaaaaaaaaa',
    ...(token === undefined ? {} : { token }),
    createSocket: (to, h) => {
      url = to
      handlers = h
      return {
        send: (data) => sent.push(decode(data) as ClientMessage),
        close: () => {
          closed += 1
        },
      }
    },
    setTimer: (fn, ms) => {
      const timer = { fn, ms, cancelled: false }
      timers.push(timer)
      return timer
    },
    clearTimer: (handle) => {
      ;(handle as { cancelled: boolean }).cancelled = true
    },
  }).then((o) => {
    outcome = o
    return o
  })
  const relay = (body: object, algorithm = 'fuguemax'): void => handlers!.message(encode({ v: PROTOCOL_VERSION, algorithm, ...body } as ServerMessage))
  return {
    sent,
    timers,
    promise,
    relay,
    open: () => handlers!.open(),
    drop: () => handlers!.close(),
    raw: (data: string) => handlers!.message(data),
    closedTimes: () => closed,
    url: () => url,
    outcome: () => outcome,
  }
}

const welcome = { t: 'welcome', doc: 'notes', version: { bob: 2 }, ops: [], meta: { title: 'Plan' } }
const gone = { t: 'error', code: 'gone', message: 'document notes was deleted' }

describe('deleting a document that is not open in this page', () => {
  it('says hello with nothing, sends delete after the welcome, and is done when the relay says gone', async () => {
    const d = start()
    expect(d.url()).toBe('ws://relay.test')
    expect(d.sent).toEqual([])
    d.open()
    expect(d.sent).toEqual([{ ...handshake, t: 'hello', doc: 'notes', agent: 'aaaaaaaaaaaa', version: {} }])
    d.relay(welcome)
    expect(d.sent.at(-1)).toEqual({ ...envelope, t: 'delete' })
    // Not deleted until the relay says so.
    await Promise.resolve()
    expect(d.outcome()).toBeNull()
    d.relay(gone)
    expect(await d.promise).toEqual({ ok: true })
    expect(d.closedTimes()).toBe(1)
    expect(d.timers.every((t) => t.cancelled)).toBe(true)
  })

  it('sends the key of the row it deletes in its hello, and none when the row has none', async () => {
    const d = start('abc.def')
    d.open()
    expect(d.sent).toEqual([{ ...handshake, t: 'hello', doc: 'notes', agent: 'aaaaaaaaaaaa', version: {}, token: 'abc.def' }])
    const plain = start()
    plain.open()
    expect(plain.sent[0]).not.toHaveProperty('token')
  })

  it('sends no delete when the welcome says the link is not the owner\'s, and says why', async () => {
    for (const role of ['read', 'write']) {
      const d = start('abc.def')
      d.open()
      d.relay({ ...welcome, role })
      const outcome = await d.promise
      expect(outcome).toEqual({ ok: false, why: 'refused', detail: 'only a link of the owner may delete the document' })
      expect(d.sent.map((m) => m.t)).toEqual(['hello'])
    }
    const owner = start('abc.def')
    owner.open()
    owner.relay({ ...welcome, role: 'owner' })
    expect(owner.sent.map((m) => m.t)).toEqual(['hello', 'delete'])
  })

  it('reports a relay that asks for a key the row does not have', async () => {
    const d = start()
    d.open()
    d.relay({ t: 'error', code: 'forbidden', message: 'this document opens only with a link that carries a key' })
    const outcome = await d.promise
    expect(outcome).toEqual({ ok: false, why: 'refused', detail: 'forbidden: this document opens only with a link that carries a key' })
    if (outcome.ok) throw new Error('unreachable')
    expect(deleteFailedText(outcome)).toContain('Nothing was deleted')
  })

  it('takes gone as the answer to the hello: the document was deleted already', async () => {
    const d = start()
    d.open()
    d.relay(gone)
    expect(await d.promise).toEqual({ ok: true })
    expect(d.sent.map((m) => m.t)).toEqual(['hello'])
  })

  it('reads past what the others in the document are doing', async () => {
    const d = start()
    d.open()
    d.relay(welcome)
    d.relay({ t: 'presence', agent: 'bob', state: null })
    d.relay({ t: 'meta', title: 'Renamed meanwhile' })
    d.relay({ t: 'ops', ops: [] })
    expect(d.sent.map((m) => m.t)).toEqual(['hello', 'delete'])
    d.relay(gone)
    expect(await d.promise).toEqual({ ok: true })
  })

  it('reports a refusal with the reason the relay gave, and sends no delete', async () => {
    const d = start()
    d.open()
    d.relay({ t: 'error', code: 'algorithm-mismatch', message: 'document notes uses rga, not fuguemax' }, 'rga')
    const outcome = await d.promise
    expect(outcome).toEqual({ ok: false, why: 'refused', detail: 'algorithm-mismatch: document notes uses rga, not fuguemax' })
    expect(d.sent.map((m) => m.t)).toEqual(['hello'])
    if (outcome.ok) throw new Error('unreachable')
    expect(deleteFailedText(outcome)).toBe('Nothing was deleted. The relay refused: algorithm-mismatch: document notes uses rga, not fuguemax.')
  })

  it('reports an answer it cannot read as a refusal', async () => {
    const d = start()
    d.open()
    d.raw(JSON.stringify({ v: PROTOCOL_VERSION + 1, algorithm: 'fuguemax', t: 'welcome' }))
    expect(await d.promise).toMatchObject({ ok: false, why: 'refused' })
  })

  it('reports a relay that is not there, or that goes away before it answers, and deletes nothing', async () => {
    const never = start()
    never.drop()
    const outcome = await never.promise
    expect(outcome).toEqual({ ok: false, why: 'unreachable', detail: 'the connection closed before the relay answered' })
    expect(never.sent).toEqual([])
    if (outcome.ok) throw new Error('unreachable')
    expect(deleteFailedText(outcome)).toBe('Nothing was deleted: the connection closed before the relay answered. Is the relay running?')

    const lost = start()
    lost.open()
    lost.relay(welcome)
    lost.drop()
    expect(await lost.promise).toMatchObject({ ok: false, why: 'unreachable' })
  })

  it('gives up after the time limit, closes the socket, and ignores a late answer', async () => {
    const d = start()
    d.open()
    expect(d.timers.map((t) => t.ms)).toEqual([8000])
    d.timers[0]!.fn()
    expect(await d.promise).toEqual({ ok: false, why: 'unreachable', detail: 'the relay did not answer in time' })
    expect(d.closedTimes()).toBe(1)
    d.relay(welcome)
    d.relay(gone)
    d.drop()
    expect(d.sent.map((m) => m.t)).toEqual(['hello'])
    expect(d.closedTimes()).toBe(1)
  })
})
