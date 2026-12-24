import { Doc, rgaIntegrate } from '@dipper/core'
import { describe, expect, it } from 'vitest'
import { LocalCopy, MemoryCopyStorage, SAVE_EVERY_MS, SAVE_IDLE_MS } from '../src/local-copy.ts'
import type { CopyState } from '../src/local-copy.ts'

const SAFE: CopyState = { safe: true, title: 'Trip', role: undefined }

/** A page: a document with its copy, on a clock that the test moves. */
const page = (storage: MemoryCopyStorage, agent: string, options: { token?: string; state?: () => CopyState } = {}) => {
  const doc = new Doc(agent)
  let now = 1_000_000
  let timer: { at: number; fn: () => void } | null = null
  const errors: unknown[] = []
  const copy = new LocalCopy(storage, {
    doc,
    token: options.token ?? null,
    state: options.state ?? (() => SAFE),
    now: () => now,
    setTimer: (fn, ms) => (timer = { at: now + ms, fn }),
    clearTimer: () => (timer = null),
    onError: (e) => errors.push(e),
  })
  return {
    doc,
    copy,
    errors,
    /** Let `ms` pass, with every timer that falls due on the way. */
    pass: async (ms: number): Promise<void> => {
      const end = now + ms
      while (timer !== null && timer.at <= end) {
        const { at, fn } = timer
        now = at
        timer = null
        fn()
      }
      now = end
      await copy.settled()
    },
  }
}

