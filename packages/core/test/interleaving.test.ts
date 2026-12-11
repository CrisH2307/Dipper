import { describe, expect, it } from 'vitest'
import { fugueMaxIntegrate, playScenario, rgaIntegrate, scenarioText, scenarios } from '../src/index.ts'

// Replica IDs are fixed (ann < bob) so the tie-breaks, and so the strings
// below, are deterministic.

describe('typing forward at the same spot', () => {
  it('does not interleave under RGA', () => {
    expect(scenarioText(scenarios.forward, rgaIntegrate)).toBe('xyzabc')
  })

  it('does not interleave under FugueMax', () => {
    expect(scenarioText(scenarios.forward, fugueMaxIntegrate)).toBe('abcxyz')
  })
})

describe('typing backward at the same spot', () => {
  it('interleaves under RGA', () => {
    const text = scenarioText(scenarios.backward, rgaIntegrate)
    expect(text).toBe('xaybzc')
    expect(['abcxyz', 'xyzabc']).not.toContain(text)
  })

  it('keeps each word whole under FugueMax', () => {
    const text = scenarioText(scenarios.backward, fugueMaxIntegrate)
    expect(['abcxyz', 'xyzabc']).toContain(text)
    expect(text).toBe('abcxyz')
  })
})

describe('A.1.8', () => {
  it('RGA puts x between a and b', () => {
    expect(scenarioText(scenarios.a18, rgaIntegrate)).toBe('axb')
  })

  it('FugueMax keeps a and b adjacent', () => {
    const text = scenarioText(scenarios.a18, fugueMaxIntegrate)
    expect(text).toContain('ab')
    expect(text).toBe('abx')
  })
})

describe('scenarios', () => {
  for (const scenario of Object.values(scenarios)) {
    for (const integrate of [rgaIntegrate, fugueMaxIntegrate]) {
      it(`${scenario.name} converges under ${integrate.algorithm} in either merge direction`, () => {
        const docs = playScenario(scenario, integrate)
        const texts = new Set(docs.map((d) => d.text()))
        expect(texts.size).toBe(1)
        expect(docs.every((d) => d.algorithm === integrate.algorithm)).toBe(true)
      })
    }
  }
})
