import { describe, expect, it } from 'vitest'
import type { ItemStore } from '../src/index.ts'
import { id, item, snapshot, stores } from './store-helpers.ts'

/** "abcde" as five unrelated items, with b and d deleted. */
const sample = (make: () => ItemStore): ItemStore => {
  const store = make()
  ;[...'abcde'].forEach((ch, i) => store.insertAt(i, item('ann', i * 2, ch)))
  store.markDeleted(id('ann', 2))
  store.markDeleted(id('ann', 6))
  return store
}

for (const [name, make] of Object.entries(stores)) {
  describe(`item store contract (${name})`, () => {
    it('starts empty', () => {
      const store = make()
      expect(store.size).toBe(0)
      expect(store.visibleLength).toBe(0)
      expect([...store.items()]).toEqual([])
      expect(store.byId(id('ann', 0))).toBeUndefined()
      expect(store.indexOfId(id('ann', 0))).toBe(-1)
      expect(store.visibleIndexOfRaw(0)).toBe(0)
    })

    it('keeps items where they were inserted', () => {
      const store = make()
      store.insertAt(0, item('ann', 0, 'c'))
      store.insertAt(0, item('bob', 0, 'a'))
      store.insertAt(1, item('cat', 0, 'b'))
      store.insertAt(3, item('ann', 1, 'd'))
      expect(snapshot(store).map((it) => it.content).join('')).toBe('abcd')
      expect(store.get(1)).toEqual(item('cat', 0, 'b'))
      expect(store.byId(id('ann', 1))).toEqual(item('ann', 1, 'd'))
      expect(store.indexOfId(id('ann', 0))).toBe(2)
      expect(store.size).toBe(4)
      expect(store.visibleLength).toBe(4)
    })

    it('keeps deleted items as tombstones', () => {
      const store = sample(make)
      expect(store.size).toBe(5)
      expect(store.visibleLength).toBe(3)
      expect(snapshot(store).map((it) => it.deleted)).toEqual([false, true, false, true, false])
      expect(store.get(1)).toEqual(item('ann', 2, 'b', { deleted: true }))
      expect(store.byId(id('ann', 6))?.deleted).toBe(true)
      expect(store.indexOfId(id('ann', 6))).toBe(3)
    })

    it('reports whether a delete changed anything', () => {
      const store = sample(make)
      expect(store.markDeleted(id('ann', 0))).toBe(true)
      expect(store.markDeleted(id('ann', 0))).toBe(false)
      expect(store.visibleLength).toBe(2)
    })

    it('maps between raw and visible positions', () => {
      const store = sample(make)
      expect([0, 1, 2].map((pos) => store.rawIndexOfVisible(pos))).toEqual([0, 2, 4])
      expect([0, 1, 2, 3, 4, 5].map((raw) => store.visibleIndexOfRaw(raw))).toEqual([0, 1, 1, 2, 2, 3])
    })

    it('accepts an item that is already deleted', () => {
      const store = make()
      store.insertAt(0, item('ann', 0, 'a', { deleted: true }))
      expect(store.size).toBe(1)
      expect(store.visibleLength).toBe(0)
      expect(store.markDeleted(id('ann', 0))).toBe(false)
    })

    it('rejects positions outside the sequence', () => {
      const store = sample(make)
      expect(() => store.get(-1)).toThrow(RangeError)
      expect(() => store.get(5)).toThrow(RangeError)
      expect(() => store.insertAt(-1, item('bob', 0, 'x'))).toThrow(RangeError)
      expect(() => store.insertAt(6, item('bob', 0, 'x'))).toThrow(RangeError)
      expect(() => store.rawIndexOfVisible(-1)).toThrow(RangeError)
      expect(() => store.rawIndexOfVisible(3)).toThrow(RangeError)
      expect(() => store.visibleIndexOfRaw(-1)).toThrow(RangeError)
      expect(() => store.visibleIndexOfRaw(6)).toThrow(RangeError)
      expect(() => make().get(0)).toThrow(RangeError)
      expect(() => make().rawIndexOfVisible(0)).toThrow(RangeError)
      expect(store.size).toBe(5)
    })

    it('rejects an unknown or repeated ID', () => {
      const store = sample(make)
      expect(() => store.markDeleted(id('bob', 0))).toThrow('unknown item bob:0')
      expect(() => store.markDeleted(id('ann', 1))).toThrow('unknown item ann:1')
      expect(() => store.insertAt(0, item('ann', 4, 'x'))).toThrow('duplicate item ann:4')
      expect(store.byId(id('ann', 1))).toBeUndefined()
      expect(store.indexOfId(id('ann', 9))).toBe(-1)
      expect(store.size).toBe(5)
    })
  })
}
