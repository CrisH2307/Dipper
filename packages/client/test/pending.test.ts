import { describe, expect, it } from 'vitest'
import { Doc, PROTOCOL_VERSION, decode, encode } from '@dipper/core'
import type { ClientMessage, ServerMessage } from '@dipper/core'
import { watchPending } from '../src/pending.ts'
import { SyncClient } from '../src/sync.ts'
import type { SocketHandlers } from '../src/sync.ts'

const tick = (): Promise<void> => new Promise((resolve) => queueMicrotask(resolve))

/** A relay stand-in: welcomes with nothing, and acknowledges ops only when told to. */
const setup = () => {
  const doc = new Doc('aaaaaaaaaaaa')
  const shown: number[] = []
  let handlers: SocketHandlers | null = null
  const unacked: ClientMessage[] = []
  const reply = (body: object): void =>
    handlers?.message(encode({ v: PROTOCOL_VERSION, algorithm: doc.algorithm, ...body } as ServerMessage))
  const sync = new SyncClient({
    url: 'ws://relay.test',
    docName: 'demo',
    doc,
    onPending: () => watch.refresh(),
    createSocket: (_url, h) => {
      handlers = h
      return {
        send: (data) => {
          const message = decode(data) as ClientMessage
          if (message.t === 'hello') reply({ t: 'welcome', doc: message.doc, version: {}, ops: [] })
          else unacked.push(message)
        },
        close: () => {},
      }
    },
  })
  const watch = watchPending(doc, () => sync.pending, (count) => shown.push(count))
  const ack = (): void => {
    unacked.length = 0
    reply({ t: 'ack', version: doc.version() })
  }
  const open = (): void => handlers?.open()
  return { doc, sync, watch, shown, ack, open }
}

describe('pending count', () => {
  it('shows every op typed while offline, from the first one', async () => {
    const { doc, sync, watch, shown } = setup()
    sync.start()
    sync.setOnline(false)
    watch.refresh()
    expect(shown).toEqual([0])
    doc.insert(0, 'a')
    await tick()
    expect(shown).toEqual([0, 1])
    doc.insert(1, 'bc')
    await tick()
    expect(shown.at(-1)).toBe(3)
    expect(sync.pending).toBe(3)
    doc.delete(0, 2)
    await tick()
    expect(shown.at(-1)).toBe(5)
  })

  it('goes back to zero when the relay acknowledges', async () => {
    const { doc, sync, watch, shown, ack, open } = setup()
    sync.start()
    open()
    expect(sync.status).toBe('live')
    watch.refresh()
    doc.insert(0, '😀x')
    await tick()
    expect(shown.at(-1)).toBe(2)
    ack()
    expect(shown.at(-1)).toBe(0)
  })

  it('reads once for many ops made in one call', async () => {
    const doc = new Doc('aaaaaaaaaaaa')
    const deferred: (() => void)[] = []
    let reads = 0
    const shown: number[] = []
    watchPending(
      doc,
      () => {
        reads++
        return doc.allOps().length
      },
      (count) => shown.push(count),
      (fn) => deferred.push(fn),
    )
    doc.insert(0, 'hello')
    expect(deferred).toHaveLength(1)
    deferred.shift()?.()
    expect(reads).toBe(1)
    expect(shown).toEqual([5])
    doc.insert(5, '!')
    expect(deferred).toHaveLength(1)
  })

  it('does not read for remote ops, and not at all once stopped', async () => {
    const doc = new Doc('aaaaaaaaaaaa')
    const other = new Doc('bbbbbbbbbbbb')
    let reads = 0
    const watch = watchPending(
      doc,
      () => {
        reads++
        return 0
      },
      () => {},
    )
    doc.applyAll(other.insert(0, 'remote'))
    await tick()
    expect(reads).toBe(0)
    doc.insert(0, 'x')
    watch.stop()
    await tick()
    doc.insert(0, 'y')
    await tick()
    expect(reads).toBe(0)
  })
})
