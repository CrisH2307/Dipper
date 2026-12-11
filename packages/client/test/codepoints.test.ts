import { describe, expect, it } from 'vitest'
import { mulberry32, pick, randInt } from '@dipper/core'
import { codePointCount, codePointToUtf16, splitsPair, toWellFormed, unitsAt, utf16ToCodePoint } from '../src/text/codepoints.ts'

// 'a', grinning face (two units), 'é', flag of Vietnam (two code points, four units), 'z'.
const SAMPLE = 'a😀é🇻🇳z'

describe('code point and UTF-16 conversion', () => {
  it('counts an emoji as one code point and two units', () => {
    expect('😀'.length).toBe(2)
    expect(codePointCount('😀')).toBe(1)
    expect(codePointCount(SAMPLE)).toBe(6)
    expect(SAMPLE.length).toBe(9)
    expect(codePointCount('')).toBe(0)
  })

  it('maps every code point boundary both ways', () => {
    const boundaries = [0, 1, 3, 4, 6, 8, 9]
    boundaries.forEach((offset, index) => {
      expect(utf16ToCodePoint(SAMPLE, offset)).toBe(index)
      expect(codePointToUtf16(SAMPLE, index)).toBe(offset)
    })
  })

  it('maps an offset inside a pair to the index of that pair', () => {
    expect(utf16ToCodePoint(SAMPLE, 2)).toBe(1)
    expect(utf16ToCodePoint(SAMPLE, 5)).toBe(3)
    expect(utf16ToCodePoint(SAMPLE, 7)).toBe(4)
  })

  it('rejects positions outside the text', () => {
    expect(() => utf16ToCodePoint('ab', 3)).toThrow(RangeError)
    expect(() => utf16ToCodePoint('ab', -1)).toThrow(RangeError)
    expect(() => utf16ToCodePoint('ab', 0.5)).toThrow(RangeError)
    expect(() => codePointToUtf16('a😀', 3)).toThrow(RangeError)
    expect(() => codePointToUtf16('ab', -1)).toThrow(RangeError)
    expect(codePointToUtf16('a😀', 2)).toBe(3)
  })

  it('knows where a pair would be split', () => {
    expect(splitsPair('a😀b', 2)).toBe(true)
    expect([0, 1, 3, 4].some((offset) => splitsPair('a😀b', offset))).toBe(false)
    expect(unitsAt('a😀b', 0)).toBe(1)
    expect(unitsAt('a😀b', 1)).toBe(2)
  })

  it('treats a surrogate without a partner as one code point', () => {
    const lone = 'a\ud83db\ude00'
    expect(codePointCount(lone)).toBe(4)
    expect(utf16ToCodePoint(lone, 2)).toBe(2)
    expect(splitsPair(lone, 2)).toBe(false)
  })

  it('agrees with string iteration on random text', () => {
    const rand = mulberry32(1)
    const alphabet = ['a', 'é', '😀', '𝒳', '\n', '\ud83d', '\ude00']
    for (let run = 0; run < 300; run++) {
      let text = ''
      for (let n = randInt(rand, 12); n > 0; n--) text += pick(rand, alphabet)
      const points = [...text]
      expect(codePointCount(text)).toBe(points.length)
      let offset = 0
      points.forEach((point, index) => {
        expect(codePointToUtf16(text, index)).toBe(offset)
        expect(utf16ToCodePoint(text, offset)).toBe(index)
        offset += point.length
      })
      expect(codePointToUtf16(text, points.length)).toBe(text.length)
    }
  })
})

describe('toWellFormed', () => {
  it('leaves well formed text alone', () => {
    expect(toWellFormed('')).toBe('')
    expect(toWellFormed(SAMPLE)).toBe(SAMPLE)
  })

  it('replaces surrogates that have no partner', () => {
    expect(toWellFormed('a\ud83d')).toBe('a�')
    expect(toWellFormed('\ude00a')).toBe('�a')
    expect(toWellFormed('\ude00\ud83d')).toBe('��')
    expect(toWellFormed('\ud83d😀\ude00')).toBe('�😀�')
  })

  it('matches the platform on random text', () => {
    const rand = mulberry32(2)
    const alphabet = ['a', '😀', '\ud83d', '\ude00']
    const platform = (text: string): string => (text as unknown as { toWellFormed(): string }).toWellFormed()
    for (let run = 0; run < 300; run++) {
      let text = ''
      for (let n = randInt(rand, 10); n > 0; n--) text += pick(rand, alphabet)
      expect(toWellFormed(text)).toBe(platform(text))
    }
  })
})
