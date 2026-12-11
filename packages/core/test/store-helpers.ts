import { CheckedStore } from '../fuzz/checked-store.ts'
import { LinearStore } from '../src/index.ts'
import type { Id, Item, ItemStore } from '../src/index.ts'
import { TreeStore } from '../src/store/tree.ts'
import type { TreeStoreOptions } from '../src/store/tree.ts'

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

/**
 * Small enough that a few dozen items split nodes at every level and runs
 * hit their length limit. The default width would leave short tests with a
 * tree of one leaf.
 */
export const TINY: TreeStoreOptions = { width: 4, maxRunLength: 4 }

/** Every store that must honour the `ItemStore` contract. */
export const stores: Record<string, () => ItemStore> = {
  linear: () => new LinearStore(),
  tree: () => new TreeStore(),
  'tiny tree': () => new TreeStore(TINY),
}

/** A tree and a checked store around it: every call is compared with the linear store. */
export const checkedTree = (options?: TreeStoreOptions): { tree: TreeStore; store: CheckedStore } => {
  const tree = new TreeStore(options)
  return { tree, store: new CheckedStore(tree) }
}

/**
 * Insert `text` at a raw index the way a local edit does: one item per code
 * point, each with the previous one as its left origin, all with the item
 * that was at the raw index as their right origin.
 */
export const type = (store: ItemStore, agent: string, seq: number, lamport: number, raw: number, text: string): void => {
  const originRight = raw < store.size ? store.get(raw).id : null
  let originLeft = raw === 0 ? null : store.get(raw - 1).id
  for (const content of text) {
    const typed: Item = { id: id(agent, seq++), content, originLeft, originRight, lamport: lamport++, deleted: false }
    store.insertAt(raw++, typed)
    originLeft = typed.id
  }
}

/** Plain copies of the items, so two stores can be compared with `toEqual`. */
export const snapshot = (store: ItemStore): Item[] => Array.from(store.items(), (it) => ({ ...it }))
