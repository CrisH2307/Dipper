import { describe, expect, it } from 'vitest'
import { isValidDocName } from '@dipper/core'
import { DocList, MemoryDocListStorage, isDocRow, newDocId, rowAddress } from '../src/doc-list.ts'
import type { DocListStorage, DocRow } from '../src/doc-list.ts'

const setup = () => {
  const clock = { now: 1000 }
  const storage = new MemoryDocListStorage()
  const list = new DocList(storage, () => clock.now)
  const open = async (id: string, title: string | null = null): Promise<void> => {
    clock.now += 1000
    await list.opened(id, `http://localhost:5173/?doc=${id}`, title)
  }
  const ids = async (): Promise<string[]> => (await list.rows()).map((r) => r.id)
  return { clock, storage, list, open, ids }
}

describe('document list', () => {
  it('gives one row per opened document, newest first', async () => {
    const { list, open, ids } = setup()
    expect(await list.rows()).toEqual([])
    await open('first')
    await open('second', 'Kế hoạch')
    await open('third')
    expect(await ids()).toEqual(['third', 'second', 'first'])
    expect((await list.rows())[1]).toEqual({ id: 'second', title: 'Kế hoạch', lastOpened: 3000, link: 'http://localhost:5173/?doc=second' })
  })

  it('moves a document that is opened again to the top and makes no second row', async () => {
    const { open, ids, list } = setup()
    await open('first')
    await open('second')
    await open('first', 'Now named')
    expect(await ids()).toEqual(['first', 'second'])
    expect((await list.rows())[0]).toMatchObject({ title: 'Now named', lastOpened: 4000 })
  })

  it('updates the title of a row on a rename and leaves its place in the list', async () => {
    const { open, ids, list } = setup()
    await open('first')
    await open('second')
    await list.titled('first', 'Renamed')
    expect(await ids()).toEqual(['second', 'first'])
    expect((await list.rows())[1]).toMatchObject({ id: 'first', title: 'Renamed', lastOpened: 2000 })
  })

  it('makes no row for a rename of a document that is not on the list', async () => {
    const { list } = setup()
    await list.titled('never-opened', 'Title')
    expect(await list.rows()).toEqual([])
  })

  it('removes a row and only that row, and the document can be listed again', async () => {
    const { open, ids, list } = setup()
    await open('first')
    await open('second')
    await list.remove('first')
    expect(await ids()).toEqual(['second'])
    await list.remove('not-there')
    await open('first')
    expect(await ids()).toEqual(['first', 'second'])
  })

  it('keeps the order of changes that are not awaited: open, then rename at once', async () => {
    // A storage that finishes its first write late, as a browser may.
    const inner = new MemoryDocListStorage()
    let slow = true
    const storage: DocListStorage = {
      all: () => inner.all(),
      remove: (id) => inner.remove(id),
      put: async (row) => {
        if (slow) {
          slow = false
          await new Promise((resolve) => setTimeout(resolve, 5))
        }
        await inner.put(row)
      },
    }
    const list = new DocList(storage, () => 1)
    void list.opened('doc', 'http://localhost:5173/?doc=doc', null)
    void list.titled('doc', 'Second')
    expect(await list.rows()).toEqual([{ id: 'doc', title: 'Second', lastOpened: 1, link: 'http://localhost:5173/?doc=doc' }])
  })

  it('carries on after a write that failed', async () => {
    const inner = new MemoryDocListStorage()
    let fail = true
    const storage: DocListStorage = {
      all: () => inner.all(),
      remove: (id) => inner.remove(id),
      put: (row) => {
        if (fail) {
          fail = false
          return Promise.reject(new Error('storage is full'))
        }
        return inner.put(row)
      },
    }
    const list = new DocList(storage, () => 1)
    await expect(list.opened('lost', 'x', null)).rejects.toThrow('storage is full')
    await list.opened('kept', 'x', null)
    expect((await list.rows()).map((r) => r.id)).toEqual(['kept'])
  })

  it('orders rows opened in the same millisecond the same way every time', async () => {
    const storage = new MemoryDocListStorage()
    const list = new DocList(storage, () => 5)
    await list.opened('b', 'x', null)
    await list.opened('a', 'x', null)
    expect((await list.rows()).map((r) => r.id)).toEqual(['a', 'b'])
  })
})

describe('new document ID', () => {
  it('is 16 characters that the relay takes as a document name', () => {
    const id = newDocId()
    expect(id).toMatch(/^[a-z2-7]{16}$/)
    expect(isValidDocName(id)).toBe(true)
    expect(id).not.toBe('demo')
  })

  it('is different every time: 1,000 new IDs are all different', () => {
    expect(new Set(Array.from({ length: 1000 }, () => newDocId())).size).toBe(1000)
  })

  it('uses every random byte, one letter each', () => {
    expect(newDocId((bytes) => bytes.fill(0))).toBe('a'.repeat(16))
    expect(newDocId((bytes) => bytes.fill(31))).toBe('7'.repeat(16))
    expect(newDocId((bytes) => bytes.set(Array.from({ length: 16 }, (_, i) => i + 250)))).toBe('234567abcdefghij')
  })
})

describe('the address of a row', () => {
  const page = 'http://localhost:5173/?doc=other#x'
  const row = (link: string, id = 'notes'): DocRow => ({ id, title: null, lastOpened: 1, link })

  it('is the stored address when that is this site and this document', () => {
    expect(rowAddress(row('http://localhost:5173/?doc=notes&editor=textarea#t=abc'), page)).toBe('http://localhost:5173/?doc=notes&editor=textarea#t=abc')
  })

  it('is a plain address of this site for anything else', () => {
    const plain = 'http://localhost:5173/?doc=notes'
    for (const link of ['https://elsewhere.example/?doc=notes', 'javascript:alert(1)', 'not an address', '', 'http://localhost:5173/?doc=another', 'http://localhost:5173/lab.html?doc=notes']) {
      expect(rowAddress(row(link), page), link).toBe(plain)
    }
  })
})

describe('a stored row', () => {
  it('is shown only when it has the shape of a row', () => {
    expect(isDocRow({ id: 'notes', title: null, lastOpened: 1, link: 'x' })).toBe(true)
    expect(isDocRow({ id: 'notes', title: 'T', lastOpened: 1, link: 'x' })).toBe(true)
    for (const bad of [null, 'row', {}, { id: 'a b', title: null, lastOpened: 1, link: 'x' }, { id: 'notes', title: 7, lastOpened: 1, link: 'x' }, { id: 'notes', title: null, lastOpened: '1', link: 'x' }, { id: 'notes', title: null, lastOpened: 1 }]) {
      expect(isDocRow(bad), JSON.stringify(bad)).toBe(false)
    }
  })
})
