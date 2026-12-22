import { EditorSelection, EditorState } from '@codemirror/state'
import type { TransactionSpec } from '@codemirror/state'
import { describe, expect, it } from 'vitest'
import { Doc, mulberry32, pick, randInt } from '@dipper/core'
import type { Op } from '@dipper/core'
import { bindDoc, bindingExtension, toText } from '../src/binding.ts'
import { History } from '../src/history.ts'
import { codePointCount, codePointToUtf16 } from '../src/text/codepoints.ts'
import { bindTextarea } from '../src/textarea-binding.ts'

/** What both stand-ins offer a test: an editor bound to a `Doc`, with an undo list fed by the binding. */
interface Peer {
  readonly doc: Doc
  readonly history: History
  /** The text the editor shows. */
  text(): string
  /** Replace `count` code points at `pos` by `insert`, as the user would. Returns the ops for the other side. */
  replace(pos: number, count: number, insert: string): Op[]
}

const cmPeer = (agent: string, clock: { now: number }): Peer & { edit(spec: TransactionSpec): Op[] } => {
  const doc = new Doc(agent)
  const history = new History(doc, { now: () => clock.now })
  let state = EditorState.create({ doc: toText(''), extensions: [bindingExtension, EditorState.allowMultipleSelections.of(true)] })
  const binding = bindDoc(
    doc,
    {
      state: () => state,
      dispatch: (spec) => {
        const tr = state.update(spec)
        state = tr.state
        expect(binding.handle(tr)).toEqual([])
      },
    },
    (ops, removed) => history.record(ops, removed),
  )
  const edit = (spec: TransactionSpec): Op[] => {
    const tr = state.update(spec)
    state = tr.state
    return binding.handle(tr)
  }
  return {
    doc,
    history,
    text: () => state.doc.toString(),
    edit,
    replace: (pos, count, insert) => {
      const text = state.doc.toString()
      const from = codePointToUtf16(text, pos)
      return edit({ changes: { from, to: codePointToUtf16(text, pos + count), insert } })
    },
  }
}

const areaPeer = (agent: string, clock: { now: number }): Peer => {
  const doc = new Doc(agent)
  const history = new History(doc, { now: () => clock.now })
  const area = { value: '', start: 0, end: 0 }
  const binding = bindTextarea(
    doc,
    {
      read: () => ({ ...area }),
      write: (value, start, end) => Object.assign(area, { value, start, end }),
    },
    (ops, removed) => history.record(ops, removed),
  )
  return {
    doc,
    history,
    text: () => area.value,
    replace: (pos, count, insert) => {
      const from = codePointToUtf16(area.value, pos)
      const to = codePointToUtf16(area.value, pos + count)
      area.value = area.value.slice(0, from) + insert + area.value.slice(to)
      area.start = area.end = from + insert.length
      return binding.input()
    },
  }
}

const kinds = [
  ['CodeMirror', cmPeer],
  ['textarea', areaPeer],
] as const

