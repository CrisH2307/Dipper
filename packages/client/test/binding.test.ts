import { EditorSelection, EditorState, Text } from '@codemirror/state'
import type { Transaction, TransactionSpec } from '@codemirror/state'
import { describe, expect, it, vi } from 'vitest'
import { Doc, fugueMaxIntegrate, mulberry32, pick, randInt, rgaIntegrate } from '@dipper/core'
import type { Integrate, Op } from '@dipper/core'
import { bindDoc, bindingExtension, countCodePoints, fromDoc, localEdits, offsetOfCodePoint, setReadOnly, toText } from '../src/binding.ts'
import type { Binding } from '../src/binding.ts'
import { exchange } from './exchange.ts'
import { codePointCount, toWellFormed } from '../src/text/codepoints.ts'
import { PairIndex } from '../src/text/pairs.ts'

/** A `Doc` bound to a bare `EditorState`: the editor without its view. */
class Peer {
  readonly doc: Doc
  state: EditorState
  readonly binding: Binding
  /** Ops made here and not yet handed to the other side. */
  outbox: Op[] = []
  /** Every transaction the binding gave the editor. */
  readonly remote: Transaction[] = []

  constructor(agent: string, integrate: Integrate = fugueMaxIntegrate, text = '') {
    this.doc = new Doc(agent, { integrate })
    if (text !== '') this.doc.insert(0, text)
    this.state = EditorState.create({
      doc: toText(this.doc.text()),
      extensions: [bindingExtension, EditorState.allowMultipleSelections.of(true)],
    })
    this.binding = bindDoc(this.doc, {
      state: () => this.state,
      dispatch: (spec) => {
        const tr = this.state.update(spec)
        this.state = tr.state
        this.remote.push(tr)
        // The view hands every transaction to the binding, remote ones too.
        expect(this.binding.handle(tr)).toEqual([])
      },
    })
  }

  /** A local edit, as the view would make it. */
  edit(spec: TransactionSpec): Op[] {
    const tr = this.state.update(spec)
    this.state = tr.state
    const ops = this.binding.handle(tr)
    this.outbox.push(...ops)
    return ops
  }

  get text(): string {
    return this.state.doc.toString()
  }

  expectInStep(note: string): void {
    expect(this.text, note).toBe(this.doc.text())
    // One item per code point, and no half of a surrogate pair anywhere.
    expect(this.doc.length, note).toBe(codePointCount(this.text))
    expect(toWellFormed(this.text), note).toBe(this.text)
  }
}

