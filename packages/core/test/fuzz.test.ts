import { describe, expect, it } from 'vitest'
import { brokenIntegrates } from '../fuzz/broken.ts'
import { SimNetwork, check, fugueMaxIntegrate, generate, rgaIntegrate, shrink } from '../src/index.ts'

describe('fuzz runs', () => {
  it('generates the same run for the same seed', () => {
    expect(generate(7)).toEqual(generate(7))
    expect(generate(7).events).not.toEqual(generate(8).events)
  })

  it('exercises every kind of step', () => {
    const kinds = new Set<string>()
    for (let seed = 0; seed < 20; seed++) for (const e of generate(seed).events) kinds.add(e.t)
    expect([...kinds].sort()).toEqual(['cut', 'del', 'deliver', 'dup', 'heal', 'ins'])
  })

  for (const integrate of [rgaIntegrate, fugueMaxIntegrate]) {
    it(`converges on 300 seeds with ${integrate.algorithm}`, () => {
      for (let seed = 0; seed < 300; seed++) {
        const run = generate(seed, { integrate })
        const verdict = check(run.replicas, run.events, { integrate })
        expect(verdict, `seed ${seed}: ${verdict.reason}`).toMatchObject({ ok: true })
      }
    })
  }

  it('replays a recorded run to the same texts', () => {
    const run = generate(42)
    expect(check(run.replicas, run.events).texts).toEqual(check(run.replicas, run.events).texts)
  })
})

// The fuzzer is only worth trusting if it fails when the ordering is wrong.
describe('fuzzer catches planted bugs', () => {
  for (const [name, integrate] of Object.entries(brokenIntegrates)) {
    it(`fails within 50 seeds for ${name}`, () => {
      let failing = -1
      for (let seed = 0; seed < 50 && failing === -1; seed++) {
        const run = generate(seed, { integrate })
        if (!check(run.replicas, run.events, { integrate }).ok) failing = seed
      }
      expect(failing).toBeGreaterThanOrEqual(0)
    })
  }
})

describe('shrink', () => {
  const integrate = brokenIntegrates['broken-tombstone-blind']!
  const run = generate(0, { integrate })
  const small = shrink(run.replicas, run.events, { integrate })

  it('returns a shorter run that still fails', () => {
    expect(check(run.replicas, run.events, { integrate }).ok).toBe(false)
    expect(small.length).toBeLessThan(run.events.length)
    expect(small.length).toBeLessThanOrEqual(6)
    expect(check(run.replicas, small, { integrate }).ok).toBe(false)
  })

  it('returns a run from which no single step can be removed', () => {
    for (let i = 0; i < small.length; i++) {
      const without = [...small.slice(0, i), ...small.slice(i + 1)]
      expect(check(run.replicas, without, { integrate }).ok).toBe(true)
    }
  })

  it('returns a run that converges under the real orderings', () => {
    expect(check(run.replicas, small, { integrate: rgaIntegrate }).ok).toBe(true)
    expect(check(run.replicas, small, { integrate: fugueMaxIntegrate }).ok).toBe(true)
  })
})

describe('simulated network', () => {
  it('loses messages sent over a cut link and recovers them on heal', () => {
    const net = new SimNetwork({ replicas: 2 })
    net.step({ t: 'cut', a: 0, b: 1 })
    net.step({ t: 'ins', r: 0, pos: 0, text: 'hi' })
    expect(net.inFlight()).toBe(0)
    net.step({ t: 'heal', a: 0, b: 1 })
    expect(net.queue(0, 1)).toHaveLength(2)
    net.settle()
    expect(net.docs[1]!.text()).toBe('hi')
  })

  it('skips steps that no longer make sense instead of throwing', () => {
    const net = new SimNetwork({ replicas: 2 })
    expect(net.step({ t: 'deliver', from: 0, to: 1, op: 'ann:9' })).toBe(false)
    expect(net.step({ t: 'del', r: 0, pos: 3, len: 1 })).toBe(false)
    expect(net.step({ t: 'heal', a: 0, b: 1 })).toBe(false)
    expect(net.step({ t: 'ins', r: 0, pos: 99, text: 'a' })).toBe(true)
    expect(net.log).toHaveLength(1)
  })

  it('delivers a duplicate without changing the result', () => {
    const net = new SimNetwork({ replicas: 2 })
    net.step({ t: 'ins', r: 0, pos: 0, text: 'a' })
    net.step({ t: 'dup', from: 0, to: 1, op: 'ann:0' })
    net.step({ t: 'deliver', from: 0, to: 1, op: 'ann:0' })
    expect(net.docs[1]!.text()).toBe('a')
    expect(net.docs[1]!.itemIds()).toHaveLength(1)
  })
})
