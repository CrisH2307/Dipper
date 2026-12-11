import { describe, expect, it } from 'vitest'
import { fugueMaxIntegrate, rgaIntegrate, scenarioText, scenarios } from '@dipper/core'
import { compare, explain, finalChars, isMixed, scenarioKeys, textOf, verdictOf } from '../src/pages/compare-steps.ts'
import type { Comparison } from '../src/pages/compare-steps.ts'
import { Stepper } from '../src/pages/stepper.ts'

const texts = (comparison: Comparison, column: number, step: number): string[] => comparison.columns[column]!.frames[step]!.map(textOf)

describe('compare page steps', () => {
  it('A.1.8 ends as axb under RGA and abx under FugueMax', () => {
    const c = compare(scenarios.a18)
    expect(c.columns.map((column) => column.id)).toEqual(['rga', 'fuguemax'])
    // Step through the edits and the merge, the way the page buttons do.
    const stepper = new Stepper(c.steps.length)
    while (stepper.next());
    expect(stepper.index).toBe(c.steps.length - 1)
    expect(texts(c, 0, stepper.index)).toEqual(['axb', 'axb'])
    expect(texts(c, 1, stepper.index)).toEqual(['abx', 'abx'])
  })

  it('shows each replica alone until the merge', () => {
    const c = compare(scenarios.a18)
    expect(c.agents).toEqual(['ann', 'bob'])
    expect(c.steps.map((s) => s.kind)).toEqual(['start', 'edit', 'edit', 'edit', 'merge'])
    expect(c.steps.map((s) => s.replica)).toEqual([null, 0, 0, 1, null])
    for (const column of [0, 1]) {
      expect(c.steps.map((_, step) => texts(c, column, step)).slice(0, 4)).toEqual([
        ['', ''],
        ['b', ''],
        ['ab', ''],
        ['ab', 'x'],
      ])
    }
  })

  it('words every step', () => {
    expect(compare(scenarios.a18).steps.map((s) => s.label)).toEqual([
      'Start: every replica is empty.',
      'Ann inserts "b" at index 0, without seeing the others.',
      'Ann inserts "a" at index 0, without seeing the others.',
      'Bob inserts "x" at index 0, without seeing the others.',
      'Merge: every replica receives the edits of the others.',
    ])
  })

  it('ends with the text the core scenario player gives, for every scenario', () => {
    for (const key of scenarioKeys) {
      const c = compare(scenarios[key])
      const last = c.steps.length - 1
      expect(new Set(texts(c, 0, last)), key).toEqual(new Set([scenarioText(scenarios[key], rgaIntegrate)]))
      expect(new Set(texts(c, 1, last)), key).toEqual(new Set([scenarioText(scenarios[key], fugueMaxIntegrate)]))
      for (const column of c.columns) expect(column.frames).toHaveLength(c.steps.length)
    }
  })

  it('knows who typed each character', () => {
    const c = compare(scenarios.a18)
    expect(finalChars(c.columns[0]!)).toEqual([
      { ch: 'a', author: 0 },
      { ch: 'x', author: 1 },
      { ch: 'b', author: 0 },
    ])
  })

  it('marks base text as shared and still plays edits on it', () => {
    const c = compare({
      name: 'base',
      about: '',
      base: 'héy',
      edits: { ann: [{ t: 'del', pos: 1, count: 1 }], bob: [{ t: 'ins', pos: 3, text: '!' }] },
    })
    expect(texts(c, 1, 0)).toEqual(['héy', 'héy'])
    expect(texts(c, 1, c.steps.length - 1)).toEqual(['hy!', 'hy!'])
    expect(finalChars(c.columns[1]!).map((ch) => ch.author)).toEqual([-1, -1, 1])
    expect(c.steps[0]!.label).toBe('Start: every replica holds "héy".')
    expect(c.steps[1]!.label).toBe('Ann deletes 1 at index 1, without seeing the others.')
  })

  it('tells mixed text from text that stays together', () => {
    const chars = (authors: number[]): { ch: string; author: number }[] => authors.map((author) => ({ ch: '.', author }))
    expect(isMixed(chars([0, 1, 0]))).toBe(true)
    expect(isMixed(chars([1, 0, 1, 0, 1, 0]))).toBe(true)
    expect(isMixed(chars([0, 0, 1]))).toBe(false)
    expect(isMixed(chars([1, 1, 1, 0, 0, 0]))).toBe(false)
    expect(isMixed(chars([]))).toBe(false)
  })

  it('says in plain words what each scenario shows', () => {
    const a18 = compare(scenarios.a18)
    expect(verdictOf(a18.columns[0]!)).toEqual({ mixed: true, text: 'All replicas hold "axb". Letters typed by different people are mixed.' })
    expect(verdictOf(a18.columns[1]!)).toEqual({ mixed: false, text: 'All replicas hold "abx". What each person typed stays together.' })
    expect(explain(a18)).toBe(
      'Ann and Bob edit the same spot without seeing each other, then merge, and under each ordering all replicas end with the same text. ' +
        'RGA ends with "axb", where letters from different people are mixed, while FugueMax ends with "abx", where what each person typed stays together.',
    )
    expect(explain(compare(scenarios.backward))).toContain('RGA ends with "xaybzc", where letters from different people are mixed')
    expect(explain(compare(scenarios.forward))).toContain('Here neither mixes the two: RGA ends with "xyzabc" and FugueMax with "abcxyz"')
  })
})

describe('stepper', () => {
  it('moves inside its list and reports the ends', () => {
    const s = new Stepper(3)
    expect([s.index, s.atStart, s.atEnd]).toEqual([0, true, false])
    expect(s.back()).toBe(false)
    expect(s.next()).toBe(true)
    expect(s.next()).toBe(true)
    expect(s.next()).toBe(false)
    expect([s.index, s.atStart, s.atEnd]).toEqual([2, false, true])
    s.toStart()
    expect(s.index).toBe(0)
    s.toEnd()
    expect(s.index).toBe(2)
    s.go(99)
    expect(s.index).toBe(2)
    s.go(-5)
    expect(s.index).toBe(0)
    s.go(Number.NaN)
    expect(s.index).toBe(0)
    s.go(1.9)
    expect(s.index).toBe(1)
    expect(() => new Stepper(0)).toThrow(RangeError)
  })
})
