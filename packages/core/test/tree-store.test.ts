import { describe, expect, it } from 'vitest'
import { mulberry32, randInt } from '../src/index.ts'
import type { Item } from '../src/index.ts'
import { TreeStore } from '../src/store/tree.ts'
import { TINY, checkedTree, id, item, type } from './store-helpers.ts'

// Every store call below goes through a checked store, so each result is
// also compared with what the linear store returns for the same call.

describe('tree store runs', () => {
  it('keeps characters typed in a row as one run', () => {
    const { tree, store } = checkedTree()
    type(store, 'ann', 0, 1, 0, 'hello')
    expect(tree.stats()).toEqual({ runs: 1, leaves: 1, height: 1 })
    store.verify()
    tree.checkInvariants()
  })

  it('gives back each item of a run as it was inserted', () => {
    const { tree, store } = checkedTree()
    store.insertAt(0, item('bob', 0, 'z'))
    type(store, 'ann', 5, 9, 0, 'héllo')
    expect(tree.stats().runs).toBe(2)
    expect(store.get(0)).toEqual<Item>({ id: id('ann', 5), content: 'h', originLeft: null, originRight: id('bob', 0), lamport: 9, deleted: false })
    expect(store.get(1)).toEqual<Item>({ id: id('ann', 6), content: 'é', originLeft: id('ann', 5), originRight: id('bob', 0), lamport: 10, deleted: false })
    expect(store.byId(id('ann', 9))).toEqual<Item>({ id: id('ann', 9), content: 'o', originLeft: id('ann', 8), originRight: id('bob', 0), lamport: 13, deleted: false })
    expect(store.indexOfId(id('ann', 8))).toBe(3)
    expect(store.indexOfId(id('bob', 0))).toBe(5)
    expect(store.byId(id('ann', 4))).toBeUndefined()
    expect(store.byId(id('ann', 10))).toBeUndefined()
    expect(store.byId(id('ann', 5.5))).toBeUndefined()
  })

  // "z" from bob, then ann types "ab" in front of it: a run of two with z as
  // its right origin. Each case inserts one more item and says whether it may
  // join that run.
  const next: Item = { id: id('ann', 2), content: 'c', originLeft: id('ann', 1), originRight: id('bob', 0), lamport: 3, deleted: false }
  const cases: Array<[why: string, at: number, added: Item, runs: number]> = [
    ['the next character typed', 2, next, 2],
    ['an item from another agent', 2, { ...next, id: id('cat', 2) }, 3],
    ['a seq that skips one', 2, { ...next, id: id('ann', 3) }, 3],
    ['a Lamport clock that skips one', 2, { ...next, lamport: 4 }, 3],
    ['a left origin that is not the item before it', 2, { ...next, originLeft: id('ann', 0) }, 3],
    ['no left origin', 2, { ...next, originLeft: null }, 3],
    ['another right origin', 2, { ...next, originRight: null }, 3],
    ['an item that is already deleted', 2, { ...next, deleted: true }, 3],
    ['content of two code points', 2, { ...next, content: 'cd' }, 3],
    ['half a surrogate pair', 2, { ...next, content: '\ud83d' }, 3],
    ['a place that is not right after the run', 3, next, 3],
    ['a place inside the run', 1, next, 4],
  ]
  for (const [why, at, added, runs] of cases) {
    it(`${runs === 2 ? 'extends the run with' : 'starts a new run for'} ${why}`, () => {
      const { tree, store } = checkedTree()
      store.insertAt(0, item('bob', 0, 'z'))
      type(store, 'ann', 0, 1, 0, 'ab')
      store.insertAt(at, added)
      expect(tree.stats().runs).toBe(runs)
      expect(store.byId(added.id)).toEqual(added)
      store.verify()
      tree.checkInvariants()
    })
  }

  it('stops growing a run at the length limit', () => {
    const { tree, store } = checkedTree({ maxRunLength: 4 })
    type(store, 'ann', 0, 1, 0, 'abcdefghij')
    expect(tree.stats().runs).toBe(3)
    store.verify()
    tree.checkInvariants()
  })

  it('splits a run when an item lands inside it', () => {
    const { tree, store } = checkedTree()
    type(store, 'ann', 0, 1, 0, 'abcd')
    type(store, 'bob', 0, 5, 2, 'x')
    expect(tree.stats().runs).toBe(3)
    expect(store.items().map((x) => x.content).join('')).toBe('abxcd')
    // The cut-off tail is a run of its own and can still grow.
    type(store, 'ann', 4, 5, 5, 'e')
    expect(tree.stats().runs).toBe(3)
    expect(store.get(3)).toEqual<Item>({ id: id('ann', 2), content: 'c', originLeft: id('ann', 1), originRight: null, lamport: 3, deleted: false })
    store.verify()
    tree.checkInvariants()
  })

  it('splits a run around a deleted item and joins tombstones typed as one run', () => {
    const { tree, store } = checkedTree()
    type(store, 'ann', 0, 1, 0, 'abcde')
    const del = (seq: number): number => {
      expect(store.markDeleted(id('ann', seq))).toBe(true)
      store.verify()
      tree.checkInvariants()
      return tree.stats().runs
    }
    expect(del(2)).toBe(3) // ab [c] de
    expect(del(0)).toBe(4) // [a] b [c] de
    expect(del(4)).toBe(5) // [a] b [c] d [e]
    expect(del(1)).toBe(3) // [abc] d [e]
    expect(del(3)).toBe(1) // [abcde]
    expect(store.markDeleted(id('ann', 3))).toBe(false)
    expect(store.visibleLength).toBe(0)
    expect(store.size).toBe(5)
  })

  it('joins tombstones when a word is deleted backward or forward', () => {
    for (const order of [[4, 3, 2], [2, 3, 4]]) {
      const { tree, store } = checkedTree()
      type(store, 'ann', 0, 1, 0, 'hello')
      for (const seq of order) store.markDeleted(id('ann', seq))
      expect(tree.stats().runs).toBe(2)
      store.verify()
    }
  })

  it('keeps tombstones apart when one run could not hold them', () => {
    const { tree, store } = checkedTree()
    type(store, 'ann', 0, 1, 0, 'a')
    type(store, 'bob', 0, 2, 1, 'b')
    type(store, 'ann', 1, 3, 2, 'c')
    for (const target of [id('ann', 0), id('bob', 0), id('ann', 1)]) store.markDeleted(target)
    expect(tree.stats().runs).toBe(3)
    store.verify()
  })

  it('counts a surrogate pair as one item', () => {
    const { tree, store } = checkedTree()
    type(store, 'ann', 0, 1, 0, 'a😀😀b')
    expect(tree.stats().runs).toBe(1)
    expect(store.size).toBe(4)
    expect(store.get(2).content).toBe('😀')
    expect(store.get(3).content).toBe('b')
    type(store, 'bob', 0, 5, 2, 'x')
    expect(store.items().map((x) => x.content)).toEqual(['a', '😀', 'x', '😀', 'b'])
    store.markDeleted(id('ann', 2))
    expect(store.items().map((x) => x.content)).toEqual(['a', '😀', 'x', '😀', 'b'])
    expect(store.items().map((x) => x.deleted)).toEqual([false, false, false, true, false])
    expect(store.rawIndexOfVisible(3)).toBe(4)
    store.verify()
    tree.checkInvariants()
  })

  it('never joins two halves of a surrogate pair into one run', () => {
    const { tree, store } = checkedTree()
    type(store, 'ann', 0, 1, 0, 'a')
    store.insertAt(1, { id: id('ann', 1), content: '\ud83d', originLeft: id('ann', 0), originRight: null, lamport: 2, deleted: false })
    store.insertAt(2, { id: id('ann', 2), content: '\ude00', originLeft: id('ann', 1), originRight: null, lamport: 3, deleted: false })
    expect(tree.stats().runs).toBe(3)
    expect(store.items().map((x) => x.content)).toEqual(['a', '\ud83d', '\ude00'])
    store.verify()
  })

  it('hands out copies, not its own state', () => {
    const { store } = checkedTree()
    type(store, 'ann', 0, 1, 0, 'ab')
    store.get(0).deleted = true
    store.byId(id('ann', 1))!.deleted = true
    for (const copy of store.items()) copy.deleted = true
    expect(store.visibleLength).toBe(2)
    expect(store.get(0).deleted).toBe(false)
  })
})

