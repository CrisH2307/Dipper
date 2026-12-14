import { EditorState } from '@codemirror/state'
import { describe, expect, it } from 'vitest'
import { Doc, fugueMaxIntegrate, mulberry32, pick, randInt, rgaIntegrate } from '@dipper/core'
import type { Integrate, Op } from '@dipper/core'
import { bindDoc, bindingExtension, toText } from '../src/binding.ts'
import { codePointCount, codePointToUtf16 } from '../src/text/codepoints.ts'
import { bindTextarea, mapOffset } from '../src/textarea-binding.ts'
import type { TextareaBinding } from '../src/textarea-binding.ts'
import { exchange } from './exchange.ts'

/** A `Doc` bound to a stand-in for a textarea: a value and a selection. */
class Peer {
  readonly doc: Doc
  value = ''
  start = 0
  end = 0
  readonly binding: TextareaBinding
  outbox: Op[] = []
  /** How often the binding set the value of the textarea. */
  writes = 0

  constructor(agent: string, integrate: Integrate = fugueMaxIntegrate, text = '') {
    this.doc = new Doc(agent, { integrate })
    if (text !== '') this.doc.insert(0, text)
    this.binding = bindTextarea(this.doc, {
      read: () => ({ value: this.value, start: this.start, end: this.end }),
      write: (value, start, end) => {
        this.writes++
        this.value = value
        this.start = start
        this.end = end
      },
    })
  }

  select(start: number, end = start): this {
    this.start = start
    this.end = end
    return this
  }

  /** What the browser does when the user types or pastes: replace the selection, caret after the new text. */
  type(text: string): Op[] {
    this.value = this.value.slice(0, this.start) + text + this.value.slice(this.end)
    this.start = this.end = this.start + text.length
    return this.fire()
  }

  /** Backspace: delete the selection, or the code point before the caret. */
  backspace(): Op[] {
    if (this.start === this.end) {
      if (this.start === 0) return []
      const index = codePointCount(this.value.slice(0, this.start)) - 1
      this.start = codePointToUtf16(this.value, index)
    }
    this.value = this.value.slice(0, this.start) + this.value.slice(this.end)
    this.end = this.start
    return this.fire()
  }

  private fire(): Op[] {
    const ops = this.binding.input()
    this.outbox.push(...ops)
    return ops
  }

  expectInStep(note: string): void {
    expect(this.value, note).toBe(this.doc.text())
    expect(this.doc.length, note).toBe(codePointCount(this.value))
  }
}

describe('textarea input', () => {
  it('shows the document text when bound', () => {
    const p = new Peer('ann', fugueMaxIntegrate, 'hi😀')
    expect(p.value).toBe('hi😀')
    expect([p.start, p.end]).toEqual([0, 0])
  })

  it('turns typing into inserts at code point positions', () => {
    const p = new Peer('ann', fugueMaxIntegrate, 'a😀b')
    const ops = p.select(3).type('x😃')
    expect(ops.map((op) => [op.kind, op.pos])).toEqual([
      ['ins', 2],
      ['ins', 3],
    ])
    p.expectInStep('typing')
  })

  it('turns a replaced selection into deletes then inserts', () => {
    const p = new Peer('ann', fugueMaxIntegrate, 'hello world')
    const ops = p.select(6, 11).type('you')
    expect(ops.map((op) => op.kind).join(' ')).toBe('del del del del del ins ins ins')
    expect(p.doc.text()).toBe('hello you')
  })

  it('puts a repeated character where the caret is, not at the end of the run', () => {
    const p = new Peer('ann', fugueMaxIntegrate, 'aaaa')
    const [first] = p.doc.visibleIds()
    const [op] = p.select(1).type('a')
    expect(op).toMatchObject({ kind: 'ins', pos: 1, originLeft: first })
  })

  it('deletes the repeated character before the caret, not the last of the run', () => {
    const p = new Peer('ann', fugueMaxIntegrate, 'aaaa')
    const ids = p.doc.visibleIds()
    const [op] = p.select(2).backspace()
    expect(op).toMatchObject({ kind: 'del', target: ids[1] })
  })

  it('makes no ops when an input event changed nothing', () => {
    const p = new Peer('ann', fugueMaxIntegrate, 'abc')
    expect(p.binding.input()).toEqual([])
  })

  it('replaces broken halves of an emoji, in the textarea too', () => {
    const p = new Peer('ann')
    p.type('a\ud83db')
    expect(p.value).toBe('a�b')
    expect([p.start, p.end]).toEqual([3, 3])
    p.expectInStep('broken paste')
  })
})

