import { describe, expect, it } from 'vitest'
import { TitleBox, tabTitle } from '../src/title.ts'

const harness = (live = true) => {
  const sent: string[] = []
  const state = { live }
  const box = new TitleBox((title) => {
    if (!state.live) return false
    sent.push(title)
    return true
  })
  return { box, sent, state }
}

describe('title box', () => {
  it('shows what the relay says, and an empty field for a document with no title', () => {
    const { box } = harness()
    expect(box.title).toBeNull()
    expect(box.receive(null, '', false)).toBe('')
    expect(box.receive('Kế hoạch', '', false)).toBe('Kế hoạch')
    expect(box.title).toBe('Kế hoạch')
  })

  it('sends a typed title once, trimmed, and shows it', () => {
    const { box, sent } = harness()
    box.receive(null, '', false)
    expect(box.commit('  Plan  ')).toBe('Plan')
    expect(sent).toEqual(['Plan'])
    // The relay answers with the same title: nothing more is sent when the field is left again.
    expect(box.receive('Plan', 'Plan', false)).toBe('Plan')
    expect(box.commit('Plan')).toBe('Plan')
    expect(box.commit(' Plan ')).toBe('Plan')
    expect(sent).toEqual(['Plan'])
  })

  it('goes back to the title the document has when what was typed cannot be a title', () => {
    const { box, sent } = harness()
    box.receive('Plan', '', false)
    for (const typed of ['', '   ', 'x'.repeat(201), 'two\nlines']) expect(box.commit(typed), JSON.stringify(typed)).toBe('Plan')
    expect(sent).toEqual([])
    const fresh = harness()
    expect(fresh.box.commit('   ')).toBe('')
  })

  it('goes back to the title the document has when the rename could not be sent', () => {
    const { box, sent } = harness(false)
    box.receive('Plan', '', false)
    expect(box.commit('New name')).toBe('Plan')
    expect(sent).toEqual([])
  })

  it('leaves the field alone when another tab renames while this person is typing in it', () => {
    const { box, sent } = harness()
    box.receive('Plan', '', false)
    // Focused, and the field still holds the old title: nothing typed yet, so the new title is shown.
    expect(box.receive('Plan B', 'Plan', true)).toBe('Plan B')
    // Focused with something typed: the field is not touched, but the title is known.
    expect(box.receive('Plan C', 'My own na', true)).toBeNull()
    expect(box.title).toBe('Plan C')
    // What they typed is sent when they leave the field: the last rename to reach the relay wins.
    expect(box.commit('My own name')).toBe('My own name')
    expect(sent).toEqual(['My own name'])
  })

  it('names the tab after the title, or Untitled', () => {
    expect(tabTitle('Kế hoạch')).toBe('Dipper: Kế hoạch')
    expect(tabTitle(null)).toBe('Dipper: Untitled')
  })
})