describe('local transactions', () => {
  it('turns typing into inserts at code point positions', () => {
    const p = new Peer('ann', fugueMaxIntegrate, 'a😀b')
    const ops = p.edit({ changes: { from: 3, insert: 'x' } })
    expect(ops.map((op) => [op.kind, op.pos])).toEqual([['ins', 2]])
    expect(p.doc.text()).toBe('a😀xb')
    p.expectInStep('typing')
  })

  it('makes one insert op per code point, not per UTF-16 unit', () => {
    const p = new Peer('ann')
    expect(p.edit({ changes: { from: 0, insert: 'h😀é' } })).toHaveLength(3)
    p.expectInStep('emoji')
  })

  it('turns a replaced selection into deletes then inserts', () => {
    const p = new Peer('ann', fugueMaxIntegrate, 'hello world')
    const ops = p.edit({ changes: { from: 6, to: 11, insert: 'you' } })
    expect(ops.map((op) => op.kind).join(' ')).toBe('del del del del del ins ins ins')
    expect(p.doc.text()).toBe('hello you')
  })

  it('reports several ranges in the coordinates of the old document', () => {
    const p = new Peer('ann', fugueMaxIntegrate, '😀one😀two😀')
    const tr = p.state.update({
      changes: [
        { from: 0, to: 2, insert: 'A' },
        { from: 5, to: 7 },
        { from: 12, insert: 'Z😀' },
      ],
    })
    expect(localEdits(tr)).toEqual([
      { pos: 0, deleteCount: 1, insert: 'A' },
      { pos: 4, deleteCount: 1, insert: '' },
      { pos: 9, deleteCount: 0, insert: 'Z😀' },
    ])
  })

  it('applies several ranges in one transaction', () => {
    const p = new Peer('ann', fugueMaxIntegrate, '😀one😀two😀')
    p.edit({
      changes: [
        { from: 0, to: 2, insert: 'A' },
        { from: 5, to: 7 },
        { from: 12, insert: 'Z😀' },
      ],
    })
    expect(p.text).toBe('Aonetwo😀Z😀')
    p.expectInStep('several ranges')
  })

  it('types at several carets at once', () => {
    const p = new Peer('ann', fugueMaxIntegrate, 'a\nb\nc')
    p.edit({ selection: EditorSelection.create([EditorSelection.cursor(1), EditorSelection.cursor(3), EditorSelection.cursor(5)]) })
    p.edit(p.state.replaceSelection('!'))
    expect(p.text).toBe('a!\nb!\nc!')
    p.expectInStep('several carets')
  })

  it('ignores transactions that change no text', () => {
    const p = new Peer('ann', fugueMaxIntegrate, 'abc')
    expect(p.edit({ selection: { anchor: 2 } })).toEqual([])
    expect(p.doc.allOps()).toHaveLength(3)
  })

  it('stores a pasted Windows line break as one character', () => {
    const p = new Peer('ann')
    p.edit({ changes: { from: 0, insert: 'a\r\nb' } })
    expect(p.doc.text()).toBe('a\nb')
    p.expectInStep('line break')
  })

  it('takes the whole emoji when a change cuts one in half', () => {
    const p = new Peer('ann', fugueMaxIntegrate, 'a😀b')
    // Insert between the two halves: the emoji is replaced by two broken halves around the new text.
    p.edit({ changes: { from: 2, insert: 'x' } })
    expect(p.text).toBe('a�x�b')
    p.expectInStep('insert inside a pair')
  })

  it('replaces half an emoji left behind by a delete', () => {
    const p = new Peer('ann', fugueMaxIntegrate, 'a😀b')
    p.edit({ changes: { from: 2, to: 3 } })
    expect(p.text).toBe('a�b')
    p.expectInStep('delete of a low half')
    p.edit({ changes: { from: 0, to: 3 } })
    expect(p.text).toBe('')
  })

  it('replaces broken halves in pasted text', () => {
    const p = new Peer('ann')
    p.edit({ changes: { from: 0, insert: 'a\ud83db\ude00' } })
    expect(p.text).toBe('a�b�')
    p.expectInStep('broken paste')
  })

  it('keeps a pair that a change completes', () => {
    const p = new Peer('ann', fugueMaxIntegrate, 'ab')
    // Each half alone would be replaced. Typed in one transaction next to each other they are one emoji.
    p.edit({ changes: { from: 1, insert: '😀' } })
    expect(p.text).toBe('a😀b')
    p.expectInStep('whole pair')
  })
})

