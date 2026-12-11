/**
 * The CRDT counts code points: one item per code point, so an emoji is one
 * character. Browsers (CodeMirror, textareas, selections) count UTF-16 code
 * units, where an emoji outside the basic plane is two units, a surrogate
 * pair. Every position that crosses between an editor and a `Doc` goes
 * through the conversions in this file.
 */

const isHigh = (unit: number): boolean => unit >= 0xd800 && unit <= 0xdbff
const isLow = (unit: number): boolean => unit >= 0xdc00 && unit <= 0xdfff

/** True when `offset` falls between the two halves of a surrogate pair. */
export const splitsPair = (text: string, offset: number): boolean =>
  offset > 0 && offset < text.length && isHigh(text.charCodeAt(offset - 1)) && isLow(text.charCodeAt(offset))

/** UTF-16 units taken by the code point that starts at `offset`: 1 or 2. */
export const unitsAt = (text: string, offset: number): number =>
  isHigh(text.charCodeAt(offset)) && offset + 1 < text.length && isLow(text.charCodeAt(offset + 1)) ? 2 : 1

export const codePointCount = (text: string): number => {
  let count = 0
  for (let i = 0; i < text.length; i += unitsAt(text, i)) count++
  return count
}

/**
 * Code point index of a UTF-16 offset. An offset inside a surrogate pair
 * maps to the index of that pair, so the result never points past half a
 * character.
 */
export const utf16ToCodePoint = (text: string, offset: number): number => {
  if (!Number.isInteger(offset) || offset < 0 || offset > text.length) throw new RangeError(`offset ${offset} out of range`)
  let index = 0
  for (let i = 0; i < offset; index++) {
    i += unitsAt(text, i)
    if (i > offset) return index
  }
  return index
}

/** UTF-16 offset where the code point with this index starts. `index` may equal the count (the end). */
export const codePointToUtf16 = (text: string, index: number): number => {
  if (!Number.isInteger(index) || index < 0) throw new RangeError(`index ${index} out of range`)
  let offset = 0
  for (let n = 0; n < index; n++) {
    if (offset >= text.length) throw new RangeError(`index ${index} out of range`)
    offset += unitsAt(text, offset)
  }
  return offset
}

/**
 * Replace every surrogate that has no partner with U+FFFD, as
 * `String.prototype.toWellFormed` does. A lone surrogate must never become a
 * CRDT item: two halves inserted by different replicas could end up side by
 * side and read as one character, and then item counts and code point counts
 * would disagree.
 */
export const toWellFormed = (text: string): string => {
  let out = ''
  let copied = 0
  for (let i = 0; i < text.length; ) {
    const units = unitsAt(text, i)
    const unit = text.charCodeAt(i)
    if (units === 1 && (isHigh(unit) || isLow(unit))) {
      out += text.slice(copied, i) + '�'
      copied = i + 1
    }
    i += units
  }
  return copied === 0 ? text : out + text.slice(copied)
}
