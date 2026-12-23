import { idKey } from '../id.ts'
import type { Id, Item } from '../types.ts'
import { assertStretch, itemsOf } from './types.ts'
import type { ItemStore, ItemStretch } from './types.ts'

/**
 * Plain array storage. Every lookup is O(n). Simple enough to trust, so it
 * stays as the reference the balanced tree is tested against.
 */
export class LinearStore implements ItemStore {
  private readonly list: Item[] = []
  private readonly index = new Map<string, Item>()
  private visible = 0

  get size(): number {
    return this.list.length
  }

  get visibleLength(): number {
    return this.visible
  }

  get(rawIndex: number): Item {
    const item = this.list[rawIndex]
    if (item === undefined) throw new RangeError(`raw index ${rawIndex} out of range`)
    return item
  }

  byId(id: Id): Item | undefined {
    return this.index.get(idKey(id))
  }

  indexOfId(id: Id): number {
    const item = this.byId(id)
    return item === undefined ? -1 : this.list.indexOf(item)
  }

  rawIndexOfVisible(pos: number): number {
    let seen = 0
    for (let i = 0; i < this.list.length; i++) {
      if (this.list[i]!.deleted) continue
      if (seen === pos) return i
      seen++
    }
    throw new RangeError(`visible position ${pos} out of range`)
  }

  visibleIndexOfRaw(rawIndex: number): number {
    if (rawIndex < 0 || rawIndex > this.list.length) throw new RangeError(`raw index ${rawIndex} out of range`)
    let seen = 0
    for (let i = 0; i < rawIndex; i++) if (!this.list[i]!.deleted) seen++
    return seen
  }

  insertAt(rawIndex: number, item: Item): void {
    if (rawIndex < 0 || rawIndex > this.list.length) throw new RangeError(`raw index ${rawIndex} out of range`)
    const key = idKey(item.id)
    if (this.index.has(key)) throw new Error(`duplicate item ${key}`)
    this.list.splice(rawIndex, 0, item)
    this.index.set(key, item)
    if (!item.deleted) this.visible++
  }

  append(stretch: ItemStretch): void {
    assertStretch(stretch)
    const items = [...itemsOf(stretch)]
    for (const item of items) if (this.index.has(idKey(item.id))) throw new Error(`duplicate item ${idKey(item.id)}`)
    for (const item of items) {
      this.list.push(item)
      this.index.set(idKey(item.id), item)
      if (!item.deleted) this.visible++
    }
  }

  markDeleted(id: Id): boolean {
    const item = this.byId(id)
    if (item === undefined) throw new Error(`unknown item ${idKey(id)}`)
    if (item.deleted) return false
    item.deleted = true
    this.visible--
    return true
  }

  items(): Iterable<Item> {
    return this.list
  }

  text(): string {
    let out = ''
    for (const item of this.list) if (!item.deleted) out += item.content
    return out
  }
}
