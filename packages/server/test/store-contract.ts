import { describe, expect, it } from 'vitest'
import { Doc } from '@dipper/core'
import type { DocRecord, OpLogStores } from '../src/store/types.ts'

/** What the relay relies on from any store. Run against each implementation. */
export const storeContract = (name: string, withStores: (run: (stores: OpLogStores) => void) => void): void => {
  describe(`${name}: store contract`, () => {
    it('numbers appended ops from 0 with no gaps and reads them back in order', () => {
      withStores((stores) => {
        const ops = new Doc('ann').insert(0, 'abcde')
        const log = stores.open('notes', 'fuguemax')
        expect(log.size).toBe(0)
        expect(log.append(ops.slice(0, 2))).toEqual([0, 1])
        expect(log.append([])).toEqual([])
        expect(log.append(ops.slice(2))).toEqual([2, 3, 4])
        expect(log.size).toBe(5)
        expect(log.readFrom(0)).toEqual(ops.map((op, seq) => ({ seq, op })))
        expect(log.readFrom(3)).toEqual(ops.slice(3).map((op, i) => ({ seq: 3 + i, op })))
        expect(log.readFrom(5)).toEqual([])
        expect(() => log.readFrom(-1)).toThrow(RangeError)
        log.close()
      })
    })

    it('counts the bytes of the log from any entry on, the same after close and open', () => {
      withStores((stores) => {
        // The third character takes 2 bytes as UTF-8, and it must count as 2.
        const ops = new Doc('ann').insert(0, 'ab\u00e9de')
        let log = stores.open('notes', 'fuguemax')
        expect(log.bytesFrom(0)).toBe(0)
        log.append(ops.slice(0, 2))
        log.append(ops.slice(2))
        const from = (): number[] => [0, 1, 2, 3, 4, 5].map((seq) => log.bytesFrom(seq))
        const before = from()
        expect(before[5]).toBe(0)
        // Each entry is a line of JSON that holds its op, and counts for at least the bytes of that op.
        for (let seq = 0; seq < 5; seq++) expect(before[seq]! - before[seq + 1]!).toBeGreaterThanOrEqual(Buffer.byteLength(JSON.stringify(ops[seq])))
        // Entries 0, 1, 3 and 4 differ only in digits and one ASCII letter. Entry 2 holds the character of 2 bytes.
        expect(before[2]! - before[3]!).toBe(before[3]! - before[4]! + 1)
        for (const bad of [-1, 6, 1.5]) expect(() => log.bytesFrom(bad)).toThrow(RangeError)
        log.close()
        expect(() => log.bytesFrom(0)).toThrow(/closed/)
        log = stores.open('notes', 'fuguemax')
        expect(from()).toEqual(before)
        log.close()
      })
    })

    it('keeps the log and its algorithm across close and open', () => {
      withStores((stores) => {
        const ops = new Doc('ann').insert(0, 'abc')
        const first = stores.open('notes', 'rga')
        first.append(ops.slice(0, 2))
        first.close()
        const second = stores.open('notes', 'fuguemax')
        expect(second.algorithm).toBe('rga')
        expect(second.docName).toBe('notes')
        expect(second.readFrom(0).map((e) => e.op)).toEqual(ops.slice(0, 2))
        expect(second.append(ops.slice(2))).toEqual([2])
        second.close()
        const third = stores.open('notes', 'rga')
        expect(third.readFrom(0)).toEqual(ops.map((op, seq) => ({ seq, op })))
        third.close()
      })
    })

    it('forgets a log that was opened but never appended to', () => {
      withStores((stores) => {
        const first = stores.open('notes', 'rga')
        expect(first.algorithm).toBe('rga')
        first.close()
        const second = stores.open('notes', 'fuguemax')
        expect(second.algorithm).toBe('fuguemax')
        second.close()
      })
    })

    it('keeps documents apart', () => {
      withStores((stores) => {
        const a = stores.open('a', 'rga')
        const b = stores.open('b', 'fuguemax')
        a.append(new Doc('ann').insert(0, 'x'))
        expect(b.size).toBe(0)
        expect(b.algorithm).toBe('fuguemax')
        a.close()
        b.close()
      })
    })

    it('refuses a second open of one log, and any use after close', () => {
      withStores((stores) => {
        const log = stores.open('notes', 'rga')
        expect(() => stores.open('notes', 'rga')).toThrow(/already open/)
        log.close()
        expect(() => log.append(new Doc('ann').insert(0, 'x'))).toThrow(/closed/)
        expect(() => log.readFrom(0)).toThrow(/closed/)
        stores.open('notes', 'rga').close()
      })
    })

    it('keeps the newest snapshot across close and open', () => {
      withStores((stores) => {
        const doc = new Doc('ann')
        const log = stores.open('notes', 'fuguemax')
        expect(log.loadSnapshot()).toBeNull()
        log.append(doc.insert(0, 'abc'))
        log.saveSnapshot({ seq: 3, snapshot: doc.snapshot() })
        log.append(doc.insert(3, 'de'))
        log.append(doc.delete(0, 1))
        const saved = { seq: 6, snapshot: doc.snapshot() }
        log.saveSnapshot(saved)
        expect(log.loadSnapshot()).toEqual(saved)
        log.close()
        const again = stores.open('notes', 'fuguemax')
        expect(again.loadSnapshot()).toEqual(saved)
        const copy = new Doc('bob')
        copy.loadSnapshot(again.loadSnapshot()!.snapshot)
        expect(copy.text()).toBe('bcde')
        again.close()
      })
    })

    it('refuses a snapshot that does not fit the log', () => {
      withStores((stores) => {
        const doc = new Doc('ann')
        const log = stores.open('notes', 'fuguemax')
        expect(() => log.saveSnapshot({ seq: 0, snapshot: doc.snapshot() })).toThrow(RangeError)
        log.append(doc.insert(0, 'abc'))
        expect(() => log.saveSnapshot({ seq: 4, snapshot: doc.snapshot() })).toThrow(RangeError)
        expect(() => log.saveSnapshot({ seq: 3, snapshot: { ...doc.snapshot(), algorithm: 'rga' } })).toThrow(/does not fit/)
        expect(log.loadSnapshot()).toBeNull()
        log.close()
        expect(() => log.saveSnapshot({ seq: 3, snapshot: doc.snapshot() })).toThrow(/closed/)
        expect(() => log.loadSnapshot()).toThrow(/closed/)
      })
    })

    it('keeps the snapshots of two documents apart', () => {
      withStores((stores) => {
        const doc = new Doc('ann')
        const a = stores.open('a', 'fuguemax')
        const b = stores.open('b', 'fuguemax')
        a.append(doc.insert(0, 'x'))
        a.saveSnapshot({ seq: 1, snapshot: doc.snapshot() })
        expect(b.loadSnapshot()).toBeNull()
        a.close()
        b.close()
      })
    })

    const record: DocRecord = { id: 'notes', title: 'Kế hoạch \u{1F600}', createdAt: 1000, updatedAt: 2000, deletedAt: null }

    it('has no record for a document that was never given one', () => {
      withStores((stores) => {
        const log = stores.open('notes', 'fuguemax')
        expect(log.loadRecord()).toBeNull()
        log.append(new Doc('ann').insert(0, 'abc'))
        expect(log.loadRecord()).toBeNull()
        log.close()
      })
    })

    it('reads a saved record back the same after a reopen, and the newest one wins', () => {
      withStores((stores) => {
        const log = stores.open('notes', 'fuguemax')
        log.saveRecord(record)
        expect(log.loadRecord()).toEqual(record)
        log.close()
        const again = stores.open('notes', 'fuguemax')
        expect(again.loadRecord()).toEqual(record)
        const renamed: DocRecord = { ...record, title: 'Second', updatedAt: 3000, deletedAt: 4000 }
        again.saveRecord(renamed)
        again.close()
        const third = stores.open('notes', 'fuguemax')
        expect(third.loadRecord()).toEqual(renamed)
        third.close()
      })
    })

    it('keeps the record of a document with no ops, without pinning its ordering', () => {
      withStores((stores) => {
        const first = stores.open('notes', 'rga')
        first.saveRecord({ ...record, title: null })
        first.close()
        const second = stores.open('notes', 'fuguemax')
        expect(second.algorithm).toBe('fuguemax')
        expect(second.size).toBe(0)
        expect(second.loadRecord()).toEqual({ ...record, title: null })
        second.close()
      })
    })

    it('keeps the records of two documents apart, and gives each caller its own copy', () => {
      withStores((stores) => {
        const a = stores.open('a', 'fuguemax')
        const b = stores.open('b', 'fuguemax')
        a.saveRecord({ ...record, id: 'a' })
        expect(b.loadRecord()).toBeNull()
        expect(a.loadRecord()).not.toBe(a.loadRecord())
        a.close()
        b.close()
      })
    })

    it('refuses a record of another document, a record that is not well formed, and any use after close', () => {
      withStores((stores) => {
        const log = stores.open('notes', 'fuguemax')
        const bad: unknown[] = [
          { ...record, id: 'other' },
          { ...record, title: '' },
          { ...record, title: ' padded ' },
          { ...record, title: 'two\nlines' },
          { ...record, title: 7 },
          { ...record, createdAt: -1 },
          { ...record, createdAt: 1.5 },
          { ...record, updatedAt: '2026' },
          { ...record, deletedAt: undefined },
          { ...record, deletedAt: 'never' },
        ]
        for (const b of bad) expect(() => log.saveRecord(b as DocRecord), JSON.stringify(b)).toThrow()
        expect(log.loadRecord()).toBeNull()
        log.close()
        expect(() => log.saveRecord(record)).toThrow(/closed/)
        expect(() => log.loadRecord()).toThrow(/closed/)
      })
    })
  })
}