describe('remote changes', () => {
  it('replays remote ops into the editor at UTF-16 offsets', () => {
    const a = new Peer('ann')
    const b = new Peer('bob')
    b.doc.applyAll(a.edit({ changes: { from: 0, insert: '😀😀x' } }))
    expect(b.text).toBe('😀😀x')
    b.doc.applyAll(a.edit({ changes: { from: 2, to: 4 } }))
    expect(b.text).toBe('😀x')
    b.doc.applyAll(a.edit({ changes: { from: 2, insert: '\n' } }))
    expect(b.text).toBe('😀\nx')
    b.expectInStep('remote')
  })

  it('does not send a remote change back into the document', () => {
    const a = new Peer('ann')
    const b = new Peer('bob')
    b.doc.applyAll(a.edit({ changes: { from: 0, insert: 'hi' } }))
    expect(b.doc.allOps()).toHaveLength(2)
    expect(b.doc.version()).toEqual({ ann: 2 })
  })

  it('tags its transactions so other code can tell them apart', () => {
    const a = new Peer('ann')
    const seen: boolean[] = []
    const state = EditorState.create({ doc: toText(''), extensions: [bindingExtension] })
    let current = state
    const doc = new Doc('bob')
    bindDoc(doc, {
      state: () => current,
      dispatch: (spec) => {
        const tr = current.update(spec)
        seen.push(tr.annotation(fromDoc) === true)
        current = tr.state
      },
    })
    doc.applyAll(a.edit({ changes: { from: 0, insert: 'ab' } }))
    doc.applyAll(a.edit({ changes: { from: 2, insert: 'c' } }))
    expect(seen).toEqual([true, true])
  })

  it('gives the editor the ops of one call as one transaction', () => {
    const a = new Peer('ann')
    const b = new Peer('bob')
    b.doc.applyAll(a.edit({ changes: { from: 0, insert: 'hello\n😀 world' } }))
    b.doc.applyAll([...a.edit({ changes: { from: 0, to: 6 } }), ...a.edit({ changes: { from: 2, insert: '!' } }), ...a.edit({ changes: { from: 0, insert: '\n' } })])
    expect(b.remote).toHaveLength(2)
    expect(b.text).toBe('\n😀! world')
    for (const op of a.edit({ changes: { from: 1, insert: 'abc' } })) b.doc.apply(op)
    expect(b.remote).toHaveLength(5)
    b.expectInStep('one call')
  })

  it('gives the editor nothing for a call that leaves the text as it was', () => {
    const a = new Peer('ann')
    const b = new Peer('bob')
    const [first, second] = a.edit({ changes: { from: 0, insert: 'ab' } })
    b.doc.apply(second!)
    expect(b.remote).toHaveLength(0)
    b.doc.apply(first!)
    b.doc.applyAll([first!, second!])
    expect(b.remote).toHaveLength(1)
    expect(b.text).toBe('ab')
  })

  it('refuses to go on when the editor text changes while a call on the document is running', () => {
    const a = new Peer('ann')
    const b = new Peer('bob')
    b.doc.onChange(() => {
      b.state = b.state.update({ changes: { from: 0, insert: '?' } }).state
    })
    expect(() => b.doc.applyAll(a.edit({ changes: { from: 0, insert: 'x' } }))).toThrow(/editor text changed/)
  })

  it('keeps a carriage return from another client as a character, not a line break', () => {
    const b = new Peer('bob')
    b.doc.applyAll(new Doc('ann').insert(0, 'a\rb'))
    expect(b.text).toBe('a\rb')
    expect(b.state.doc.lines).toBe(1)
    b.expectInStep('carriage return')
  })

  it('replays a local edit made on the document by other code', () => {
    const p = new Peer('ann', fugueMaxIntegrate, 'ac')
    p.doc.insert(1, 'b')
    expect(p.text).toBe('abc')
  })

  it('refuses to bind an editor that shows another text', () => {
    const state = EditorState.create({ doc: toText('x') })
    expect(() => bindDoc(new Doc('ann'), { state: () => state, dispatch: () => {} })).toThrow(/must start with the text/)
  })

  it('stops following the document after destroy', () => {
    const a = new Peer('ann')
    const b = new Peer('bob')
    b.binding.destroy()
    b.doc.applyAll(a.edit({ changes: { from: 0, insert: 'x' } }))
    expect(b.text).toBe('')
  })
})

