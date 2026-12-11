import { describe, expect, it } from 'vitest'
import { loadSequentialTrace, replayLocal } from '../bench/trace.ts'
import { Doc, LinearStore, sameIds } from '../src/index.ts'
import type { ItemStore } from '../src/index.ts'
import { TreeStore } from '../src/store/tree.ts'

// CI smoke test on a real editing session: 18,335 transactions, 169,517 ops
// (93,984 inserts, 75,533 deletes), including one paste of 14,888 characters.
const trace = loadSequentialTrace('sveltecomponent')

const replay = (store: () => ItemStore): Doc => {
  const doc = new Doc('ann', { store })
  replayLocal(doc, trace)
  return doc
}

const STORES: Array<[name: string, store: () => ItemStore, timeout: number]> = [
  ['tree', () => new TreeStore(), 5_000],
  // The linear store is O(n) per op: this test measured 12 to 15 s on a
  // 2.30 GHz Xeon, against 0.5 to 0.7 s on the tree, so it needs more than
  // the default 5 s. It stays in, because the linear store is the oracle.
  ['linear', () => new LinearStore(), 120_000],
]

describe('sveltecomponent trace', () => {
  it('holds the counts the test relies on', () => {
    expect(trace.txns).toHaveLength(18335)
    expect([...trace.endContent]).toHaveLength(18451)
  })

  for (const [name, store, timeout] of STORES) {
    it(
      `replays as local edits and again as remote ops on the ${name} store`,
      () => {
        const doc = replay(store)
        expect(doc.allOps()).toHaveLength(169517)
        expect(doc.text()).toBe(trace.endContent)
        expect(doc.length).toBe(18451)
        const copy = new Doc('bob', { store })
        expect(copy.applyAll(doc.allOps())).toBe(169517)
        expect(copy.text()).toBe(trace.endContent)
        expect(sameIds(copy.itemIds(), doc.itemIds())).toBe(true)
        // Both stores must also agree with each other on where every item is.
        if (name !== 'tree') expect(sameIds(doc.itemIds(), replay(STORES[0]![1]).itemIds())).toBe(true)
      },
      timeout,
    )
  }
})
