import { describe, expect, it } from 'vitest'
import { Doc } from '@dipper/core'
import type { Op } from '@dipper/core'
import { LocalCopy, MemoryCopyStorage } from '../../client/src/local-copy.ts'
import { MemoryQueueStorage, OfflineQueue } from '../../client/src/offline-queue.ts'
import { SyncClient } from '../../client/src/sync.ts'
import type { SocketHandlers } from '../../client/src/sync.ts'
import { Relay } from '../src/relay.ts'
import type { Connection } from '../src/relay.ts'
import { MemoryStores } from '../src/store/memory.ts'
import { Conn, frame } from './helpers.ts'

/**
 * The real relay, sync client and offline queue wired together in memory.
 * Frames wait in one queue until `run`, so a test decides what was delivered
 * before a page died.
 */
const world = () => {
  const stores = new MemoryStores()
  const relay = new Relay(stores)
  const inFlight: (() => void)[] = []
  const run = (): void => {
    while (inFlight.length > 0) inFlight.shift()!()
  }

  /** One page load: a new document under a new replica ID, with whatever `storage` and `copies` kept. */
  const open = async (agent: string, storage: MemoryQueueStorage, copies = new MemoryCopyStorage()) => {
    const doc = new Doc(agent)
    const copy = new LocalCopy(copies, {
      doc,
      token: null,
      state: () => ({ safe: client.status === 'live' && client.pending === 0, title: null, role: undefined }),
      // Saved only when a test says so.
      setTimer: () => 0,
      clearTimer: () => {},
    })
    await copy.restore()
    const held = doc.version()
    const queue = new OfflineQueue(storage)
    const restored = await queue.restore(doc)
    /** The page is gone: nothing more arrives in either direction. */
    let dead = false
    /** The relay's frames no longer reach the page, as when it dies with an ack on the way. */
    let deaf = false
    const retries: (() => void)[] = []
    const startedOver = { times: 0 }
    const client: SyncClient = new SyncClient({
      url: 'memory',
      docName: 'notes',
      doc,
      onAcked: (version) => queue.acked(version),
      onStartOver: () => startedOver.times++,
      setTimer: (fn) => retries.push(fn),
      clearTimer: () => {},
      createSocket: (_url, handlers: SocketHandlers) => {
        let closed = false
        const conn: Connection = {
          send: (data) => inFlight.push(() => (closed || dead || deaf ? undefined : handlers.message(data))),
          close: () => inFlight.push(() => (closed || dead ? undefined : handlers.close())),
          isOpen: () => !closed && !dead,
        }
        inFlight.push(() => (closed || dead ? undefined : handlers.open()))
        return {
          send: (data) => inFlight.push(() => (dead ? undefined : relay.receive(conn, data))),
          close: () => {
            if (closed) return
            closed = true
            inFlight.push(() => relay.disconnect(conn))
          },
        }
      },
    })
    client.start(held)
    run()
    return {
      doc,
      copy,
      queue,
      client,
      restored,
      /** How often the relay told this page to start over. */
      startedOver,
      /** Stop hearing the relay. What the page already sent still arrives there. */
      deafen: (): void => {
        deaf = true
      },
      /** The tab is closed or crashes: no goodbye, the relay only sees the socket go. */
      kill: async (): Promise<void> => {
        await queue.flushed()
        dead = true
        queue.detach()
        client.stop()
        run()
      },
      /** Let storage and the network settle. */
      settle: async (): Promise<void> => {
        await queue.flushed()
        run()
        await queue.flushed()
      },
    }
  }

  /**
   * Every op the relay ever logged, in log order: the archive, then the log.
   * Read from the store and not through the relay, which no longer sends the
   * ops below the base of a log that was cut.
   */
  const log = (): Op[] => stores.historyOf('notes').map((entry) => entry.op)
  /** Every op of the log applies exactly once, front to back, and gives this text. */
  const replayed = (): string => {
    const replica = new Doc('replica')
    for (const op of log()) expect(replica.apply(op), `${op.id.agent}:${op.id.seq}`).toBe(1)
    return replica.text()
  }
  return { relay, stores, open, run, log, replayed }
}