describe('selection under remote changes', () => {
  // The local user is bob, with the caret or selection given in UTF-16 offsets of '😀hello'.
  const setup = (anchor: number, head = anchor): { a: Peer; b: Peer } => {
    const a = new Peer('ann')
    const b = new Peer('bob')
    b.doc.applyAll(a.edit({ changes: { from: 0, insert: '😀hello' } }))
    b.edit({ selection: { anchor, head } })
    return { a, b }
  }
  const sel = (p: Peer): [number, number] => [p.state.selection.main.anchor, p.state.selection.main.head]

  it('moves the caret right when text is inserted before it', () => {
    const { a, b } = setup(4)
    b.doc.applyAll(a.edit({ changes: { from: 0, insert: '😀😀' } }))
    expect(sel(b)).toEqual([8, 8])
  })

  it('leaves the caret alone when text is inserted after it', () => {
    const { a, b } = setup(4)
    b.doc.applyAll(a.edit({ changes: { from: 5, insert: 'xyz' } }))
    expect(sel(b)).toEqual([4, 4])
  })

  it('keeps the caret before text inserted exactly at it', () => {
    const { a, b } = setup(4)
    b.doc.applyAll(a.edit({ changes: { from: 4, insert: 'xyz' } }))
    expect(sel(b)).toEqual([4, 4])
    expect(b.text).toBe('😀hexyzllo')
  })

  it('moves the caret left when text before it is deleted', () => {
    const { a, b } = setup(4)
    b.doc.applyAll(a.edit({ changes: { from: 0, to: 3 } }))
    expect(sel(b)).toEqual([1, 1])
  })

  it('puts the caret where the deleted text was when the delete covers it', () => {
    const { a, b } = setup(4)
    b.doc.applyAll(a.edit({ changes: { from: 2, to: 6 } }))
    expect(sel(b)).toEqual([2, 2])
  })

  it('grows a selection around text inserted inside it and keeps its direction', () => {
    const { a, b } = setup(6, 3)
    b.doc.applyAll(a.edit({ changes: { from: 4, insert: '😀' } }))
    expect(sel(b)).toEqual([8, 3])
    expect(b.state.sliceDoc(3, 8)).toBe('e😀ll')
  })

  it('does not grow a selection for text inserted at its edges', () => {
    const { a, b } = setup(3, 6)
    b.doc.applyAll(a.edit({ changes: { from: 3, insert: 'L' } }))
    b.doc.applyAll(a.edit({ changes: { from: 7, insert: 'R' } }))
    expect(b.text).toBe('😀hLellRo')
    expect(b.state.sliceDoc(...(sel(b) as [number, number]))).toBe('ell')
  })
})

describe('positions when the pair positions are known', () => {
  const each = (text: string, check: (index: number, offset: number) => void): void => {
    let index = 0
    for (let offset = 0; offset <= text.length; index++) {
      check(index, offset)
      offset += text.codePointAt(offset)! > 0xffff ? 2 : 1
    }
  }

  for (const raw of ['', 'héllo\nwörld\n', '中文 and \r text', 'a😀b\n😃', '😀', 'plain then 𝒳']) {
    it(`gives the same answers as a scan for ${JSON.stringify(raw)}`, () => {
      const text = toText(raw)
      const points = codePointCount(raw)
      const pairs = PairIndex.of(raw)
      each(raw, (index, offset) => {
        expect(offsetOfCodePoint(text, index, pairs)).toBe(offset)
        expect(offsetOfCodePoint(text, index)).toBe(offset)
        expect(countCodePoints(text, 0, offset, pairs)).toBe(index)
        expect(countCodePoints(text, 0, offset)).toBe(index)
        expect(countCodePoints(text, offset, raw.length, pairs)).toBe(points - index)
      })
    })
  }

  it('refuses an index past the end, with and without a pair in the text', () => {
    expect(() => offsetOfCodePoint(toText('abc'), 4, PairIndex.of('abc'))).toThrow(RangeError)
    expect(() => offsetOfCodePoint(toText('a😀'), 3, PairIndex.of('a😀'))).toThrow(RangeError)
    expect(() => offsetOfCodePoint(toText('a😀'), 3)).toThrow(RangeError)
    expect(offsetOfCodePoint(toText('abc'), 3, PairIndex.of('abc'))).toBe(3)
    expect(offsetOfCodePoint(toText('a😀'), 2, PairIndex.of('a😀'))).toBe(3)
  })

  it('reads no text, with or without a pair in it', () => {
    const raw = '😀' + 'x'.repeat(999)
    const text = toText(raw)
    const pairs = PairIndex.of(raw)
    const reads = { iter: 0 }
    const spy = new Proxy(text, {
      get(target, key) {
        if (key === 'iter' || key === 'iterRange' || key === 'sliceString') reads.iter++
        const value = Reflect.get(target, key, target) as unknown
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
      },
    })
    expect(offsetOfCodePoint(spy, 700, pairs)).toBe(701)
    expect(countCodePoints(spy, 101, 901, pairs)).toBe(800)
    expect(reads.iter).toBe(0)
    expect(offsetOfCodePoint(spy, 700)).toBe(701)
    expect(reads.iter).toBe(1)
  })
})

