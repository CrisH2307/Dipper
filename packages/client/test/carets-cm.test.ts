import { describe, expect, it } from 'vitest'
import { EditorState } from '@codemirror/state'
import { toText } from '../src/binding.ts'
import { caretExtension, caretField, drawnCarets, placeCarets, setCarets } from '../src/carets-cm.ts'
import type { Caret } from '../src/cursors.ts'
import { PairIndex } from '../src/text/pairs.ts'

const stateOf = (text: string): EditorState => EditorState.create({ doc: toText(text), extensions: [caretExtension] })
const caret = (agent: string, head: number, anchor = head): Caret => ({ agent, color: 'hsl(10 70% 45%)', head, anchor })

describe('placeCarets', () => {
  it('turns code point positions into editor offsets', () => {
    const text = toText('a😀b\nc')
    expect(placeCarets([caret('ann', 2), caret('bob', 5, 1)], text)).toEqual([
      { agent: 'ann', color: 'hsl(10 70% 45%)', head: 3, anchor: 3 },
      { agent: 'bob', color: 'hsl(10 70% 45%)', head: 6, anchor: 1 },
    ])
  })

  it('puts a position past the end at the end', () => {
    expect(placeCarets([caret('ann', 99, 0)], toText('abc'))[0]).toMatchObject({ head: 3, anchor: 0 })
    // The same when the caller passes the pair positions and no text is scanned.
    expect(placeCarets([caret('ann', 99, 0), caret('bob', 2, 1)], toText('a😀c'), PairIndex.of('a😀c'))).toMatchObject([
      { head: 4, anchor: 0 },
      { head: 3, anchor: 1 },
    ])
  })
})

describe('caret decorations', () => {
  it('draws one caret per client and replaces them on the next effect', () => {
    let state = stateOf('hello world')
    expect(drawnCarets(state)).toEqual([])
    state = state.update({ effects: setCarets.of(placeCarets([caret('ann', 5), caret('bob', 0)], state.doc)) }).state
    expect(drawnCarets(state)).toEqual([0, 5])
    state = state.update({ effects: setCarets.of(placeCarets([caret('ann', 7)], state.doc)) }).state
    expect(drawnCarets(state)).toEqual([7])
    state = state.update({ effects: setCarets.of([]) }).state
    expect(drawnCarets(state)).toEqual([])
  })

  it('marks a selection as well as the caret', () => {
    let state = stateOf('hello world')
    state = state.update({ effects: setCarets.of(placeCarets([caret('ann', 2, 8)], state.doc)) }).state
    const ranges: Array<[number, number]> = []
    for (const cursor = state.field(caretField).iter(); cursor.value !== null; cursor.next()) ranges.push([cursor.from, cursor.to])
    expect(ranges.sort((a, b) => b[1] - a[1])).toEqual([
      [2, 8],
      [2, 2],
    ])
  })

  it('moves drawn carets through changes until they are placed again', () => {
    let state = stateOf('hello world')
    state = state.update({ effects: setCarets.of(placeCarets([caret('ann', 5)], state.doc)) }).state
    state = state.update({ changes: { from: 0, insert: '>> ' } }).state
    expect(drawnCarets(state)).toEqual([8])
    state = state.update({ changes: { from: 0, to: 4 } }).state
    expect(drawnCarets(state)).toEqual([4])
    // A caret inside deleted text is not drawn until the page places it again from the document.
    state = state.update({ changes: { from: 0, to: state.doc.length } }).state
    expect(drawnCarets(state)).toEqual([])
  })

  it('keeps a caret inside the text when an effect and a shorter text arrive together', () => {
    let state = stateOf('hello world')
    state = state.update({ changes: { from: 3, to: 11 }, effects: setCarets.of([{ agent: 'ann', color: 'red', head: 9, anchor: 6 }]) }).state
    expect(drawnCarets(state)).toEqual([3])
  })
})
