import { LinearStore } from '../src/index.ts'
import type { Id, Item, ItemStore } from '../src/index.ts'

export const id = (agent: string, seq: number): Id => ({ agent, seq })

/** An item with no origins. Tests that care about origins pass them in `extra`. */
export const item = (agent: string, seq: number, content: string, extra: Partial<Item> = {}): Item => ({
  id: id(agent, seq),
  content,
  originLeft: null,
  originRight: null,
  lamport: seq + 1,
  deleted: false,
  ...extra,
})

/** Every store that must honour the `ItemStore` contract. */
export const stores: Record<string, () => ItemStore> = {
  linear: () => new LinearStore(),
}

/** Plain copies of the items, so two stores can be compared with `toEqual`. */
export const snapshot = (store: ItemStore): Item[] => Array.from(store.items(), (it) => ({ ...it }))