describe('a document deleted while a tab was away', () => {
  it('keeps the unsent edits in the queue on gone, and sends them after a restore', async () => {
    const { relay, stores, open, replayed } = world()
    const storage = new MemoryQueueStorage()
    const away = await open('ann', storage)
    away.doc.insert(0, 'seed')
    await away.settle()
    away.client.setOnline(false)
    away.doc.insert(4, '!!')
    await away.settle()
    expect(storage.size).toBe(2)

    // Someone else deletes the document.
    const other = new Conn()
    relay.receive(other, frame({ t: 'hello', doc: 'notes', agent: 'bob', version: {} }))
    relay.receive(other, frame({ t: 'delete' }))

    away.client.setOnline(true)
    await away.settle()
    expect(away.client.status).toBe('gone')
    expect(away.client.pending).toBe(2)
    expect(storage.size).toBe(2)
    await away.kill()

    // On the relay's machine: the restore clears `deletedAt`.
    const log = stores.open('notes', 'fuguemax')
    const record = log.loadRecord()
    if (record === null) throw new Error('no record')
    log.saveRecord({ ...record, deletedAt: null })
    log.close()

    const back = await open('ann2', storage)
    expect(back.restored).toBe(2)
    await back.settle()
    expect(back.client.status).toBe('live')
    expect(back.client.pending).toBe(0)
    expect(storage.size).toBe(0)
    expect(replayed()).toBe('seed!!')
  })
})

describe('offline edits', () => {
  it('lets two clients edit while disconnected and converge when they reconnect', async () => {
    const { open, replayed, log } = world()
    const [a, b] = [await open('ann', new MemoryQueueStorage()), await open('bob', new MemoryQueueStorage())]
    a.doc.insert(0, 'hello world')
    await a.settle()
    await b.settle()
    expect(b.doc.text()).toBe('hello world')

    a.client.setOnline(false)
    b.client.setOnline(false)
    a.doc.insert(5, ',')
    a.doc.delete(0, 1)
    a.doc.insert(0, 'H')
    b.doc.insert(11, '!')
    b.doc.insert(5, ' there')
    await a.settle()
    await b.settle()
    expect(a.doc.text()).toBe('Hello, world')
    expect(b.doc.text()).toBe('hello there world!')
    expect(a.client.pending).toBe(3)
    expect(b.client.pending).toBe(7)
    expect(a.queue.size).toBe(3)

    a.client.setOnline(true)
    b.client.setOnline(true)
    await a.settle()
    await b.settle()
    await a.settle()
    expect(a.doc.text()).toBe(b.doc.text())
    expect(a.doc.itemIds()).toEqual(b.doc.itemIds())
    expect(a.doc.text()).toMatch(/^Hello(, there|  there,| there,) world!$/)
    expect(replayed()).toBe(a.doc.text())
    expect(log()).toHaveLength(a.doc.allOps().length)
    expect([a.client.pending, b.client.pending, a.queue.size, b.queue.size]).toEqual([0, 0, 0, 0])
  })

  it('resends the queue of a page that died before the ack, and the relay keeps each op once', async () => {
    const { open, log, replayed } = world()
    const storage = new MemoryQueueStorage()
    const first = await open('page-1', storage)
    first.doc.insert(0, 'abc')
    // The ops reach the relay, the ack does not reach the page.
    first.deafen()
    await first.settle()
    expect(log()).toHaveLength(3)
    expect(first.client.pending).toBe(3)
    await first.kill()
    expect(storage.size).toBe(3)

    const second = await open('page-2', storage)
    expect(second.restored).toBe(3)
    await second.settle()
    expect(second.doc.text()).toBe('abc')
    expect(second.client.pending).toBe(0)
    expect(storage.size).toBe(0)
    expect(log()).toHaveLength(3)
    expect(replayed()).toBe('abc')
  })

  it('sends the queue of a page that died before anything reached the relay', async () => {
    const { open, log, replayed } = world()
    const storage = new MemoryQueueStorage()
    const first = await open('page-1', storage)
    first.doc.insert(0, 'abc')
    first.doc.delete(1, 1)
    // Killed with the ops written to storage and still on their way to the relay.
    await first.kill()
    expect(log()).toHaveLength(0)
    expect(storage.size).toBe(4)

    const second = await open('page-2', storage)
    expect(second.doc.text()).toBe('ac')
    await second.settle()
    expect(storage.size).toBe(0)
    expect(log()).toHaveLength(4)
    expect(replayed()).toBe('ac')

    // A third load finds nothing left to resend.
    await second.kill()
    const third = await open('page-3', storage)
    expect(third.restored).toBe(0)
    await third.settle()
    expect(third.doc.text()).toBe('ac')
    expect(log()).toHaveLength(4)
  })

  it('keeps offline edits across a reload made while offline, on top of a snapshot', async () => {
    const { relay, open, replayed, log } = world()
    const storage = new MemoryQueueStorage()
    const other = await open('bob', new MemoryQueueStorage())
    other.doc.insert(0, 'base text')
    await other.settle()
    const first = await open('page-1', storage)
    expect(first.doc.text()).toBe('base text')

    first.client.setOnline(false)
    first.doc.insert(9, ' plus mine')
    first.doc.delete(0, 5)
    await first.settle()
    await first.kill()
    // Everyone has left, so the relay saved a snapshot. The next load starts from it.
    await other.kill()
    const probe = new Conn()
    relay.receive(probe, frame({ t: 'hello', doc: 'notes', agent: 'probe', version: {} }))
    expect(probe.take()).toEqual([expect.objectContaining({ t: 'welcome', ops: [], snapshot: expect.anything() })])
    relay.disconnect(probe)

    const second = await open('page-2', storage)
    expect(second.restored).toBe(15)
    await second.settle()
    expect(second.doc.text()).toBe('text plus mine')
    expect(second.client.pending).toBe(0)
    expect(storage.size).toBe(0)
    expect(replayed()).toBe('text plus mine')
    expect(log()).toHaveLength(9 + 15)
  })
})

