import { describe, expect, it } from 'vitest'
import { Doc, WELCOME_PART_BYTES, welcomeParts } from '../src/index.ts'
import type { SnapshotRun } from '../src/index.ts'
import { replicas } from './histories.ts'

const bytes = (runs: readonly SnapshotRun[]): number => Buffer.byteLength(JSON.stringify(runs))

describe('the parts of a large snapshot', () => {
  it('hold every run once, in order, in parts that are never empty', () => {
    let cut = 0
    for (let seed = 1; seed <= 10; seed++) {
      for (const { doc } of replicas(seed, 80)) {
        const runs = doc.snapshot().runs
        for (const max of [1, 150, 400, 2000]) {
          const parts = welcomeParts(runs, max)
          if (parts === null) continue
          cut++
          expect(parts.length).toBeGreaterThan(1)
          for (const part of parts) expect(part.length).toBeGreaterThan(0)
          expect(parts.flat()).toEqual(runs)
        }
      }
    }
    expect(cut).toBeGreaterThan(40)
  })

  it('is null when the runs fit in one part, so the snapshot goes whole', () => {
    const doc = new Doc('ann')
    doc.insert(0, 'hello')
    expect(welcomeParts(doc.snapshot().runs)).toBeNull()
    expect(welcomeParts([])).toBeNull()
    expect(welcomeParts([], 1)).toBeNull()
    expect(welcomeParts(doc.snapshot().runs, 1)).toBeNull()
    doc.insert(2, 'XY')
    // Three runs, and a limit that every run goes over: one run a part.
    expect(welcomeParts(doc.snapshot().runs, 1)?.map((part) => part.length)).toEqual([1, 1, 1])
    expect(WELCOME_PART_BYTES).toBe(262_144)
  })

  it('makes parts of about the size asked for, for plain text', () => {
    // 400 separate words typed at the front, so 400 runs of about 130 bytes of JSON each.
    const doc = new Doc('writer')
    for (let i = 0; i < 400; i++) doc.insert(0, `word${i} `)
    const runs = doc.snapshot().runs
    expect(runs.length).toBe(400)
    const max = 4000
    const parts = welcomeParts(runs, max)!
    expect(parts.length).toBeGreaterThan(8)
    for (const part of parts.slice(0, -1)) {
      expect(bytes(part)).toBeGreaterThan(max * 0.7)
      expect(bytes(part)).toBeLessThan(max * 1.3)
    }
    expect(bytes(parts.at(-1)!)).toBeLessThan(max * 1.3)
  })

  it('counts the text of a run, so long runs make fewer runs a part', () => {
    // Ten pastes of 1,000 characters at the front: ten runs of about 1,100 bytes of JSON each.
    const doc = new Doc('writer')
    for (let i = 0; i < 10; i++) doc.insert(0, String(i).repeat(1000))
    const runs = doc.snapshot().runs
    expect(runs.length).toBe(10)
    expect(welcomeParts(runs, 2000)?.map((part) => part.length)).toEqual([2, 2, 2, 2, 2])
    // The same number of short runs fits in one part.
    const short = new Doc('writer')
    for (let i = 0; i < 10; i++) short.insert(0, String(i))
    expect(short.snapshot().runs.length).toBe(10)
    expect(welcomeParts(short.snapshot().runs, 2000)).toBeNull()
  })

  it('refuses a size that no run fits in', () => {
    for (const max of [0, -1, Number.NaN]) expect(() => welcomeParts([], max)).toThrow(RangeError)
  })
})
