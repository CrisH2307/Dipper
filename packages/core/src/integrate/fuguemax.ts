import { idKey } from '../id.ts'
import type { ItemStore } from '../store/types.ts'
import type { Id, Item } from '../types.ts'
import type { Integrate } from './types.ts'

/**
 * FugueMax in list form. Each item remembers the items to its left and right
 * at insert time (its origins). A new item belongs between its two origins;
 * the scan below decides where it goes among concurrent items that were also
 * inserted into that gap.
 *
 * This is the "YjsMod" scan (`integrateYjsMod` in josephg/reference-crdts,
 * also the loop in josephg/crdt-from-scratch). The Fugue paper (arXiv
 * 2305.00583, sec. 3.1) only conjectures that this list form equals the tree
 * form it proves correct, so the fuzzer checks this function against a tree
 * built from the paper's Algorithm 1 on every seed.
 *
 * Items with the same two origins are ordered by agent, lower first, as in
 * the paper (same-side siblings in ID order) and the reference code.
 */
const integrate = (store: ItemStore, item: Item): number => {
  const indexOf = (id: Id, what: string): number => {
    const i = store.indexOfId(id)
    if (i === -1) throw new Error(`missing ${what} ${idKey(id)}`)
    return i
  }
  const leftOf = (it: Item): number => (it.originLeft === null ? -1 : indexOf(it.originLeft, 'originLeft'))
  const rightOf = (it: Item): number => (it.originRight === null ? store.size : indexOf(it.originRight, 'originRight'))

  const left = leftOf(item)
  const right = rightOf(item)
  let dest = left + 1
  // While scanning, we have passed an item we may or may not end up after.
  // `dest` stays at the last position known to be valid until that is settled.
  let scanning = false
  for (let i = dest; ; i++) {
    if (!scanning) dest = i
    if (i === store.size || i === right) break
    const other = store.get(i)
    const oleft = leftOf(other)
    const oright = rightOf(other)
    if (oleft < left) break
    if (oleft === left) {
      if (oright === right && item.id.agent < other.id.agent) break
      // Same left origin. The item whose right origin is further right goes
      // first, so if `other` ends earlier than we do we might still belong
      // before it: keep scanning without moving `dest`.
      scanning = oright < right
    }
    // oleft > left: `other` sits inside the subtree of an item we skip.
  }
  return dest
}

export const fugueMaxIntegrate: Integrate = Object.assign(integrate, { algorithm: 'fuguemax' })