describe('a bound editor', () => {
  it('places remote and local changes without scanning the text', () => {
    const p = new Peer('ann', fugueMaxIntegrate, 'hello world')
    const other = new Doc('bob')
    other.applyAll(p.doc.allOps())
    // Every scan for a position goes through one of these two.
    const iter = vi.spyOn(Text.prototype, 'iter')
    const iterRange = vi.spyOn(Text.prototype, 'iterRange')
    try {
      p.doc.applyAll(other.insert(5, ','))
      p.doc.applyAll(other.delete(0, 1))
      p.edit({ changes: { from: 3, to: 5, insert: 'xy' } })
      expect(iter).not.toHaveBeenCalled()
      expect(iterRange).not.toHaveBeenCalled()
      // The same with emoji in the text, before and after the changes.
      p.edit({ changes: { from: 0, insert: '😀' } })
      p.doc.applyAll(other.insert(0, '!'))
      p.doc.applyAll(other.insert(other.length, '😃'))
      p.edit({ changes: { from: 4, to: 6, insert: 'L😄' } })
      p.doc.applyAll([...other.delete(other.length - 1, 1), ...other.insert(3, '?')])
      expect(iter).not.toHaveBeenCalled()
      expect(iterRange).not.toHaveBeenCalled()
    } finally {
      iter.mockRestore()
      iterRange.mockRestore()
    }
    expect(p.text).toBe('😀!eL😄?xy world')
    p.expectInStep('after the spied edits')
  })
})

