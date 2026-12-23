import type { Id, Item } from '../types.ts'

/**
 * Items that one agent typed in one go and that stand next to each other in
 * the document, all deleted or all not. Item k has ID (agent, seq + k),
 * Lamport `lamport + k` and the item before it as its left origin
 * (`originLeft` for k = 0). All share `originRight`. `content` holds one code
 * point per item, in order, and no lone surrogate.
 */
export interface ItemStretch {
  readonly agent: string
  readonly seq: number
  readonly lamport: number
  readonly originLeft: Id | null
  readonly originRight: Id | null
  readonly content: string
  /** Number of items, 1 or more. */
  readonly len: number
  readonly deleted: boolean
}

/** How many code points `content` holds, or -1 when it holds half a surrogate pair by itself. */
export const codePointsIn = (content: string): number => {
  let n = 0
  for (let at = 0; at < content.length; at++) {
    const unit = content.charCodeAt(at)
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = content.charCodeAt(at + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return -1
      at++
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return -1
    }
    n++
  }
  return n
}

/** Throws unless `stretch` holds exactly `len` whole code points, 1 or more. A `len` that is no whole number equals no count, so it is refused too. */
export const assertStretch = (stretch: ItemStretch): void => {
  if (stretch.len < 1 || codePointsIn(stretch.content) !== stretch.len) {
    throw new RangeError(`a stretch of ${stretch.len} items does not hold ${stretch.len} code points`)
  }
}

/** The items of a stretch, one by one, in order. */
export function* itemsOf(stretch: ItemStretch): Generator<Item> {
  let k = 0
  for (const content of stretch.content) {
    yield {
      id: { agent: stretch.agent, seq: stretch.seq + k },
      content,
      originLeft: k === 0 ? stretch.originLeft : { agent: stretch.agent, seq: stretch.seq + k - 1 },
      originRight: stretch.originRight,
      lamport: stretch.lamport + k,
      deleted: stretch.deleted,
    }
    k++
  }
}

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
  /**
   * Put the items of a stretch at the end, in order. The same as `insertAt(size, item)` for each of
   * its items, and what a load uses: a store that keeps runs takes the stretch whole. Throws, and
   * changes nothing, when one of its IDs is already there or `content` does not hold `len` code points.
   */
  append(stretch: ItemStretch): void
  /** Mark an item deleted. Returns false when it already was. */
  markDeleted(id: Id): boolean
  /** All items in order, tombstones included. */
  items(): Iterable<Item>
  /** The visible text: the content of every item that is not deleted, in order. */
  text(): string
}