describe('textarea under remote changes', () => {
  it('replays remote ops at UTF-16 offsets', () => {
    const a = new Peer('ann')
    const b = new Peer('bob')
    b.doc.applyAll(a.type('😀😀x'))
    expect(b.value).toBe('😀😀x')
    b.doc.applyAll(a.select(4).backspace())
    expect(b.value).toBe('😀x')
    b.expectInStep('remote')
    expect(b.doc.version()).toEqual({ ann: 4 })
  })

  it('maps a selection edge through a change', () => {
    // Insert of 3 units at offset 4.
    expect(mapOffset(2, 4, 0, 3, -1)).toBe(2)
    expect(mapOffset(4, 4, 0, 3, -1)).toBe(4)
    expect(mapOffset(4, 4, 0, 3, 1)).toBe(7)
    expect(mapOffset(5, 4, 0, 3, -1)).toBe(8)
    // Delete of 2 units at offset 4.
    expect(mapOffset(4, 4, 2, 0, 1)).toBe(4)
    expect(mapOffset(5, 4, 2, 0, -1)).toBe(4)
    expect(mapOffset(6, 4, 2, 0, -1)).toBe(4)
    expect(mapOffset(9, 4, 2, 0, -1)).toBe(7)
  })

  // The same cases as the CodeMirror binding test, so both editors treat the selection alike.
  const setup = (start: number, end = start): { a: Peer; b: Peer } => {
    const a = new Peer('ann')
    const b = new Peer('bob')
    b.doc.applyAll(a.type('😀hello'))
    b.select(start, end)
    return { a, b }
  }

  it('moves the caret right when text is inserted before it', () => {
    const { a, b } = setup(4)
    b.doc.applyAll(a.select(0).type('😀😀'))
    expect([b.start, b.end]).toEqual([8, 8])
  })

  it('keeps the caret before text inserted exactly at it', () => {
    const { a, b } = setup(4)
    b.doc.applyAll(a.select(4).type('xyz'))
    expect([b.start, b.end]).toEqual([4, 4])
    expect(b.value).toBe('😀hexyzllo')
  })

  it('moves the caret left when text before it is deleted', () => {
    const { a, b } = setup(4)
    b.doc.applyAll(a.select(0, 3).backspace())
    expect([b.start, b.end]).toEqual([1, 1])
  })

  it('puts the caret where the deleted text was when the delete covers it', () => {
    const { a, b } = setup(4)
    b.doc.applyAll(a.select(2, 6).backspace())
    expect([b.start, b.end]).toEqual([2, 2])
  })

  it('grows a selection around text inserted inside it, not at its edges', () => {
    const { a, b } = setup(3, 6)
    b.doc.applyAll(a.select(4).type('😀'))
    expect(b.value.slice(b.start, b.end)).toBe('e😀ll')
    b.doc.applyAll(a.select(3).type('L'))
    b.doc.applyAll(a.select(9).type('R'))
    expect(b.value).toBe('😀hLe😀llRo')
    expect(b.value.slice(b.start, b.end)).toBe('e😀ll')
  })

  it('shows the document text even if the textarea changed without an input event', () => {
    const a = new Peer('ann')
    const b = new Peer('bob')
    b.doc.applyAll(a.type('ab'))
    b.value = 'aXb'
    b.doc.applyAll(a.select(2).type('!'))
    b.expectInStep('unreported change')
    expect(b.value).toBe('ab!')
  })

  it('stops following the document after destroy', () => {
    const a = new Peer('ann')
    const b = new Peer('bob')
    b.binding.destroy()
    b.doc.applyAll(a.type('x'))
    expect(b.value).toBe('')
  })
})

