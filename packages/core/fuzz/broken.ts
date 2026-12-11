import { rgaBefore } from '../src/integrate/rga.ts'
import type { Integrate } from '../src/integrate/types.ts'
import type { ItemStore } from '../src/store/types.ts'
import type { Item } from '../src/types.ts'

// Orderings with a planted bug. They exist to prove the fuzzer can catch a
// bug: each one must fail within a few seeds. Never use them in a document.

const parentIndex = (store: ItemStore, item: Item): number =>
  item.originLeft === null ? -1 : store.indexOfId(item.originLeft)

/** Bug: ignores concurrent siblings, so the order depends on arrival order. */
const afterParent = (store: ItemStore, item: Item): number => parentIndex(store, item) + 1

/** Bug: equal Lamport timestamps are not broken by agent, so ties depend on arrival order. */
const noTieBreak = (store: ItemStore, item: Item): number => {
  const parent = parentIndex(store, item)
  let i = parent + 1
  for (; i < store.size; i++) {
    const other = store.get(i)
    const otherParent = parentIndex(store, other)
    if (otherParent < parent) break
    if (otherParent === parent && item.lamport > other.lamport) break
  }
  return i
}

/**
 * Bug: stops at the first sibling it should skip instead of skipping that
 * sibling's whole subtree, so a new item can land inside another subtree.
 */
const noSubtreeSkip = (store: ItemStore, item: Item): number => {
  const parent = parentIndex(store, item)
  let i = parent + 1
  for (; i < store.size; i++) {
    const other = store.get(i)
    const otherParent = parentIndex(store, other)
    if (otherParent !== parent) break
    if (rgaBefore(item, other)) break
  }
  return i
}

/**
 * Bug: a deleted sibling is skipped without comparing, so the result depends
 * on whether the delete arrived before or after the insert.
 */
const tombstoneBlind = (store: ItemStore, item: Item): number => {
  const parent = parentIndex(store, item)
  let i = parent + 1
  for (; i < store.size; i++) {
    const other = store.get(i)
    const otherParent = parentIndex(store, other)
    if (otherParent < parent) break
    if (otherParent === parent && !other.deleted && rgaBefore(item, other)) break
  }
  return i
}

export const brokenIntegrates: Record<string, Integrate> = {
  'broken-after-parent': Object.assign(afterParent, { algorithm: 'broken-after-parent' }),
  'broken-no-tie-break': Object.assign(noTieBreak, { algorithm: 'broken-no-tie-break' }),
  'broken-no-subtree-skip': Object.assign(noSubtreeSkip, { algorithm: 'broken-no-subtree-skip' }),
  'broken-tombstone-blind': Object.assign(tombstoneBlind, { algorithm: 'broken-tombstone-blind' }),
}
