import { describe, expect, it } from 'vitest'
import { Doc } from '@dipper/core'
import type { Id, Op } from '@dipper/core'
import { MemoryQueueStorage, OfflineQueue } from '../src/offline-queue.ts'
import type { QueueStorage } from '../src/offline-queue.ts'

/** Storage that records its calls and can be told to fail. */
class SpyStorage extends MemoryQueueStorage {
  readonly calls: string[] = []
  failing = false

  override async load(): Promise<Op[]> {
    this.calls.push('load')
    if (this.failing) throw new Error('storage is gone')
    return super.load()
  }

  override async put(ops: readonly Op[]): Promise<void> {
    this.calls.push(`put ${ops.length}`)
    if (this.failing) throw new Error('storage is gone')
    return super.put(ops)
  }

  override async remove(ids: readonly Id[]): Promise<void> {
    this.calls.push(`remove ${ids.length}`)
    if (this.failing) throw new Error('storage is gone')
    return super.remove(ids)
  }
}

const attach = async (storage: QueueStorage, agent = 'ann') => {
  const doc = new Doc(agent)
  const errors: unknown[] = []
  const queue = new OfflineQueue(storage, { onError: (e) => errors.push(e) })
  const found = await queue.restore(doc)
  return { doc, queue, found, errors }
}

describe('offline queue', () => {
  it('stores the local edits of one tick in one call, and remote ops never', async () => {
    const storage = new SpyStorage()
    const { doc, queue } = await attach(storage)
    doc.insert(0, 'abc')
    doc.delete(1, 1)
    doc.applyAll(new Doc('bob').insert(0, 'xyz'))
    expect(queue.size).toBe(4)
    await queue.flushed()
    expect(storage.calls).toEqual(['load', 'put 4'])
    expect(storage.size).toBe(4)
  })

  it('forgets ops once the relay holds them, and keeps the rest', async () => {
    const storage = new SpyStorage()
    const { doc, queue } = await attach(storage)
    doc.insert(0, 'abcde')
    await queue.flushed()
    queue.acked({ ann: 3, bob: 9 })
    expect(queue.size).toBe(2)
    await queue.flushed()
    expect(storage.calls).toEqual(['load', 'put 5', 'remove 3'])
    expect((await storage.load()).map((op) => op.id.seq).sort()).toEqual([3, 4])

    // Nothing new is covered: no storage call.
    queue.acked({ ann: 3 })
    queue.acked({})
    await queue.flushed()
    expect(storage.calls.filter((call) => call.startsWith('remove'))).toEqual(['remove 3'])
    queue.acked({ ann: 5 })
    await queue.flushed()
    expect(storage.size).toBe(0)
    expect(queue.size).toBe(0)
  })

  it('never stores an op that was confirmed in the same tick it was made', async () => {
    const storage = new SpyStorage()
    const { doc, queue } = await attach(storage)
    doc.insert(0, 'ab')
    queue.acked({ ann: 1 })
    doc.insert(2, 'c')
    expect(queue.size).toBe(2)
    await queue.flushed()
    expect(storage.calls).toEqual(['load', 'put 2'])
    expect((await storage.load()).map((op) => op.id.seq).sort()).toEqual([1, 2])
  })

  it('gives the next page load the edits the relay never confirmed, under their old replica ID', async () => {
    const storage = new MemoryQueueStorage()
    const first = await attach(storage, 'page-1')
    first.doc.insert(0, 'hello')
    first.doc.delete(0, 1)
    await first.queue.flushed()
    first.queue.detach()

    const second = await attach(storage, 'page-2')
    expect(second.found).toBe(6)
    expect(second.doc.text()).toBe('ello')
    expect(second.doc.version()).toEqual({ 'page-1': 6 })
    expect(second.doc.itemIds()).toEqual(first.doc.itemIds())
    expect(second.queue.size).toBe(6)

    // The new page edits under its own ID, and both sets stay queued until confirmed.
    second.doc.insert(4, '!')
    await second.queue.flushed()
    expect(storage.size).toBe(7)
    second.queue.acked({ 'page-1': 6 })
    await second.queue.flushed()
    expect((await storage.load()).map((op) => op.id)).toEqual([{ agent: 'page-2', seq: 0 }])
  })

  it('holds a restored op back until the text it depends on arrives', async () => {
    const storage = new MemoryQueueStorage()
    const author = new Doc('bob')
    const base = author.insert(0, 'base')
    const first = await attach(storage, 'page-1')
    first.doc.applyAll(base)
    first.doc.insert(4, '+mine')
    await first.queue.flushed()

    const second = await attach(storage, 'page-2')
    expect(second.found).toBe(5)
    expect(second.doc.text()).toBe('')
    expect(second.doc.pendingCount).toBe(5)
    second.doc.applyAll(base)
    expect(second.doc.text()).toBe('base+mine')
    expect(second.doc.pendingCount).toBe(0)
  })

  it('skips a stored record that is not an op', async () => {
    const storage = new MemoryQueueStorage()
    const good = new Doc('page-1').insert(0, 'ok')
    await storage.put([good[0]!, { id: { agent: 'junk', seq: 0 }, kind: 'ins' } as unknown as Op, good[1]!])
    const { doc, found } = await attach(storage, 'page-2')
    expect(found).toBe(2)
    expect(doc.text()).toBe('ok')
  })

  it('reports a storage failure and keeps the page working', async () => {
    const storage = new SpyStorage()
    storage.failing = true
    const { doc, queue, found, errors } = await attach(storage)
    expect(found).toBe(0)
    expect(errors).toHaveLength(1)
    doc.insert(0, 'ab')
    await queue.flushed()
    queue.acked({ ann: 2 })
    await queue.flushed()
    expect(errors).toHaveLength(3)
    expect(doc.text()).toBe('ab')
    expect(queue.size).toBe(0)
  })

  it('attaches to one document only, and stops storing after detach', async () => {
    const storage = new MemoryQueueStorage()
    const { doc, queue } = await attach(storage)
    await expect(queue.restore(new Doc('other'))).rejects.toThrow(/already attached/)
    queue.detach()
    doc.insert(0, 'a')
    await queue.flushed()
    expect(storage.size).toBe(0)
  })
})
