import { describe, expect, it } from 'vitest'
import { Doc } from '@dipper/core'
import type { OpLogStores } from '../src/store/types.ts'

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
  })
}
