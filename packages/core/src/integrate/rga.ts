import { idKey } from '../id.ts'
import type { ItemStore } from '../store/types.ts'
import type { Item } from '../types.ts'
import type { Integrate } from './types.ts'

/**
 * RGA as a tree: each item is a child of its `originLeft` (null is the root),
 * and the text is a depth-first walk. Siblings are ordered by descending
 * Lamport timestamp, so the newest insert at a spot comes first. Equal
 * timestamps go higher agent first (open decision 1 in docs/PLAN.md).
 *
 * In the flat list a subtree is contiguous, so we scan right from the parent
 * and skip every item whose parent lies inside the region we already passed.
 */
export const rgaBefore = (a: Item, b: Item): boolean =>
  a.lamport > b.lamport || (a.lamport === b.lamport && a.id.agent > b.id.agent)

const parentIndex = (store: ItemStore, item: Item): number => {
  if (item.originLeft === null) return -1
  const i = store.indexOfId(item.originLeft)
  if (i === -1) throw new Error(`missing originLeft ${idKey(item.originLeft)} for ${idKey(item.id)}`)
  return i
}

const integrate = (store: ItemStore, item: Item): number => {
  const parent = parentIndex(store, item)
  let i = parent + 1
  for (; i < store.size; i++) {
    const other = store.get(i)
    const otherParent = parentIndex(store, other)
    if (otherParent < parent) break // left the parent's subtree
    if (otherParent === parent && rgaBefore(item, other)) break // sibling that goes after us
    // otherwise: a sibling that goes before us, or something inside its subtree: skip it
  }
  return i
}

export const rgaIntegrate: Integrate = Object.assign(integrate, { algorithm: 'rga' })
