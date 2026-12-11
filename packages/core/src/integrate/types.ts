import type { ItemStore } from '../store/types.ts'
import type { Item } from '../types.ts'

/**
 * An ordering rule: returns the raw index where a new item must go. The
 * caller inserts it. Every replica must use the same rule, so the rule's name
 * travels with the document (see `Doc.algorithm`).
 */
export interface Integrate {
  readonly algorithm: string
  (store: ItemStore, item: Item): number
}
