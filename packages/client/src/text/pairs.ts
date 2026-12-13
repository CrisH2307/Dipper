import { unitsAt } from './codepoints.ts'

/**
 * Where the characters that take two UTF-16 units sit in a text: the code
 * point index of each surrogate pair, in ascending order.
 *
 * A pair is one code point and two units, so the offset of a code point is
 * its index plus the number of pairs before it. With this list that number is
 * a binary search, where reading it from the text is a scan from the start.
 *
 * The list is state beside the text. Whoever holds it must pass every change
 * of the text through `splice` or `load`, in order.
 */
export class PairIndex {
  private at: number[] = []

  static of(text: string): PairIndex {
    const pairs = new PairIndex()
    pairs.load(text)
    return pairs
  }

  /** How many pairs the text holds: its length in units minus its length in code points. */
  get size(): number {
    return this.at.length
  }

  /** Start again from a whole new text. */
  load(text: string): void {
    this.at = pairsOf(text, 0).found
  }

  /** The text changed: `deleteCount` code points went at code point `pos`, then `insert` came in there. */
  splice(pos: number, deleteCount: number, insert: string): void {
    const at = this.at
    const { found, count } = pairsOf(insert, pos)
    const from = this.before(pos)
    const to = deleteCount === 0 ? from : this.before(pos + deleteCount)
    const shift = count - deleteCount
    if (shift !== 0) for (let i = to; i < at.length; i++) at[i]! += shift
    if (to === from && found.length === 0) return
    // Not `splice(from, n, ...found)`: a large paste of emoji would be too many arguments for one call.
    this.at = at.slice(0, from).concat(found, at.slice(to))
  }

  /** UTF-16 offset where the code point with this index starts. */
  offsetOf(index: number): number {
    return index + this.before(index)
  }

  /**
   * Code point index of a UTF-16 offset. An offset between the two halves of
   * a pair gives the index of that pair.
   */
  indexOf(offset: number): number {
    // Pair `k` starts at offset `at[k] + k`, which grows with `k`. Count the pairs that start before `offset`.
    const at = this.at
    let low = 0
    let high = at.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (at[mid]! + mid < offset) low = mid + 1
      else high = mid
    }
    return offset - low
  }

  /** How many pairs sit before the code point with this index. */
  private before(index: number): number {
    const at = this.at
    let high = at.length
    // Text with no pair, and edits after the last pair, are the common cases.
    if (high === 0 || at[high - 1]! < index) return high
    let low = 0
    while (low < high) {
      const mid = (low + high) >>> 1
      if (at[mid]! < index) low = mid + 1
      else high = mid
    }
    return low
  }
}

/** The pairs in `text` as code point indices counted from `first`, and the code point count of `text`. */
const pairsOf = (text: string, first: number): { found: number[]; count: number } => {
  const found: number[] = []
  let count = 0
  for (let i = 0; i < text.length; count++) {
    const units = unitsAt(text, i)
    if (units === 2) found.push(first + count)
    i += units
  }
  return { found, count }
}