describe('a client that was away too long', () => {
  type Page = Awaited<ReturnType<ReturnType<typeof world>['open']>>
  /**
   * The page leaves and comes back. When it was the last one in the document,
   * the relay saves a snapshot as it leaves. The second such snapshot cuts
   * the log below the first.
   */
  const comeAndGo = async (page: Page): Promise<void> => {
    page.client.setOnline(false)
    await page.settle()
    page.client.setOnline(true)
    await page.settle()
  }
  /** Where the log of `notes` begins, as the store has it. */
  const cutAt = (stores: MemoryStores): number => stores.archiveOf('notes').length

  it('starts over from the snapshot, keeps its offline edits and empties its queue', async () => {
    const { stores, open, log } = world()
    const storage = new MemoryQueueStorage()
    const [a, b] = [await open('ann', storage), await open('bob', new MemoryQueueStorage())]
    a.doc.insert(0, 'shared text')
    await a.settle()
    await b.settle()
    expect(b.doc.text()).toBe('shared text')

    a.client.setOnline(false)
    a.doc.insert(11, ' by ann')
    a.doc.delete(0, 1)
    a.doc.insert(0, 'S')
    await a.settle()
    expect(a.queue.size).toBe(9)

    // Bob keeps typing, and leaves and comes back twice. The second snapshot cuts
    // the log below the first, which is past everything Ann has seen.
    b.doc.insert(6, ' more')
    await b.settle()
    await comeAndGo(b)
    expect(cutAt(stores)).toBe(0)
    b.doc.delete(b.doc.length - 4, 4)
    await b.settle()
    await comeAndGo(b)
    expect(b.doc.text()).toBe('shared more ')
    expect(cutAt(stores)).toBe(16)

    a.client.setOnline(true)
    await a.settle()
    await b.settle()
    await a.settle()
    expect(a.startedOver.times).toBe(1)
    expect(b.startedOver.times).toBe(0)
    expect(a.client.status).toBe('live')
    expect(a.doc.text()).toBe(b.doc.text())
    expect(a.doc.itemIds()).toEqual(b.doc.itemIds())
    // Both sides are in it: Ann's capital and her last words, Bob's word and his delete of "text".
    expect(a.doc.text()).toBe('Shared more  by ann')
    expect([a.client.pending, a.queue.size, storage.size]).toEqual([0, 0, 0])
    // The relay holds every op once, and they replay to the same document.
    const replica = new Doc('replica')
    for (const op of log()) expect(replica.apply(op), `${op.id.agent}:${op.id.seq}`).toBe(1)
    expect(replica.itemIds()).toEqual(a.doc.itemIds())

    // Ann keeps editing under the same replica ID, and no ID is used twice.
    a.doc.insert(0, '>')
    await a.settle()
    await b.settle()
    expect(b.doc.text()).toBe('>Shared more  by ann')
    expect(log()).toHaveLength(Object.values(b.doc.version()).reduce((sum, seq) => sum + seq, 0))
  })

  it('starts over with nothing unsent and ends equal', async () => {
    const { stores, open } = world()
    const [a, b] = [await open('ann', new MemoryQueueStorage()), await open('bob', new MemoryQueueStorage())]
    a.doc.insert(0, 'one two three')
    await a.settle()
    await b.settle()

    a.client.setOnline(false)
    b.doc.delete(4, 4)
    await b.settle()
    await comeAndGo(b)
    b.doc.insert(b.doc.length, ' four')
    await b.settle()
    await comeAndGo(b)
    expect(cutAt(stores)).toBe(17)

    a.client.setOnline(true)
    await a.settle()
    expect(a.startedOver.times).toBe(1)
    expect(a.client.status).toBe('live')
    expect(a.doc.text()).toBe('one three four')
    expect(a.doc.itemIds()).toEqual(b.doc.itemIds())
    expect([a.client.pending, a.queue.size]).toEqual([0, 0])
  })

  it('starts over a page that opened from a copy older than the cut, and keeps the edits it made on top of the copy', async () => {
    const { stores, open, log } = world()
    const [storage, copies] = [new MemoryQueueStorage(), new MemoryCopyStorage()]
    const [a, b] = [await open('ann', storage, copies), await open('bob', new MemoryQueueStorage())]
    b.doc.insert(0, 'shared text')
    await b.settle()
    await a.settle()
    a.copy.saveNow()
    await a.copy.settled()
    // Edits after the copy, made with no connection: they are in the queue alone.
    a.client.setOnline(false)
    a.doc.insert(6, '!')
    await a.kill()

    b.doc.insert(6, ' more')
    await b.settle()
    await comeAndGo(b)
    b.doc.delete(b.doc.length - 4, 4)
    await b.settle()
    await comeAndGo(b)
    expect(cutAt(stores)).toBe(16)

    const again = await open('ann2', storage, copies)
    // The handshake has run. The copy is what this page began with, and the relay told it to start over.
    await again.settle()
    await b.settle()
    expect(again.startedOver.times).toBe(1)
    expect(again.client.status).toBe('live')
    expect(again.doc.itemIds()).toEqual(b.doc.itemIds())
    expect(again.doc.text()).toBe(b.doc.text())
    expect(again.doc.text()).toContain('!')
    expect([again.client.pending, again.queue.size, storage.size]).toEqual([0, 0, 0])
    expect(log().filter((op) => op.id.agent === 'ann')).toHaveLength(1)
  })

  it('does not start over a client that has everything below the base', async () => {
    const { stores, open } = world()
    const [a, b] = [await open('ann', new MemoryQueueStorage()), await open('bob', new MemoryQueueStorage())]
    a.doc.insert(0, 'abc')
    await a.settle()
    await b.settle()

    // The first snapshot holds exactly what Ann has seen. The second one cuts the log there.
    a.client.setOnline(false)
    await a.settle()
    await comeAndGo(b)
    b.doc.insert(3, 'def')
    await b.settle()
    await comeAndGo(b)
    expect(cutAt(stores)).toBe(3)
    a.client.setOnline(true)
    await a.settle()
    expect(a.startedOver.times).toBe(0)
    expect(a.doc.text()).toBe('abcdef')
  })
})
