import { describe, expect, it } from 'vitest'
import { Doc, mulberry32, pick, randInt } from '@dipper/core'
import { applyEdit, diffText } from '../src/text/diff.ts'
import type { TextEdit } from '../src/text/diff.ts'

const apply = (text: string, edit: TextEdit): string => {
  const points = [...text]
  points.splice(edit.pos, edit.deleteCount, edit.insert)
  return points.join('')
}

describe('prefix and suffix diff', () => {
  it('returns null when nothing changed', () => {
    expect(diffText('abc', 'abc')).toBeNull()
    expect(diffText('', '')).toBeNull()
  })

  it('finds an insert, a delete and a replacement', () => {
    expect(diffText('hello', 'help lo')).toEqual({ pos: 3, deleteCount: 0, insert: 'p ' })
    expect(diffText('hello', 'heo')).toEqual({ pos: 2, deleteCount: 2, insert: '' })
    expect(diffText('hello', 'hippo')).toEqual({ pos: 1, deleteCount: 3, insert: 'ipp' })
    expect(diffText('', 'abc')).toEqual({ pos: 0, deleteCount: 0, insert: 'abc' })
    expect(diffText('abc', '')).toEqual({ pos: 0, deleteCount: 3, insert: '' })
  })

  it('counts positions in code points', () => {
    expect(diffText('a😀b', 'a😀xb')).toEqual({ pos: 2, deleteCount: 0, insert: 'x' })
    expect(diffText('😀😀😀b', '😀😀b')).toEqual({ pos: 2, deleteCount: 1, insert: '' })
  })

  it('never splits a surrogate pair', () => {
    // Grinning face and grinning face with big eyes share their first unit.
    expect('😀'.charCodeAt(0)).toBe('😃'.charCodeAt(0))
    expect(diffText('a😀b', 'a😃b')).toEqual({ pos: 1, deleteCount: 1, insert: '😃' })
    expect(diffText('👍', '👎')).toEqual({ pos: 0, deleteCount: 1, insert: '👎' })
    // Same low surrogate, different high surrogate.
    const sameLow = String.fromCharCode(0xd83e, 0xde00)
    expect(diffText(`x😀`, `x${sameLow}`)).toEqual({ pos: 1, deleteCount: 1, insert: sameLow })
    expect(diffText('😀', '😀😃')).toEqual({ pos: 1, deleteCount: 0, insert: '😃' })
  })

  it('without a caret puts an ambiguous insert at the end of the run', () => {
    expect(diffText('aaa', 'aaaa')).toEqual({ pos: 3, deleteCount: 0, insert: 'a' })
  })

  it('uses the caret to place an ambiguous insert', () => {
    expect(diffText('aaa', 'aaaa', 1)).toEqual({ pos: 0, deleteCount: 0, insert: 'a' })
    expect(diffText('aaa', 'aaaa', 2)).toEqual({ pos: 1, deleteCount: 0, insert: 'a' })
    expect(diffText('aaa', 'aaaa', 4)).toEqual({ pos: 3, deleteCount: 0, insert: 'a' })
    expect(diffText('x\n\n\ny', 'x\n\n\n\ny', 2)).toEqual({ pos: 1, deleteCount: 0, insert: '\n' })
  })

  it('uses the caret to place an ambiguous delete', () => {
    expect(diffText('aaa', 'aa', 0)).toEqual({ pos: 0, deleteCount: 1, insert: '' })
    expect(diffText('aaa', 'aa', 1)).toEqual({ pos: 1, deleteCount: 1, insert: '' })
    expect(diffText('😀😀😀', '😀😀', 2)).toEqual({ pos: 1, deleteCount: 1, insert: '' })
  })

  it('ignores a caret that does not explain the change', () => {
    expect(diffText('abc', 'abxc', 0)).toEqual({ pos: 2, deleteCount: 0, insert: 'x' })
    expect(diffText('abc', 'abxc', 4)).toEqual({ pos: 2, deleteCount: 0, insert: 'x' })
    expect(diffText('abc', 'abxc', 99)).toEqual({ pos: 2, deleteCount: 0, insert: 'x' })
    expect(diffText('abc', 'abxc', -1)).toEqual({ pos: 2, deleteCount: 0, insert: 'x' })
  })

  it('rebuilds the new text on random edits, with and without a caret', () => {
    const rand = mulberry32(3)
    const alphabet = ['a', 'a', 'b', '\n', 'é', '😀', '😃']
    const random = (max: number): string => {
      let text = ''
      for (let n = randInt(rand, max + 1); n > 0; n--) text += pick(rand, alphabet)
      return text
    }
    for (let run = 0; run < 2000; run++) {
      const before = random(10)
      // Either an unrelated text, or one edit made at a known caret.
      let after: string
      let caret: number | undefined
      if (rand() < 0.3) {
        after = random(10)
        caret = rand() < 0.5 ? undefined : randInt(rand, after.length + 1)
      } else {
        const points = [...before]
        const at = randInt(rand, points.length + 1)
        const removed = randInt(rand, Math.min(3, points.length - at) + 1)
        const inserted = random(2)
        after = [...points.slice(0, at), inserted, ...points.slice(at + removed)].join('')
        caret = points.slice(0, at).join('').length + inserted.length
      }
      const edit = diffText(before, after, caret)
      if (before === after) {
        expect(edit).toBeNull()
        continue
      }
      expect(apply(before, edit!), JSON.stringify({ before, after, caret })).toBe(after)
      // Well formed in, well formed out: no half of a pair in the inserted text.
      expect([...edit!.insert].every((point) => point.length === 2 || point.charCodeAt(0) < 0xd800 || point.charCodeAt(0) > 0xdfff)).toBe(true)
    }
  })

  it('finds the edit exactly where it was made when the caret is known', () => {
    const rand = mulberry32(4)
    for (let run = 0; run < 500; run++) {
      const length = randInt(rand, 8)
      const points = Array.from({ length }, () => pick(rand, ['a', '😀']))
      const at = randInt(rand, length + 1)
      const after = [...points.slice(0, at), 'a', ...points.slice(at)].join('')
      const caret = points.slice(0, at).join('').length + 1
      expect(diffText(points.join(''), after, caret)).toEqual({ pos: at, deleteCount: 0, insert: 'a' })
    }
  })
})

describe('writing an edit into a document', () => {
  it('deletes first, then inserts at the same place, and returns the ops in that order', () => {
    const doc = new Doc('ann')
    doc.insert(0, 'hello world')
    const ops = applyEdit(doc, { pos: 6, deleteCount: 5, insert: 'there' })
    expect(doc.text()).toBe('hello there')
    expect(ops.map((op) => op.kind).join(' ')).toBe('del del del del del ins ins ins ins ins')
    expect(ops).toEqual(doc.allOps().slice(11))
  })

  it('makes no ops for an edit that changes nothing', () => {
    const doc = new Doc('ann')
    expect(applyEdit(doc, { pos: 0, deleteCount: 0, insert: '' })).toEqual([])
    expect(doc.allOps()).toHaveLength(0)
  })

  it('takes a paste of 200,000 characters', () => {
    const doc = new Doc('ann')
    doc.insert(0, 'ab')
    const ops = applyEdit(doc, { pos: 1, deleteCount: 0, insert: 'x'.repeat(200_000) })
    expect(ops).toHaveLength(200_000)
    expect(doc.length).toBe(200_002)
  })
})