describe('the copy of a document kept in the browser', () => {
  it('gives the next page load the same text, version, title and role', async () => {
    const storage = new MemoryCopyStorage()
    const a = page(storage, 'ann', { token: 'k', state: () => ({ ...SAFE, role: 'write' }) })
    expect(await a.copy.restore()).toBeNull()
    a.doc.insert(0, 'kept 🎉 here')
    a.doc.delete(0, 2)
    await a.pass(SAVE_IDLE_MS)

    const b = page(storage, 'bob', { token: 'k' })
    expect(await b.copy.restore()).toEqual({ title: 'Trip', role: 'write' })
    expect(b.doc.text()).toBe('pt 🎉 here')
    expect(b.doc.version()).toEqual(a.doc.version())
  })

  it('waits for a quiet moment, and then saves at most once in a while', async () => {
    const storage = new MemoryCopyStorage()
    const a = page(storage, 'ann')
    await a.copy.restore()
    for (let i = 0; i < 5; i++) {
      a.doc.insert(0, 'x')
      await a.pass(SAVE_IDLE_MS - 1)
    }
    expect(storage.writes).toBe(0)
    await a.pass(1)
    expect(storage.writes).toBe(1)
    a.doc.insert(0, 'y')
    await a.pass(SAVE_EVERY_MS - 1)
    expect(storage.writes).toBe(1)
    await a.pass(1)
    expect(storage.writes).toBe(2)
    // Nothing changed since: nothing is written.
    a.copy.changed()
    await a.pass(SAVE_EVERY_MS * 2)
    expect(storage.writes).toBe(2)
  })

  it('saves at once when asked to, and only what is not saved yet', async () => {
    const storage = new MemoryCopyStorage()
    const a = page(storage, 'ann')
    await a.copy.restore()
    a.doc.insert(0, 'now')
    a.copy.saveNow()
    a.copy.saveNow()
    await a.pass(0)
    expect(storage.writes).toBe(1)
  })

  it('never saves an edit that the relay has not confirmed', async () => {
    // A copy cannot send again what it holds, so a relay that lacks such an edit would never get it.
    const storage = new MemoryCopyStorage()
    let state: CopyState = { ...SAFE, safe: false }
    const a = page(storage, 'ann', { state: () => state })
    await a.copy.restore()
    a.doc.insert(0, 'unsent')
    await a.pass(SAVE_EVERY_MS)
    a.copy.saveNow()
    await a.pass(0)
    expect(storage.writes).toBe(0)
    state = SAFE
    a.copy.changed()
    await a.pass(SAVE_IDLE_MS)
    expect(storage.writes).toBe(1)
  })

  it('opens only with the key it was saved with', async () => {
    const storage = new MemoryCopyStorage()
    const a = page(storage, 'ann', { token: 'one' })
    await a.copy.restore()
    a.doc.insert(0, 'secret')
    await a.pass(SAVE_IDLE_MS)
    for (const token of ['two', undefined]) {
      const other = page(storage, 'bob', token === undefined ? {} : { token })
      expect(await other.copy.restore()).toBeNull()
      expect(other.doc.text()).toBe('')
    }
    const again = page(storage, 'cat', { token: 'one' })
    await again.copy.restore()
    expect(again.doc.text()).toBe('secret')
  })

  it('drops a copy that is damaged, of another format or of another ordering, and starts empty', async () => {
    const saved = async (): Promise<MemoryCopyStorage> => {
      const storage = new MemoryCopyStorage()
      const a = page(storage, 'ann')
      await a.copy.restore()
      a.doc.insert(0, 'abc')
      await a.pass(SAVE_IDLE_MS)
      return storage
    }
    const rga = new Doc('ann', { integrate: rgaIntegrate })
    rga.insert(0, 'abc')
    const damage: Record<string, (row: Record<string, unknown>) => unknown> = {
      'not a record': () => 'text',
      'text that is not JSON': (row) => ({ ...row, snapshot: '{' }),
      'another format': (row) => ({ ...row, snapshot: (row.snapshot as string).replace('"format":1', '"format":2') }),
      'text beyond the version': (row) => ({ ...row, snapshot: (row.snapshot as string).replace('"abc"', '"abcd"') }),
      'another ordering': (row) => ({ ...row, snapshot: JSON.stringify(rga.snapshot()) }),
      'an unknown role': (row) => ({ ...row, role: 'king' }),
      'a title that is no text': (row) => ({ ...row, title: 7 }),
    }
    for (const [what, change] of Object.entries(damage)) {
      const storage = await saved()
      storage.row = change(storage.row as Record<string, unknown>)
      const b = page(storage, 'bob')
      expect(await b.copy.restore(), what).toBeNull()
      expect(storage.row, what).toBeNull()
      expect(b.doc.text(), what).toBe('')
      // The document is still good for use.
      b.doc.insert(0, 'new')
      expect(b.doc.text(), what).toBe('new')
    }
  })

  it('is not replaced by a tab that is behind', async () => {
    const storage = new MemoryCopyStorage()
    const old = page(storage, 'old')
    await old.copy.restore()
    old.doc.insert(0, 'a')
    const first = old.doc.allOps()
    const fresh = page(storage, 'fresh')
    await fresh.copy.restore()
    fresh.doc.applyAll(first)
    fresh.doc.insert(1, 'b')
    await fresh.pass(SAVE_IDLE_MS)
    await old.pass(SAVE_IDLE_MS)
    const next = page(storage, 'next')
    await next.copy.restore()
    expect(next.doc.text()).toBe('ab')
  })

  it('goes when told to, and a save that was due does not bring it back', async () => {
    const storage = new MemoryCopyStorage()
    const a = page(storage, 'ann')
    await a.copy.restore()
    a.doc.insert(0, 'abc')
    a.copy.saveNow()
    a.doc.insert(0, 'more')
    a.copy.forget()
    await a.pass(SAVE_EVERY_MS)
    expect(storage.row).toBeNull()
  })

  it('leaves the page working when the storage fails', async () => {
    const broken = { load: () => Promise.reject(new Error('no')), save: () => Promise.reject(new Error('no')), remove: () => Promise.reject(new Error('no')) }
    const a = page(broken as unknown as MemoryCopyStorage, 'ann')
    expect(await a.copy.restore()).toBeNull()
    a.doc.insert(0, 'abc')
    await a.pass(SAVE_IDLE_MS)
    a.copy.forget()
    await a.pass(0)
    expect(a.doc.text()).toBe('abc')
    expect(a.errors.length).toBe(3)
  })
})
