import { describe, expect, it } from 'vitest'
import { mulberry32, randInt } from '../src/index.ts'
import type { Item } from '../src/index.ts'
import { LinearStore } from '../src/store/linear.ts'
import { TreeStore } from '../src/store/tree.ts'
import type { ItemStore } from '../src/store/types.ts'

const CONTENT = ['a', 'b', ' ', '\n', '\u00e9', '\u{1F600}', '\u{1F469}']

/** Typing in bursts at random places and deleting at random places, so that runs form, split and get tombstones. */
const fill = (store: ItemStore, seed: number, steps: number): void => {
  const rand = mulberry32(seed)
  let seq = 0
  for (let step = 0; step < steps; step++) {
    if (store.size > 0 && rand() < 0.3) {
      const item = store.get(randInt(rand, store.size))
      store.markDeleted(item.id)
      continue
    }
    let at = randInt(rand, store.size + 1)
    const length = 1 + randInt(rand, 6)
    for (let k = 0; k < length; k++) {
      const left = at > 0 ? store.get(at - 1).id : null
      const item: Item = { id: { agent: 'ann', seq }, content: CONTENT[randInt(rand, CONTENT.length)]!, originLeft: left, originRight: null, lamport: seq + 1, deleted: false }
      store.insertAt(at++, item)
      seq++
    }
  }
}

describe('the visible text of a store', () => {
  for (const [name, make] of [
    ['tree', () => new TreeStore()],
    ['linear', () => new LinearStore()],
  ] as const) {
    it(`${name}: is the content of every item that is not deleted, in order`, () => {
      for (let seed = 1; seed <= 20; seed++) {
        const store = make()
        expect(store.text()).toBe('')
        fill(store, seed, 300)
        let expected = ''
        let visible = 0
        for (const item of store.items()) {
          if (item.deleted) continue
          expected += item.content
          visible++
        }
        expect(store.text(), `seed ${seed}`).toBe(expected)
        expect(visible).toBe(store.visibleLength)
      }
    })
  }
})
