import { describe, expect, it } from 'vitest'
import { Doc, mulberry32, randInt } from '@dipper/core'
import type { Op } from '@dipper/core'
import { HELD_RUN_OPS, HeldOps } from '../src/store/held.ts'

/** Ops of two writers: typing, Backspace, a selection deleted, and merges, so that runs of every kind and length come up. */
const someOps = (seed: number, steps = 120): Op[] => {
  const rand = mulberry32(seed)
  const ann = new Doc('ann')
  const bob = new Doc('bob')
  const ops: Op[] = []
  for (let step = 0; step < steps; step++) {
    const doc = rand() < 0.7 ? ann : bob
    const roll = randInt(rand, 10)
    if (roll < 5 || doc.length < 4) ops.push(...doc.insert(randInt(rand, doc.length + 1), ['a', 'word ', 'x😀y', '\n'][randInt(rand, 4)]!))
    else if (roll < 7) ops.push(...doc.delete(doc.length - 1))
    else if (roll < 9) ops.push(...doc.delete(randInt(rand, doc.length - 2), 2))
    else {
      // A merge both ways. What each side takes in is already in `ops`, in an order that keeps causes first.
      ann.mergeFrom(bob)
      bob.mergeFrom(ann)
    }
  }
  return ops
}

describe('HeldOps', () => {
  it('gives back every op under its sequence number, whatever range is asked for', () => {
    for (let seed = 1; seed <= 25; seed++) {
      const ops = someOps(seed)
      const first = seed % 3 === 0 ? 0 : seed * 7
      const held = new HeldOps(first)
      expect(held.first).toBe(first)
      expect(held.size).toBe(first)
      for (const op of ops) held.push(op)
      expect(held.size).toBe(first + ops.length)
      expect(held.ops(first)).toEqual(ops)
      expect(held.entries(first)).toEqual(ops.map((op, i) => ({ seq: first + i, op })))
      const rand = mulberry32(seed)
      for (let n = 0; n < 60; n++) {
        const from = first + randInt(rand, ops.length + 1)
        const to = from + randInt(rand, ops.length + 2)
        expect(held.ops(from, to), `seed ${seed}: ${from} to ${to}`).toEqual(ops.slice(from - first, to - first))
        expect(held.entries(from)).toEqual(ops.slice(from - first).map((op, i) => ({ seq: from + i, op })))
        expect(held.opAt(from)).toEqual(ops[from - first])
      }
      expect(held.ops(held.size)).toEqual([])
      expect(held.ops(first + 3, first + 3)).toEqual([])
      expect(held.opAt(first - 1)).toBeUndefined()
      expect(held.opAt(held.size)).toBeUndefined()
    }
  })

  it('forgets the ops below a sequence number and keeps the numbers of the rest', () => {
    for (let seed = 1; seed <= 25; seed++) {
      const ops = someOps(seed)
      const rand = mulberry32(seed + 100)
      const held = new HeldOps()
      let first = 0
      let pushed = 0
      // Push some, cut, push some more, cut again: what a store does over a day.
      while (pushed < ops.length) {
        const more = Math.min(ops.length - pushed, 1 + randInt(rand, 40))
        for (const op of ops.slice(pushed, pushed + more)) held.push(op)
        pushed += more
        if (rand() < 0.5) {
          first += randInt(rand, pushed - first + 1)
          held.beginAt(first)
        }
        expect(held.first).toBe(first)
        expect(held.size).toBe(pushed)
        expect(held.ops(first), `seed ${seed}`).toEqual(ops.slice(first, pushed))
        expect(held.opAt(first - 1)).toBeUndefined()
      }
      held.beginAt(held.size)
      expect(held.ops(held.first)).toEqual([])
      expect(held.runCount).toBe(0)
    }
  })

  it('holds a stretch typed one key press at a time as one run, however it was pushed', () => {
    const doc = new Doc('ann')
    const held = new HeldOps()
    for (let n = 0; n < 2000; n++) for (const op of doc.insert(n, 'x')) held.push(op)
    expect(held.size).toBe(2000)
    expect(held.runCount).toBe(1)
    for (let n = 0; n < 500; n++) for (const op of doc.delete(doc.length - 1)) held.push(op)
    expect(held.runCount).toBe(2)
    // A cut inside the first run leaves its rest as one run.
    held.beginAt(700)
    expect(held.runCount).toBe(2)
    expect(held.ops(700)).toHaveLength(1800)
    expect(held.opAt(699)).toBeUndefined()
    expect(held.opAt(700)).toMatchObject({ kind: 'ins', id: { agent: 'ann', seq: 700 } })
  })

  it('keeps a run in memory to a bound, so that a read inside a long paste stays cheap', () => {
    const doc = new Doc('ann')
    const held = new HeldOps()
    const pasted = doc.insert(0, 'x'.repeat(10_000))
    for (const op of pasted) held.push(op)
    expect(HELD_RUN_OPS).toBe(4096)
    expect(held.runCount).toBe(3)
    expect(held.runs(0).map((run) => (run as { t: string }).t.length)).toEqual([4096, 4096, 1808])
    expect(held.ops(0)).toEqual(pasted)
    expect(held.ops(5000, 5003)).toEqual(pasted.slice(5000, 5003))
  })

  it('hands out ops made anew, so a caller cannot change what is held', () => {
    const doc = new Doc('ann')
    const held = new HeldOps()
    for (const op of doc.insert(0, 'abc')) held.push(op)
    const before = JSON.stringify(held.ops(0))
    const ops = held.ops(0)
    ;(ops[1]!.id as { seq: number }).seq = 99
    ops.length = 0
    expect(JSON.stringify(held.ops(0))).toBe(before)
  })
})
