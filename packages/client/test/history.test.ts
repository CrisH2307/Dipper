import { describe, expect, it } from 'vitest'
import { Doc } from '@dipper/core'
import type { Removed } from '@dipper/core'
import { History, MERGE_MS, historyInput, historyKey } from '../src/history.ts'

/** A `Doc` with a history on a clock the test moves by hand. */
const setup = (text = '') => {
  const doc = new Doc('me')
  if (text !== '') doc.insert(0, text)
  const clock = { now: 0 }
  const history = new History(doc, { now: () => clock.now })
  /** Type `chars` one key at a time, `gap` ms apart, starting at `pos`. */
  const type = (chars: string, pos = doc.length, gap = 50, composing = false): void => {
    for (const char of chars) {
      clock.now += gap
      history.record(doc.insert(pos++, char), [], composing)
    }
  }
  const remove = (pos: number, count: number, composing = false): void => {
    const removed: Removed[] = [{ anchor: doc.anchorAt(pos), text: Array.from(doc.text()).slice(pos, pos + count).join('') }]
    history.record(doc.delete(pos, count), removed, composing)
  }
  /** Delete `count` characters at `pos` and insert `insert` there, as one action. */
  const replace = (pos: number, count: number, insert: string, composing = false): void => {
    const removed: Removed[] = [{ anchor: doc.anchorAt(pos), text: Array.from(doc.text()).slice(pos, pos + count).join('') }]
    history.record([...doc.delete(pos, count), ...doc.insert(pos, insert)], removed, composing)
  }
  return { doc, clock, history, type, remove, replace }
}

describe('grouping of typed characters', () => {
  it('undoes a word typed fast in one step', () => {
    const { doc, history, type } = setup()
    type('hello')
    expect(history.undo()).toBe(0)
    expect(doc.text()).toBe('')
    expect(history.undo()).toBeNull()
    expect(history.redo()).toBe(5)
    expect(doc.text()).toBe('hello')
  })

  it('starts a new step after a pause', () => {
    const { doc, clock, history, type } = setup()
    type('he')
    clock.now += 1000
    type('llo')
    history.undo()
    expect(doc.text()).toBe('he')
    history.undo()
    expect(doc.text()).toBe('')
  })

  it('counts the pause from the last key, not from the first', () => {
    const { doc, history, type } = setup()
    // 20 keys, 400 ms apart: 8 s in all, and never a pause of 500 ms.
    type('a'.repeat(20), 0, MERGE_MS - 100)
    history.undo()
    expect(doc.text()).toBe('')
  })

  it('starts a new step after the caret moved', () => {
    const { doc, history, type } = setup()
    type('he')
    history.settle()
    type('llo')
    history.undo()
    expect(doc.text()).toBe('he')
    history.undo()
    expect(doc.text()).toBe('')
  })

  it('starts a new step when the next character is typed somewhere else', () => {
    const { doc, history, type } = setup('....')
    type('ab', 4)
    type('c', 0)
    expect(doc.text()).toBe('c....ab')
    history.undo()
    expect(doc.text()).toBe('....ab')
    history.undo()
    expect(doc.text()).toBe('....')
  })

  it('keeps a paste, a delete and a replace as steps of their own', () => {
    const { doc, clock, history, type, remove, replace } = setup()
    type('ab')
    clock.now += 10
    history.record(doc.insert(2, 'PASTE'), [])
    type('c')
    remove(7, 1)
    replace(0, 2, 'X')
    expect(doc.text()).toBe('XPASTE')
    const seen: string[] = []
    while (history.undo() !== null) seen.push(doc.text())
    expect(seen).toEqual(['abPASTE', 'abPASTEc', 'abPASTE', 'ab', ''])
  })

  it('still merges when text from someone else arrives in between, and leaves that text alone', () => {
    const { doc, history, type } = setup()
    const other = new Doc('other')
    type('ab')
    other.applyAll(doc.allOps())
    doc.applyAll(other.insert(1, 'X'))
    expect(doc.text()).toBe('aXb')
    type('c', 3)
    expect(history.undo()).toBe(1)
    expect(doc.text()).toBe('X')
    history.redo()
    expect(doc.text()).toBe('aXbc')
  })

  it('clears redo when something new is typed', () => {
    const { doc, history, type } = setup()
    type('ab')
    history.undo()
    type('c')
    expect(history.redo()).toBeNull()
    expect(doc.text()).toBe('c')
  })
})