describe('two editors', () => {
  const ALPHABET = ['a', 'b', 'c', ' ', '\n', 'é', '😀', '😃', '𝒳', 'hello', 'a😀b', '\r\n', '\ud83d', '\ude00']
  // Nothing that takes two UTF-16 units, and no half that could meet another half.
  const ONE_UNIT = ['a', 'b', 'c', ' ', '\n', 'é', '中', 'hello', '\r\n']

  // 1 to 3 changes at arbitrary UTF-16 offsets, which may cut an emoji in half.
  const randomChanges = (rand: () => number, length: number, alphabet: readonly string[] = ALPHABET): Array<{ from: number; to: number; insert: string }> => {
    const cuts = Array.from({ length: 2 * (1 + randInt(rand, 3)) }, () => randInt(rand, length + 1)).sort((x, y) => x - y)
    const changes: Array<{ from: number; to: number; insert: string }> = []
    for (let i = 0; i + 1 < cuts.length; i += 2) {
      const from = cuts[i]!
      // Mostly short deletes, so the text grows.
      const to = rand() < 0.5 ? from : Math.min(cuts[i + 1]!, from + 1 + randInt(rand, 3))
      let insert = ''
      if (from === to || rand() < 0.6) for (let n = 1 + randInt(rand, 2); n > 0; n--) insert += pick(rand, alphabet)
      const last = changes[changes.length - 1]
      // Changes in one transaction must not overlap.
      if (last !== undefined && from <= last.to) continue
      changes.push({ from, to, insert })
    }
    return changes
  }

  for (const integrate of [rgaIntegrate, fugueMaxIntegrate]) {
    it(`stay equal to their documents and to each other under random edits (${integrate.algorithm})`, () => {
      let multiRange = 0
      let astral = 0
      for (let seed = 0; seed < 40; seed++) {
        const rand = mulberry32(seed)
        const a = new Peer('ann', integrate)
        const b = new Peer('bob', integrate)
        for (let round = 0; round < 25; round++) {
          const note = `seed ${seed} round ${round}`
          // Both sides edit without seeing the other: these edits are concurrent.
          for (const peer of [a, b]) {
            for (let n = randInt(rand, 3); n > 0; n--) {
              const changes = randomChanges(rand, peer.state.doc.length)
              if (changes.length > 1) multiRange++
              peer.edit({ changes })
              peer.expectInStep(note)
            }
          }
          exchange(rand, a, b, note)
          exchange(rand, b, a, note)
          expect(a.doc.pendingCount + b.doc.pendingCount, note).toBe(0)
          expect(a.text, note).toBe(b.text)
          if (/[\ud800-\udbff]/.test(a.text)) astral++
        }
      }
      // The run must have exercised what it claims to.
      expect(multiRange).toBeGreaterThan(200)
      expect(astral).toBeGreaterThan(200)
    })

    it(`show the same text and selection whether a round of ops arrives in one call or op by op (${integrate.algorithm})`, () => {
      let placed = 0
      let batches = 0
      for (let seed = 0; seed < 40; seed++) {
        const rand = mulberry32(2000 + seed)
        const writer = new Peer('ann', integrate)
        const inOne = new Peer('bob', integrate)
        const byOp = new Peer('cat', integrate)
        for (let round = 0; round < 25; round++) {
          const note = `seed ${seed} round ${round}`
          for (let n = 1 + randInt(rand, 4); n > 0; n--) writer.edit({ changes: randomChanges(rand, writer.state.doc.length) })
          const ops = writer.outbox
          writer.outbox = []
          const before = inOne.remote.length
          inOne.doc.applyAll(ops)
          for (const op of ops) byOp.doc.apply(op)
          expect(inOne.remote.length - before, note).toBeLessThanOrEqual(1)
          if (ops.length > 1) batches++
          if (inOne.remote.at(-1)?.selection !== undefined) placed++
          inOne.expectInStep(note)
          expect(inOne.text, note).toBe(byOp.text)
          expect(inOne.state.selection.toJSON(), note).toEqual(byOp.state.selection.toJSON())
          // One to three carets or selections, the same in both, for the next round to move.
          const at = (): number => randInt(rand, inOne.state.doc.length + 1)
          const ranges = Array.from({ length: 1 + randInt(rand, 3) }, () => (rand() < 0.5 ? EditorSelection.cursor(at()) : EditorSelection.range(at(), at())))
          const selection = EditorSelection.create(ranges, 0)
          inOne.edit({ selection })
          byOp.edit({ selection })
        }
      }
      // The run must have exercised what it claims to.
      expect(batches).toBeGreaterThan(800)
      expect(placed).toBeGreaterThan(0)
    })

    // Every position here takes the path that reads no text.
    it(`stay equal when no character takes two units (${integrate.algorithm})`, () => {
      for (let seed = 0; seed < 20; seed++) {
        const rand = mulberry32(1000 + seed)
        const a = new Peer('ann', integrate)
        const b = new Peer('bob', integrate)
        for (let round = 0; round < 25; round++) {
          const note = `seed ${seed} round ${round}`
          for (const peer of [a, b]) {
            for (let n = randInt(rand, 3); n > 0; n--) {
              peer.edit({ changes: randomChanges(rand, peer.state.doc.length, ONE_UNIT) })
              peer.expectInStep(note)
            }
          }
          exchange(rand, a, b, note)
          exchange(rand, b, a, note)
          expect(a.text, note).toBe(b.text)
          expect(a.text.length, note).toBe(a.doc.length)
        }
      }
    })
  }
})

