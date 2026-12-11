import { describe, expect, it } from 'vitest'
import { CheckedStore, StoreMismatch } from '../fuzz/checked-store.ts'
import { LinearStore } from '../src/index.ts'
import type { Id, Item } from '../src/index.ts'
import { id, item } from './store-helpers.ts'

// Stores with one planted fault each. The checked store must notice every one.
class WrongIndex extends LinearStore {
  override indexOfId(target: Id): number {
    return super.indexOfId(target) + 1
  }
}

class KeepsNoTombstone extends LinearStore {
  override markDeleted(): boolean {
    return true
  }
}

class DropsOrigin extends LinearStore {
  override insertAt(rawIndex: number, it: Item): void {
    super.insertAt(rawIndex, { ...it, originRight: null })
  }
}

class Appends extends LinearStore {
  override insertAt(_rawIndex: number, it: Item): void {
    super.insertAt(this.size, it)
  }
}

class NoBounds extends LinearStore {
  override get(rawIndex: number): Item {
    return super.get(Math.min(rawIndex, this.size - 1))
  }
}

const fill = (store: CheckedStore): void => {
  store.insertAt(0, item('ann', 0, 'a'))
  store.insertAt(1, item('ann', 1, 'c', { originLeft: id('ann', 0) }))
  store.insertAt(1, item('bob', 0, 'b', { originLeft: id('ann', 0), originRight: id('ann', 1) }))
}

describe('checked store', () => {
  it('passes every call through when both stores agree', () => {
    const store = new CheckedStore(new LinearStore())
    fill(store)
    expect(store.markDeleted(id('ann', 1))).toBe(true)
    expect(store.markDeleted(id('ann', 1))).toBe(false)
    expect(store.size).toBe(3)
    expect(store.visibleLength).toBe(2)
    expect(store.get(1).content).toBe('b')
    expect(store.byId(id('bob', 0))?.content).toBe('b')
    expect(store.byId(id('cat', 0))).toBeUndefined()
    expect(store.indexOfId(id('ann', 1))).toBe(2)
    expect(store.rawIndexOfVisible(1)).toBe(1)
    expect(store.visibleIndexOfRaw(3)).toBe(2)
    expect(store.items().map((it) => it.content)).toEqual(['a', 'b', 'c'])
    expect(() => store.verify()).not.toThrow()
  })

  it('rethrows an error both stores agree on', () => {
    const store = new CheckedStore(new LinearStore())
    expect(() => store.get(0)).toThrow(RangeError)
    expect(() => store.markDeleted(id('ann', 0))).toThrow('unknown item ann:0')
  })

  it('catches a wrong return value', () => {
    const store = new CheckedStore(new WrongIndex())
    fill(store)
    expect(() => store.indexOfId(id('ann', 0))).toThrow(StoreMismatch)
    expect(() => store.verify()).toThrow(/indexOfId\(.*\) returned 1, the oracle returned 0/)
  })

  it('catches a wrong count right after the call that caused it', () => {
    const store = new CheckedStore(new KeepsNoTombstone())
    fill(store)
    expect(() => store.markDeleted(id('ann', 0))).toThrow(/visibleLength returned 3, the oracle returned 2/)
  })

  it('catches a field that differs in the item sequence', () => {
    const store = new CheckedStore(new DropsOrigin())
    fill(store)
    expect(() => store.items()).toThrow(/item 1 of 3/)
    expect(() => store.get(1)).toThrow(StoreMismatch)
  })

  it('catches items in a different order', () => {
    const store = new CheckedStore(new Appends())
    fill(store)
    expect(() => store.items()).toThrow(/item 1 of 3/)
  })

  it('catches one store throwing where the other answers', () => {
    const store = new CheckedStore(new NoBounds())
    fill(store)
    expect(() => store.get(3)).toThrow(/get\(3\) returned .*, the oracle threw RangeError/)
  })
})
