import type { Id, Item } from '../types.ts'

/**
 * Storage for the item sequence, including tombstones. Ordering logic only
 * talks to this interface, so the linear array (M1) can be swapped for a
 * balanced tree (M4) without touching the ordering code, and the array stays
 * available as a test oracle.
 *
 * Items handed out are for reading. A store may return copies, so the only
 * way to change one is `markDeleted`. IDs are unique: inserting an ID twice
 * throws.
 */
export interface ItemStore {
  /** Number of items, tombstones included. */
  readonly size: number
  /** Number of visible (not deleted) items. */
  readonly visibleLength: number
  /** Item at a raw index (tombstones included). Throws when out of range. */
  get(rawIndex: number): Item
  /** Item with this ID, or undefined. */
  byId(id: Id): Item | undefined
  /** Raw index of the item with this ID, or -1. */
  indexOfId(id: Id): number
  /** Raw index of the visible item at visible position `pos`. */
  rawIndexOfVisible(pos: number): number
  /** Number of visible items before a raw index. */
  visibleIndexOfRaw(rawIndex: number): number
  insertAt(rawIndex: number, item: Item): void
  /** Mark an item deleted. Returns false when it already was. */
  markDeleted(id: Id): boolean
  /** All items in order, tombstones included. */
  items(): Iterable<Item>
  /** The visible text: the content of every item that is not deleted, in order. */
  text(): string
}
