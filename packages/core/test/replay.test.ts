import { describe, expect, it } from 'vitest'
import { SimNetwork, check, fugueMaxIntegrate, generate, idKey, replay, rgaIntegrate } from '../src/index.ts'

describe('replay', () => {
  for (const integrate of [rgaIntegrate, fugueMaxIntegrate]) {
    it(`ends with the texts check reports on 200 seeds (${integrate.algorithm})`, () => {
      for (let seed = 0; seed < 200; seed++) {
        const run = generate(seed, { integrate })
        const verdict = check(run.replicas, run.events, { integrate })
        const { agents, frames } = replay(run.replicas, run.events, { integrate })
        expect(verdict.ok, `seed ${seed}`).toBe(true)
        expect(agents).toHaveLength(run.replicas)
        expect(frames).toHaveLength(run.events.length + 2)
        const last = frames[frames.length - 1]!
        expect(last.kind).toBe('settle')
        expect(last.texts, `seed ${seed}`).toEqual(verdict.texts)
        expect(last.buffered.every((n) => n === 0)).toBe(true)
        expect(new Set(last.applied).size).toBe(1)
        expect(last.queues.flat(2)).toEqual([])
        expect(last.up.flat().every(Boolean)).toBe(true)
      }
    })
  }

  it('shows the network after every step', () => {
    const run = generate(7)
    const { frames } = replay(run.replicas, run.events)
    const net = new SimNetwork({ replicas: run.replicas })
    expect(frames[0]).toMatchObject({ kind: 'start', event: null, texts: net.docs.map(() => '') })
    run.events.forEach((e, i) => {
      net.step(e)
      const frame = frames[i + 1]!
      expect(frame).toMatchObject({ kind: 'step', event: e, skipped: false })
      expect(frame.texts).toEqual(net.docs.map((d) => d.text()))
      expect(frame.buffered).toEqual(net.docs.map((d) => d.pendingCount))
      expect(frame.applied).toEqual(net.docs.map((d) => d.allOps().length))
      for (let from = 0; from < run.replicas; from++) {
        for (let to = 0; to < run.replicas; to++) {
          expect(frame.queues[from]![to]!.map((op) => idKey(op.id))).toEqual(net.queue(from, to).map((op) => idKey(op.id)))
          expect(frame.up[from]![to]).toBe(net.isUp(from, to))
        }
      }
    })
  })

  it('keeps each frame as it was when later steps run', () => {
    const { agents, frames } = replay(2, [
      { t: 'ins', r: 0, pos: 0, text: 'hi' },
      { t: 'cut', a: 0, b: 1 },
      { t: 'ins', r: 1, pos: 0, text: 'x' },
      { t: 'deliver', from: 0, to: 1, op: 'ann:1' },
      { t: 'deliver', from: 0, to: 1, op: 'ann:0' },
    ])
    expect(agents).toEqual(['ann', 'bob'])
    expect(frames.map((f) => f.texts)).toEqual([
      ['', ''],
      ['hi', ''],
      ['hi', ''],
      ['hi', 'x'],
      ['hi', 'x'],
      ['hi', 'hix'],
      ['hix', 'hix'],
    ])
    expect(frames.map((f) => f.queues[0]![1]!.length)).toEqual([0, 2, 2, 2, 1, 0, 0])
    // The op that arrived before the one it follows waits in the buffer.
    expect(frames.map((f) => f.buffered[1])).toEqual([0, 0, 0, 0, 1, 0, 0])
    expect(frames.map((f) => f.applied[1])).toEqual([0, 0, 0, 1, 1, 3, 3])
    expect(frames.map((f) => f.applied[0])).toEqual([0, 2, 2, 2, 2, 2, 3])
    expect(frames.map((f) => f.up[0]![1])).toEqual([true, true, false, false, false, false, true])
    // Sent over the cut link, so lost until the settle heals it.
    expect(frames[3]!.queues[1]![0]).toEqual([])
  })

  it('marks a step that was skipped', () => {
    const { frames } = replay(2, [{ t: 'deliver', from: 0, to: 1, op: 'ann:9' }])
    expect(frames[1]).toMatchObject({ kind: 'step', skipped: true, texts: ['', ''], applied: [0, 0] })
  })
})