describe('tree store shape', () => {
  it('is one leaf while the runs fit in the width', () => {
    const tree = new TreeStore({ width: 8 })
    for (let i = 0; i < 8; i++) tree.insertAt(i, item('ann', i * 2, 'x'))
    expect(tree.stats()).toEqual({ runs: 8, leaves: 1, height: 1 })
    tree.insertAt(8, item('ann', 16, 'x'))
    expect(tree.stats()).toEqual({ runs: 9, leaves: 2, height: 2 })
    tree.checkInvariants()
  })

  it('extends a run that ends its leaf', () => {
    const { tree, store } = checkedTree({ width: 4 })
    for (let i = 0; i < 3; i++) store.insertAt(i, item('bob', i * 2, 'z'))
    type(store, 'ann', 0, 1, 1, 'ab')
    store.insertAt(5, item('bob', 6, 'z'))
    // Five runs do not fit: the leaf splits into [z, ab] and [z, z, z].
    expect(tree.stats()).toEqual({ runs: 5, leaves: 2, height: 2 })
    // The next character goes into the gap between the two leaves. It must
    // reach the run before the gap, not start a run in the leaf after it.
    store.insertAt(3, { id: id('ann', 2), content: 'c', originLeft: id('ann', 1), originRight: id('bob', 2), lamport: 3, deleted: false })
    expect(tree.stats().runs).toBe(5)
    expect(store.items().map((x) => x.content).join('')).toBe('zabczzz')
    store.verify()
    tree.checkInvariants()
  })

  it('splits nodes at every level when the width is small', () => {
    const { tree, store } = checkedTree(TINY)
    const rand = mulberry32(1)
    for (let i = 0; i < 400; i++) {
      store.insertAt(randInt(rand, store.size + 1), item('ann', i * 2, 'x'))
      if (i % 3 === 0) store.markDeleted(id('ann', randInt(rand, i + 1) * 2))
      tree.checkInvariants()
    }
    const { runs, leaves, height } = tree.stats()
    expect(runs).toBe(400)
    expect(leaves).toBeGreaterThan(100)
    expect(height).toBeGreaterThanOrEqual(5)
    store.verify()
  })

  it('finds IDs whose runs were cut, joined and moved to other leaves', () => {
    const { tree, store } = checkedTree(TINY)
    type(store, 'ann', 0, 1, 0, 'abcdefghijklmnopqrstuvwxyz')
    type(store, 'bob', 0, 27, 13, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ')
    for (const seq of [5, 6, 4, 25, 0, 12, 13]) store.markDeleted(id('ann', seq))
    for (const seq of [3, 2, 1, 0]) store.markDeleted(id('bob', seq))
    expect(tree.stats().height).toBeGreaterThanOrEqual(3)
    for (let seq = -1; seq <= 26; seq++) {
      for (const agent of ['ann', 'bob', 'cat']) {
        store.byId(id(agent, seq))
        store.indexOfId(id(agent, seq))
      }
    }
    store.verify()
    tree.checkInvariants()
  })

  it('rejects a width or run limit it cannot work with', () => {
    expect(() => new TreeStore({ width: 3 })).toThrow(RangeError)
    expect(() => new TreeStore({ width: 4.5 })).toThrow(RangeError)
    expect(() => new TreeStore({ maxRunLength: 0 })).toThrow(RangeError)
    expect(() => new TreeStore({ width: 4, maxRunLength: 1 })).not.toThrow()
  })
})
