import { describe, expect, it } from 'vitest'
import { mulberry32, pick, randInt } from '@dipper/core'
import { codePointToUtf16, utf16ToCodePoint } from '../src/text/codepoints.ts'
import { PairIndex } from '../src/text/pairs.ts'

/** Every answer of `pairs` against a scan of `text`. */
const expectInStep = (pairs: PairIndex, text: string, note = ''): void => {
  const points = [...text]
  expect(pairs.size, note).toBe(text.length - points.length)
  for (let index = 0; index <= points.length; index++) expect(pairs.offsetOf(index), `${note} index ${index}`).toBe(codePointToUtf16(text, index))
  for (let offset = 0; offset <= text.length; offset++) expect(pairs.indexOf(offset), `${note} offset ${offset}`).toBe(utf16ToCodePoint(text, offset))
}

describe('PairIndex', () => {
  it('is empty for a text with no pair, and then an index is its own offset', () => {
    const pairs = PairIndex.of('héllo\n中文')
    expect(pairs.size).toBe(0)
    expect(pairs.offsetOf(5)).toBe(5)
    expect(pairs.indexOf(5)).toBe(5)
  })

  for (const text of ['', '😀', 'a😀b\n😃', '😀😀😀', 'plain then 𝒳', '🇻🇳 flag']) {
    it(`answers as a scan does for ${JSON.stringify(text)}`, () => {
      expectInStep(PairIndex.of(text), text)
    })
  }

  it('gives the index of a pair for the offset between its two halves', () => {
    const pairs = PairIndex.of('a😀b')
    expect(pairs.indexOf(1)).toBe(1)
    expect(pairs.indexOf(2)).toBe(1)
    expect(pairs.indexOf(3)).toBe(2)
  })

  it('follows inserts and deletes before, between, on and after its pairs', () => {
    const pairs = PairIndex.of('a😀b😃c')
    pairs.splice(0, 0, 'x')
    expectInStep(pairs, 'xa😀b😃c', 'insert before')
    pairs.splice(3, 0, '😄y')
    expectInStep(pairs, 'xa😀😄yb😃c', 'insert between')
    pairs.splice(2, 1, '')
    expectInStep(pairs, 'xa😄yb😃c', 'delete a pair')
    pairs.splice(1, 4, 'z')
    expectInStep(pairs, 'xz😃c', 'replace a span')
    pairs.splice(4, 0, '😀')
    expectInStep(pairs, 'xz😃c😀', 'insert at the end')
    pairs.splice(0, 5, '')
    expectInStep(pairs, '', 'delete all')
  })

  it('starts again from a new text', () => {
    const pairs = PairIndex.of('😀😀')
    pairs.load('ab😃')
    expectInStep(pairs, 'ab😃')
  })

  it('takes a paste of more pairs than one call can take arguments', () => {
    const pairs = PairIndex.of('a😀')
    pairs.splice(1, 0, '😃'.repeat(200_000))
    expect(pairs.size).toBe(200_001)
    expect(pairs.offsetOf(200_001)).toBe(400_001)
    expect(pairs.indexOf(400_003)).toBe(200_002)
  })

  it('stays in step with the text over random edits', () => {
    const ALPHABET = ['a', 'é', '\n', '😀', '𝒳', 'ab', 'a😀b', '😀😃']
    for (let seed = 0; seed < 60; seed++) {
      const rand = mulberry32(7000 + seed)
      let points: string[] = []
      const pairs = new PairIndex()
      for (let step = 0; step < 60; step++) {
        const pos = randInt(rand, points.length + 1)
        const deleteCount = rand() < 0.4 ? randInt(rand, Math.min(4, points.length - pos) + 1) : 0
        const insert = deleteCount > 0 && rand() < 0.5 ? '' : pick(rand, ALPHABET)
        points = [...points.slice(0, pos), ...insert, ...points.slice(pos + deleteCount)]
        pairs.splice(pos, deleteCount, insert)
        expectInStep(pairs, points.join(''), `seed ${seed} step ${step}`)
      }
    }
  })
})
