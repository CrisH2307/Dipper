import { describe, expect, it } from 'vitest'
import { Doc, PRESENCE_TIMEOUT_MS, fugueMaxIntegrate } from '@dipper/core'
import { Cursors, colorOf, shortName } from '../src/cursors.ts'

const pair = (): { ann: Doc; bob: Doc } => ({
  ann: new Doc('ann', { integrate: fugueMaxIntegrate }),
  bob: new Doc('bob', { integrate: fugueMaxIntegrate }),
})

describe('Cursors', () => {
  it('keeps a caret on its character while text arrives before it', () => {
    const { ann, bob } = pair()
    bob.applyAll(ann.insert(0, 'hello world'))
    const atBob = new Cursors(bob)
    atBob.receive('ann', new Cursors(ann).local(5, 5))
    expect(atBob.carets()).toEqual([{ agent: 'ann', color: colorOf('ann'), head: 5, anchor: 5 }])

    bob.insert(0, '>> ')
    expect(atBob.carets()[0]).toMatchObject({ head: 8, anchor: 8 })
    bob.insert(bob.length, '!')
    expect(atBob.carets()[0]).toMatchObject({ head: 8, anchor: 8 })
  })

  it('keeps a caret in place when its character is deleted', () => {
    const { ann, bob } = pair()
    bob.applyAll(ann.insert(0, 'abcdef'))
    const atBob = new Cursors(bob)
    atBob.receive('ann', new Cursors(ann).local(3, 3))
    bob.delete(2, 1)
    expect(atBob.carets()[0]).toMatchObject({ head: 2 })
    bob.delete(0, 2)
    expect(atBob.carets()[0]).toMatchObject({ head: 0 })
  })

  it('carries both ends of a selection, in either direction', () => {
    const { ann, bob } = pair()
    bob.applyAll(ann.insert(0, 'abcdef'))
    const atBob = new Cursors(bob)
    atBob.receive('ann', new Cursors(ann).local(1, 4))
    expect(atBob.carets()[0]).toMatchObject({ head: 1, anchor: 4 })
    atBob.receive('ann', new Cursors(ann).local(0, 0))
    expect(atBob.carets()[0]).toMatchObject({ head: 0, anchor: 0 })
  })

  it('leaves out a caret whose character has not arrived, and shows it once it has', () => {
    const { ann, bob } = pair()
    const ops = ann.insert(0, 'abc')
    const atBob = new Cursors(bob)
    atBob.receive('ann', new Cursors(ann).local(3, 3))
    expect(atBob.carets()).toEqual([])
    expect(atBob.size).toBe(1)
    expect(atBob.agents()).toEqual(['ann'])
    bob.applyAll(ops)
    expect(atBob.carets()[0]).toMatchObject({ head: 3 })
  })

  it('ignores its own echo and removes a client that left', () => {
    const { ann, bob } = pair()
    const atBob = new Cursors(bob)
    atBob.receive('bob', { head: null, anchor: null })
    expect(atBob.size).toBe(0)
    atBob.receive('ann', { head: null, anchor: null })
    expect(atBob.carets()).toHaveLength(1)
    atBob.receive('ann', null)
    expect(atBob.carets()).toEqual([])
    expect(ann.length).toBe(0)
  })

  it('drops a client that has been silent for the timeout, and keeps one that repeats itself', () => {
    const { bob } = pair()
    let now = 1_000
    const atBob = new Cursors(bob, { now: () => now })
    atBob.receive('ann', { head: null, anchor: null })
    atBob.receive('cat', { head: null, anchor: null })
    now += PRESENCE_TIMEOUT_MS - 1
    expect(atBob.expire()).toBe(false)
    atBob.receive('cat', { head: null, anchor: null })
    now += 1
    expect(atBob.expire()).toBe(true)
    expect(atBob.carets().map((c) => c.agent)).toEqual(['cat'])
    expect(atBob.expire()).toBe(false)
  })

  it('forgets everyone on clear', () => {
    const { bob } = pair()
    const atBob = new Cursors(bob)
    atBob.receive('ann', { head: null, anchor: null })
    atBob.receive('cat', { head: null, anchor: null })
    atBob.clear()
    expect(atBob.size).toBe(0)
  })

  it('clamps a selection the editor reported past the end of the document', () => {
    const { ann } = pair()
    ann.insert(0, 'ab')
    const cursors = new Cursors(ann)
    expect(cursors.local(9, -3)).toEqual({ head: { agent: 'ann', seq: 1 }, anchor: null })
    expect(cursors.local(Number.NaN, 1)).toEqual({ head: null, anchor: { agent: 'ann', seq: 0 } })
  })

  it('orders carets by agent', () => {
    const { bob } = pair()
    const atBob = new Cursors(bob)
    for (const agent of ['zed', 'ann', 'cat']) atBob.receive(agent, { head: null, anchor: null })
    expect(atBob.carets().map((c) => c.agent)).toEqual(['ann', 'cat', 'zed'])
  })
})

describe('colorOf and shortName', () => {
  it('gives the same color for the same agent and a valid hue', () => {
    expect(colorOf('a1b2c3d4e5f6')).toBe(colorOf('a1b2c3d4e5f6'))
    for (const agent of ['a', 'ann', 'a1b2c3d4e5f6', 'ffffffffffff']) {
      const hue = Number(/^hsl\((\d+) 70% 45%\)$/.exec(colorOf(agent))?.[1])
      expect(hue).toBeGreaterThanOrEqual(0)
      expect(hue).toBeLessThan(360)
    }
    expect(colorOf('ann')).not.toBe(colorOf('bob'))
  })

  it('shortens long replica IDs only', () => {
    expect(shortName('a1b2c3d4e5f6')).toBe('a1b2c3')
    expect(shortName('ann')).toBe('ann')
  })
})