describe.each(kinds)('undo and redo through the %s binding', (_name, make) => {
  it('takes back typing, a replace and a delete, and puts them back', () => {
    const clock = { now: 0 }
    const p = make('me', clock)
    const type = (text: string, pos: number): void => {
      for (const char of text) {
        clock.now += 40
        p.replace(pos++, 0, char)
      }
    }
    type('hello', 0)
    clock.now += 1000
    type(' wörld', 5)
    // A replace that takes out a character of two UTF-16 units and puts one in.
    p.replace(1, 1, '\u{1F600}')
    p.replace(0, 1, '')
    const texts = ['hello', 'hello wörld', 'h\u{1F600}llo wörld', '\u{1F600}llo wörld']
    expect(p.text()).toBe(texts[3])
    for (let i = 2; i >= 0; i--) {
      expect(p.history.undo(), `undo to "${texts[i]}"`).not.toBeNull()
      expect(p.text()).toBe(texts[i])
      expect(p.doc.text()).toBe(texts[i])
    }
    p.history.undo()
    expect(p.text()).toBe('')
    expect(p.history.undo()).toBeNull()
    for (const text of texts) {
      expect(p.history.redo(), `redo to "${text}"`).not.toBeNull()
      expect(p.text()).toBe(text)
      expect(p.doc.text()).toBe(text)
    }
    expect(p.history.redo()).toBeNull()
  })

  it('leaves alone what the other side typed in the middle', () => {
    const clock = { now: 0 }
    const a = make('ann', clock)
    const b = make('bob', clock)
    const sent: Op[] = []
    for (const [i, char] of ['a', 'b', 'c'].entries()) {
      clock.now += 40
      sent.push(...a.replace(i, 0, char))
    }
    b.doc.applyAll(sent)
    a.doc.applyAll(b.replace(1, 0, 'X'))
    expect(a.text()).toBe('aXbc')
    // The caret goes to where the last of Ann's characters was: behind the X.
    expect(a.history.undo()).toBe(1)
    expect(a.text()).toBe('X')
    expect(a.doc.text()).toBe('X')
    a.history.redo()
    expect(a.text()).toBe('aXbc')
    // Bob typed nothing he could take back on Ann's behalf.
    b.history.undo()
    expect(b.text()).toBe('abc')
  })

  it('stays in step with the document and with the other side through random edits, undos and redos', () => {
    for (let seed = 1; seed <= 40; seed++) {
      const rand = mulberry32(seed)
      const clock = { now: 0 }
      const peers = [make('ann', clock), make('bob', clock)]
      const outbox: Op[][] = [[], []]
      for (let step = 0; step < 120; step++) {
        const note = `seed ${seed} step ${step}`
        const who = randInt(rand, 2)
        const p = peers[who]!
        const roll = randInt(rand, 10)
        clock.now += pick(rand, [30, 30, 30, 700])
        if (roll < 5) {
          const length = p.doc.length
          const pos = randInt(rand, length + 1)
          const count = randInt(rand, 3) === 0 ? Math.min(length - pos, randInt(rand, 3)) : 0
          const insert = pick(rand, ['a', 'b', '\u{1F600}', 'xy', '', '\n'])
          outbox[who]!.push(...p.replace(pos, count, insert))
        } else if (roll < 8) {
          p.history.undo()
        } else if (roll < 9) {
          p.history.redo()
        } else {
          // Hand everything made so far to the other side, both ways.
          for (const from of [0, 1]) {
            const to = peers[1 - from]!
            to.doc.applyAll(peers[from]!.doc.opsSince(to.doc.version()))
          }
        }
        // Undo and redo make ops without going through `replace`, so the outbox is not the full story. The
        // document is: whatever it holds must be on screen.
        expect(p.text(), note).toBe(p.doc.text())
        expect(codePointCount(p.text()), note).toBe(p.doc.length)
      }
      for (const from of [0, 1]) {
        const to = peers[1 - from]!
        to.doc.applyAll(peers[from]!.doc.opsSince(to.doc.version()))
      }
      expect(peers[0]!.text(), `seed ${seed}`).toBe(peers[1]!.text())
      expect(peers[0]!.text(), `seed ${seed}`).toBe(peers[0]!.doc.text())
    }
  })
})

describe.each(kinds)('a document that starts over under the %s binding', (_name, make) => {
  it('shows the new text, still undoes what was typed before, and takes new typing', () => {
    const clock = { now: 0 }
    const p = make('me', clock)
    for (const [i, char] of [...'hello'].entries()) {
      clock.now += 40
      p.replace(i, 0, char)
    }
    // The relay and someone else go on while this editor is away.
    const relay = new Doc('relay')
    relay.mergeFrom(p.doc)
    const bob = new Doc('bob')
    bob.mergeFrom(relay)
    bob.insert(2, 'ö\u{1F600}')
    bob.delete(0, 1)
    relay.mergeFrom(bob)
    // Typed while away, as a step of its own.
    clock.now += 5000
    p.replace(5, 0, '!')
    expect(p.text()).toBe('hello!')

    p.doc.startOver(relay.snapshot(), [])
    expect(p.doc.text()).toBe('eö\u{1F600}llo!')
    expect(p.text()).toBe(p.doc.text())

    // The undo list names characters by ID, and each is still in the document.
    expect(p.history.undo()).not.toBeNull()
    expect(p.text()).toBe('eö\u{1F600}llo')
    expect(p.doc.text()).toBe(p.text())
    expect(p.history.redo()).not.toBeNull()
    expect(p.text()).toBe('eö\u{1F600}llo!')

    // Typing goes on, at positions of the new text, and reaches the relay.
    p.replace(0, 0, 'H')
    p.replace(3, 1, '')
    expect(p.text()).toBe('Heöllo!')
    relay.applyAll(p.doc.opsSince(relay.version()))
    expect(relay.text()).toBe(p.text())
    expect(relay.itemIds()).toEqual(p.doc.itemIds())
  })
})

describe('one CodeMirror transaction that changes several places', () => {
  it('is one step, and undo puts every place back', () => {
    const clock = { now: 0 }
    const p = cmPeer('me', clock)
    p.edit({ changes: { from: 0, insert: 'one two three' } })
    // Two selections typed over at once, as with several carets.
    p.edit({
      changes: [
        { from: 0, to: 3, insert: '1' },
        { from: 8, to: 13, insert: '3' },
      ],
      selection: EditorSelection.cursor(0),
    })
    expect(p.text()).toBe('1 two 3')
    p.history.undo()
    expect(p.text()).toBe('one two three')
    p.history.redo()
    expect(p.text()).toBe('1 two 3')
    p.history.undo()
    p.history.undo()
    expect(p.text()).toBe('')
  })
})