describe('text typed with an input method', () => {
  it('takes back the finished text in one step and never brings back a half typed one', () => {
    const { doc, history, type, replace } = setup('ab')
    // "n" becomes "に" while composing, between "a" and "b".
    type('n', 1, 50, true)
    replace(1, 1, 'に', true)
    history.settle()
    expect(doc.text()).toBe('aにb')
    expect(history.undo()).toBe(1)
    expect(doc.text()).toBe('ab')
    expect(history.redo()).toBe(2)
    expect(doc.text()).toBe('aにb')
    history.undo()
    expect(history.undo()).toBeNull()
  })

  it('puts back a selection the composed text replaced', () => {
    const { doc, history, replace } = setup('xy!')
    replace(0, 2, 't', true)
    replace(0, 1, 'tie', true)
    replace(0, 3, 'tiế', true)
    history.settle()
    expect(doc.text()).toBe('tiế!')
    expect(history.undo()).toBe(2)
    expect(doc.text()).toBe('xy!')
    history.redo()
    expect(doc.text()).toBe('tiế!')
  })

  it('keeps the part of a deleted run that was there before the composing started', () => {
    const { doc, history, type, remove } = setup('ab')
    type('c', 2, 50, true)
    // One delete takes "b" from before and "c" from this composition.
    remove(1, 2, true)
    history.settle()
    expect(doc.text()).toBe('a')
    history.undo()
    expect(doc.text()).toBe('ab')
  })

  it('does not merge with keys typed before or after it', () => {
    const { doc, history, type } = setup()
    type('a')
    type('に', 1, 50, true)
    type('b', 2)
    history.undo()
    expect(doc.text()).toBe('aに')
    history.undo()
    expect(doc.text()).toBe('a')
    history.undo()
    expect(doc.text()).toBe('')
  })
})

describe('where the caret goes', () => {
  it('goes to where typed text was removed', () => {
    const { history, type } = setup('0123456789')
    type('abc', 4)
    expect(history.undo()).toBe(4)
  })

  it('goes behind text that came back', () => {
    const { doc, history, remove } = setup('0123456789')
    remove(2, 3)
    expect(history.undo()).toBe(5)
    expect(doc.text()).toBe('0123456789')
    expect(history.redo()).toBe(2)
  })

  it('answers null when the step changed nothing', () => {
    const { doc, history, type } = setup()
    type('ab')
    const other = new Doc('other')
    other.applyAll(doc.allOps())
    doc.applyAll(other.delete(0, 2))
    expect(history.undo()).toBeNull()
    expect(doc.text()).toBe('')
  })
})

describe('which key or input means undo or redo', () => {
  const key = (key: string, mods: Partial<Record<'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey', boolean>> = {}, code = '') =>
    historyKey({ key, code, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...mods })

  it('reads Ctrl or Cmd with Z, Shift+Z and Y', () => {
    expect(key('z', { ctrlKey: true })).toBe('undo')
    expect(key('z', { metaKey: true })).toBe('undo')
    expect(key('Z', { ctrlKey: true, shiftKey: true })).toBe('redo')
    expect(key('Z', { metaKey: true, shiftKey: true })).toBe('redo')
    expect(key('y', { ctrlKey: true })).toBe('redo')
  })

  it('ignores the letters alone, with Alt, or with both Ctrl and Cmd', () => {
    expect(key('z')).toBeNull()
    expect(key('y')).toBeNull()
    // AltGr on Windows arrives as Ctrl+Alt and types a character.
    expect(key('z', { ctrlKey: true, altKey: true })).toBeNull()
    expect(key('z', { ctrlKey: true, metaKey: true })).toBeNull()
    expect(key('a', { ctrlKey: true })).toBeNull()
  })

  it('goes by the place of the key when the layout has no Latin letter there', () => {
    expect(key('я', { ctrlKey: true }, 'KeyZ')).toBe('undo')
    expect(key('н', { ctrlKey: true }, 'KeyY')).toBe('redo')
    // A Latin layout that puts another letter on that key keeps its own letter.
    expect(key('w', { ctrlKey: true }, 'KeyZ')).toBeNull()
  })

  it('reads the input types a menu or a gesture sends', () => {
    expect(historyInput({ inputType: 'historyUndo' })).toBe('undo')
    expect(historyInput({ inputType: 'historyRedo' })).toBe('redo')
    expect(historyInput({ inputType: 'insertText' })).toBeNull()
    expect(historyInput({})).toBeNull()
  })
})

describe('a history that is locked, for a page that may only read', () => {
  it('takes nothing back and brings nothing back while locked, and works again after', () => {
    const { doc, history, type } = setup()
    type('abc')
    history.settle()
    history.lock(true)
    expect(history.undo()).toBeNull()
    expect(doc.text()).toBe('abc')
    history.lock(false)
    expect(history.undo()).toBe(0)
    expect(doc.text()).toBe('')
    history.lock(true)
    expect(history.redo()).toBeNull()
    expect(doc.text()).toBe('')
    history.lock(false)
    expect(history.redo()).toBe(3)
    expect(doc.text()).toBe('abc')
  })
})
