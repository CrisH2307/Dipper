import { describe, expect, it } from 'vitest'
import { Doc, check, generate, replay } from '@dipper/core'
import type { SimEvent } from '@dipper/core'
import { orderings } from '../src/orderings.ts'
import { describeStep, describeVerdict, formatOp, fuzzCommand, loadRun, nextDelivery, parseSeed, touched } from '../src/pages/lab-steps.ts'
import type { LabRun } from '../src/pages/lab-steps.ts'
import { Stepper } from '../src/pages/stepper.ts'

describe('fault lab steps', () => {
  for (const ordering of orderings) {
    it(`stepping a seed to the end gives the texts check reports (${ordering.id})`, () => {
      for (const seed of [0, 1, 7, 42, 1234, 9999, 4294967295]) {
        const lab = loadRun(seed, ordering)
        // The fuzzer's own path: generate, then check, with the same ordering.
        const run = generate(seed, { integrate: ordering.integrate })
        const verdict = check(run.replicas, run.events, { integrate: ordering.integrate })
        expect(lab.run).toEqual(run)

        const stepper = new Stepper(lab.replay.frames.length)
        let steps = 0
        while (stepper.next()) steps++
        expect(steps).toBe(run.events.length + 1)
        expect(lab.replay.frames[stepper.index]!.texts, `seed ${seed}`).toEqual(verdict.texts)
        expect(lab.verdict).toEqual(verdict)
        expect(verdict.ok).toBe(true)
        expect(describeVerdict(lab)).toMatch(/^Converged: all \d replicas/)
      }
    })
  }

  it('generates the same steps under either ordering', () => {
    // The generator only reads text lengths and queued op IDs, which no ordering changes.
    for (const seed of [0, 42, 77]) {
      expect(loadRun(seed, orderings[0]!).run.events).toEqual(loadRun(seed, orderings[1]!).run.events)
    }
  })

  it('accepts whole numbers that fit in 32 bits as seeds', () => {
    expect(parseSeed('42')).toBe(42)
    expect(parseSeed(' 0 ')).toBe(0)
    expect(parseSeed('4294967295')).toBe(4294967295)
    for (const bad of ['', 'abc', '-1', '1.5', '1e3', '4294967296', '99999999999']) expect(parseSeed(bad), bad).toBeNull()
  })

  it('gives the command that replays the run in a terminal', () => {
    expect(fuzzCommand(loadRun(42, orderings.find((o) => o.id === 'rga')!))).toBe('npm run fuzz -- --seed 42 --algorithm rga')
  })

  it('formats ops', () => {
    const doc = new Doc('ann')
    const [ins] = doc.insert(0, '😀')
    const [del] = doc.delete(0)
    expect(formatOp(ins!)).toBe('ann:0 +"😀"')
    expect(formatOp(del!)).toBe('ann:1 del ann:0')
  })

  it('describes every frame of a run without a gap', () => {
    for (const seed of [0, 3, 42]) {
      const lab = loadRun(seed, orderings[0]!)
      lab.replay.frames.forEach((frame, index) => {
        const { title, detail } = describeStep(lab, index)
        expect(title.length, `seed ${seed} step ${index}`).toBeGreaterThan(5)
        expect(detail.length).toBeGreaterThan(5)
        expect(`${title} ${detail}`).not.toMatch(/undefined|NaN|replica \d/)
        expect(frame.skipped).toBe(false)
      })
      expect(describeStep(lab, 0).title).toMatch(/^Start: \d replicas, all empty/)
      expect(describeStep(lab, lab.replay.frames.length - 1).title).toMatch(/^Settle:/)
    }
  })

  it('reads the outcome of a step off the frames around it', () => {
    // A hand-written run, so every sentence can be checked. Replica 0 is ann, 1 is bob, 2 is cat.
    const ordering = orderings[0]!
    const options = { integrate: ordering.integrate }
    const events: SimEvent[] = [
      { t: 'ins', r: 0, pos: 0, text: 'hi' },
      { t: 'deliver', from: 0, to: 1, op: 'ann:1' },
      { t: 'dup', from: 0, to: 1, op: 'ann:0' },
      { t: 'deliver', from: 0, to: 1, op: 'ann:0' },
      { t: 'cut', a: 0, b: 2 },
      { t: 'del', r: 0, pos: 0, len: 2 },
      { t: 'heal', a: 0, b: 2 },
    ]
    const hand: LabRun = {
      seed: 0,
      ordering,
      run: { seed: 0, replicas: 3, events },
      replay: replay(3, events, options),
      verdict: check(3, events, options),
    }
    const lines = hand.replay.frames.map((_, i) => describeStep(hand, i))
    expect(lines.map((l) => l.title)).toEqual([
      'Start: 3 replicas, all empty, every link up.',
      'ann inserts "hi" at index 0.',
      'Deliver ann:1 from ann to bob.',
      'Deliver a copy of ann:0 from ann to bob. The original stays queued.',
      'Deliver ann:0 from ann to bob.',
      'Cut the link between ann and cat.',
      'ann deletes 2 characters at index 0.',
      'Heal the link between ann and cat.',
      'Settle: heal every link, run the handshake on every pair, deliver everything.',
    ])
    expect(lines.map((l) => l.detail).slice(1, 8)).toEqual([
      '2 ops, one per character, queued for bob and cat.',
      'bob cannot apply it yet: an op it depends on has not arrived. It waits in the buffer.',
      'bob applies it, and 1 op from its buffer that waited for it.',
      'bob has this op already and ignores the copy.',
      'Edits made from now on are not sent over it. Messages already queued on it can still arrive.',
      '2 ops, one per character, queued for bob, and lost on the cut link to cat until a heal resends.',
      'Handshake: each side compares version vectors and queues what the other lacks. 4 ops for cat, 0 ops for ann.',
    ])
    expect(touched(hand.replay.frames[2]!)).toEqual({ replicas: [1], link: [0, 1] })
    expect(touched(hand.replay.frames[5]!)).toEqual({ replicas: [], link: [0, 2] })
    expect(touched(hand.replay.frames[6]!)).toEqual({ replicas: [0], link: null })
    expect(touched(hand.replay.frames[0]!)).toEqual({ replicas: [], link: null })
    expect(nextDelivery(hand, 1, 0, 1)).toBe('ann:1')
    expect(nextDelivery(hand, 1, 0, 2)).toBeNull()
    expect(nextDelivery(hand, 4, 0, 1)).toBeNull()
  })

  it('reports a run that does not converge with the reason from the checker', () => {
    const lab = loadRun(1, orderings[0]!)
    expect(describeVerdict({ ...lab, verdict: { ok: false, reason: 'bob text differs from ann', texts: [] } })).toBe(
      'Did not converge: bob text differs from ann.',
    )
  })
})