describe('a read only editor', () => {
  const make = (text: string) => {
    const doc = new Doc('ann')
    if (text !== '') doc.insert(0, text)
    let state = EditorState.create({ doc: toText(doc.text()), extensions: [bindingExtension] })
    const sent: Op[] = []
    const binding = bindDoc(doc, {
      state: () => state,
      dispatch: (spec) => {
        const tr = state.update(spec)
        state = tr.state
        binding.handle(tr)
      },
    })
    const edit = (spec: TransactionSpec): void => {
      const tr = state.update(spec)
      state = tr.state
      sent.push(...binding.handle(tr))
    }
    return { doc, sent, edit, text: () => state.doc.toString(), state: () => state }
  }

  it('is not read only unless told so', () => {
    const p = make('abc')
    expect(p.state().readOnly).toBe(false)
    p.edit({ changes: { from: 3, insert: 'd' } })
    expect(p.text()).toBe('abcd')
    expect(p.doc.text()).toBe('abcd')
  })

  it('drops every local change of the text, and makes no op for it', () => {
    const p = make('abc')
    p.edit({ effects: setReadOnly(true) })
    expect(p.state().readOnly).toBe(true)
    p.edit({ changes: { from: 3, insert: 'd' } })
    p.edit({ changes: { from: 0, to: 2 } })
    p.edit({ changes: { from: 0, to: 3, insert: 'x' }, userEvent: 'input.paste' })
    expect(p.text()).toBe('abc')
    expect(p.doc.text()).toBe('abc')
    expect(p.sent).toEqual([])
  })

  it('still lets the selection move, and still shows what the others write', () => {
    const p = make('abc')
    const other = new Doc('bob')
    other.applyAll(p.doc.allOps())
    p.edit({ effects: setReadOnly(true) })
    p.edit({ selection: { anchor: 1, head: 3 } })
    expect(p.state().selection.main).toMatchObject({ anchor: 1, head: 3 })
    p.doc.applyAll(other.insert(3, '!'))
    p.doc.applyAll(other.delete(0, 1))
    expect(p.text()).toBe('bc!')
    expect(p.doc.text()).toBe('bc!')
  })

  it('takes edits again once it is switched back', () => {
    const p = make('abc')
    p.edit({ effects: setReadOnly(true) })
    p.edit({ effects: setReadOnly(false) })
    expect(p.state().readOnly).toBe(false)
    p.edit({ changes: { from: 3, insert: 'd' } })
    expect(p.text()).toBe('abcd')
    expect(p.doc.text()).toBe('abcd')
    expect(p.sent).toHaveLength(1)
  })
})

describe('loading a snapshot', () => {
  it('replaces the editor text with the snapshot text and sends nothing back', () => {
    const source = new Doc('ann')
    source.insert(0, 'hi 😀\nthere')
    source.delete(0, 1)
    const p = new Peer('bob')
    p.doc.loadSnapshot(source.snapshot())
    expect(p.text).toBe('i 😀\nthere')
    expect(p.doc.allOps()).toEqual([])
    p.edit({ changes: { from: 0, insert: 'H' } })
    expect(p.doc.text()).toBe('Hi 😀\nthere')
  })
})

describe('a large paste', () => {
  it('goes into the document in one transaction of 200,000 characters', () => {
    const doc = new Doc('ann')
    doc.insert(0, 'ab')
    let state = EditorState.create({ doc: toText(doc.text()), extensions: [bindingExtension] })
    const binding = bindDoc(doc, { state: () => state, dispatch: () => expect.unreachable('nothing remote happens here') })
    const tr = state.update({ changes: { from: 1, insert: 'x'.repeat(200_000) } })
    state = tr.state
    expect(binding.handle(tr)).toHaveLength(200_000)
    expect(doc.length).toBe(200_002)
    expect(state.doc.toString()).toBe(doc.text())
  })
})