describe('the ops of one call in a textarea', () => {
  it('are written to the textarea once', () => {
    const a = new Peer('ann')
    const b = new Peer('bob')
    const before = b.writes
    b.doc.applyAll(a.type('hello\n😀 world'))
    b.doc.applyAll([...a.select(0, 6).backspace(), ...a.select(2).type('!')])
    expect(b.writes - before).toBe(2)
    expect(b.value).toBe('😀! world')
    for (const op of a.select(0).type('abc')) b.doc.apply(op)
    expect(b.writes - before).toBe(5)
    b.expectInStep('one call')
  })

  it('write nothing when the call leaves the text as it was', () => {
    const a = new Peer('ann')
    const b = new Peer('bob')
    const [first, second] = a.type('ab')
    const before = b.writes
    b.doc.apply(second!)
    expect(b.writes).toBe(before)
    b.doc.apply(first!)
    b.doc.applyAll([first!, second!])
    expect(b.writes - before).toBe(1)
    expect(b.value).toBe('ab')
  })

  it('leave the same text and selection as the same ops given one by one', () => {
    const ALPHABET = ['a', 'b', ' ', '\n', 'é', '😀', 'hello', 'a😀b']
    for (let seed = 0; seed < 40; seed++) {
      const rand = mulberry32(3000 + seed)
      const writer = new Peer('ann')
      const inOne = new Peer('bob')
      const byOp = new Peer('cat')
      for (let round = 0; round < 25; round++) {
        const note = `seed ${seed} round ${round}`
        for (let n = 1 + randInt(rand, 4); n > 0; n--) {
          const points = codePointCount(writer.value)
          const from = randInt(rand, points + 1)
          const to = rand() < 0.6 ? from : Math.min(points, from + randInt(rand, 4))
          writer.select(codePointToUtf16(writer.value, from), codePointToUtf16(writer.value, to))
          if (rand() < 0.3) writer.backspace()
          else writer.type(pick(rand, ALPHABET))
        }
        const ops = writer.outbox
        writer.outbox = []
        const before = inOne.writes
        inOne.doc.applyAll(ops)
        for (const op of ops) byOp.doc.apply(op)
        expect(inOne.writes - before, note).toBeLessThanOrEqual(1)
        inOne.expectInStep(note)
        expect([inOne.value, inOne.start, inOne.end], note).toEqual([byOp.value, byOp.start, byOp.end])
        // A caret or a selection, the same in both, for the next round to move.
        const edges = [randInt(rand, inOne.value.length + 1), randInt(rand, inOne.value.length + 1)].sort((x, y) => x - y)
        const [start, end] = rand() < 0.5 ? [edges[0]!, edges[0]!] : [edges[0]!, edges[1]!]
        inOne.select(start, end)
        byOp.select(start, end)
      }
    }
  })
})

describe('two textareas', () => {
  const ALPHABET = ['a', 'a', 'b', ' ', '\n', 'é', '😀', '😃', 'hello', 'a😀b', '\ud83d']

  const randomEdit = (rand: () => number, peer: Peer): void => {
    const points = codePointCount(peer.value)
    const from = randInt(rand, points + 1)
    const to = rand() < 0.7 ? from : Math.min(points, from + randInt(rand, 4))
    peer.select(codePointToUtf16(peer.value, from), codePointToUtf16(peer.value, to))
    if (rand() < 0.3) peer.backspace()
    else peer.type(pick(rand, ALPHABET))
  }

  for (const integrate of [rgaIntegrate, fugueMaxIntegrate]) {
    it(`stay equal to their documents and to each other under random edits (${integrate.algorithm})`, () => {
      for (let seed = 0; seed < 40; seed++) {
        const rand = mulberry32(seed)
        const a = new Peer('ann', integrate)
        const b = new Peer('bob', integrate)
        for (let round = 0; round < 25; round++) {
          const note = `seed ${seed} round ${round}`
          for (const peer of [a, b]) {
            for (let n = randInt(rand, 4); n > 0; n--) {
              randomEdit(rand, peer)
              peer.expectInStep(note)
            }
          }
          exchange(rand, a, b, note)
          exchange(rand, b, a, note)
          expect(a.value, note).toBe(b.value)
          // The selection always stays inside the text and in order.
          for (const peer of [a, b]) {
            expect(peer.start).toBeLessThanOrEqual(peer.end)
            expect(peer.end).toBeLessThanOrEqual(peer.value.length)
          }
        }
      }
    })
  }

  it('converges with a CodeMirror editor on the other side', () => {
    for (let seed = 0; seed < 20; seed++) {
      const rand = mulberry32(seed)
      const a = new Peer('ann')
      const doc = new Doc('bob')
      let state = EditorState.create({ doc: toText(''), extensions: [bindingExtension] })
      const binding = bindDoc(doc, {
        state: () => state,
        dispatch: (spec) => {
          state = state.update(spec).state
        },
      })
      const b = {
        doc,
        outbox: [] as Op[],
        expectInStep: (note: string) => expect(state.doc.toString(), note).toBe(doc.text()),
      }
      for (let round = 0; round < 25; round++) {
        const note = `seed ${seed} round ${round}`
        for (let n = randInt(rand, 4); n > 0; n--) randomEdit(rand, a)
        for (let n = randInt(rand, 4); n > 0; n--) {
          const from = randInt(rand, state.doc.length + 1)
          const tr = state.update({ changes: { from, to: Math.min(state.doc.length, from + randInt(rand, 3)), insert: pick(rand, ALPHABET) } })
          state = tr.state
          b.outbox.push(...binding.handle(tr))
        }
        exchange(rand, a, b, note)
        exchange(rand, b, a, note)
        expect(a.value, note).toBe(state.doc.toString())
      }
    }
  })
})

describe('textarea loading a snapshot', () => {
  it('shows the snapshot text and keeps typing in step', () => {
    const source = new Doc('ann')
    source.insert(0, 'hi 😀 there')
    const p = new Peer('bob')
    p.doc.loadSnapshot(source.snapshot())
    expect(p.value).toBe('hi 😀 there')
    p.select(0).type('X')
    expect(p.doc.text()).toBe('Xhi 😀 there')
  })
})
