import { describe, expect, it } from 'vitest'
import { Doc, RunList, assertRunShape, opsOfRun, packOps, runLength } from '../src/index.ts'
import type { Op, OpRun, Version } from '../src/index.ts'
import { replicas } from './histories.ts'

const SEEDS = Array.from({ length: 150 }, (_, n) => n + 1)
const unpack = (runs: Iterable<OpRun>): Op[] => [...runs].flatMap((run) => [...opsOfRun(run)])
/** A version holds, per agent, how many of its ops are held. What `opsSince` meant when the history was one object per op: every applied op the version does not hold, in the order applied. */
const missing = (applied: readonly Op[], version: Version): Op[] => applied.filter((op) => op.id.seq >= (version[op.id.agent] ?? 0))

describe('RunList', () => {
  it('packs ops pushed one at a time exactly as packOps packs them in one go', () => {
    for (const seed of SEEDS) {
      for (const { applied } of replicas(seed)) {
        const list = new RunList()
        applied.forEach((op, n) => {
          list.push(op)
          expect(list.ops).toBe(n + 1)
        })
        expect([...list]).toEqual(packOps(applied))
      }
    }
  })

  it('hands out runs that never change later, the open one included', () => {
    let grown = 0
    for (const seed of SEEDS.slice(0, 40)) {
      for (const { applied } of replicas(seed)) {
        const list = new RunList()
        const seen: Array<{ runs: OpRun[]; copy: string; ops: number }> = []
        for (const op of applied) {
          list.push(op)
          const runs = [...list]
          seen.push({ runs, copy: JSON.stringify(runs), ops: list.ops })
        }
        seen.forEach(({ runs, copy, ops }, n) => {
          expect(JSON.stringify(runs)).toBe(copy)
          expect(unpack(runs)).toEqual(applied.slice(0, ops))
          if (n > 0 && runs.length === seen[n - 1]!.runs.length) grown++
        })
      }
    }
    // Most pushes must have made the last run longer, or the check above saw only closed runs.
    expect(grown).toBeGreaterThan(1000)
  })

  it('reads the same while ops are pushed during the walk', () => {
    const doc = new Doc('ann')
    const ops = [...doc.insert(0, 'ab'), ...doc.delete(0), ...doc.insert(0, 'cd')]
    const list = new RunList()
    for (const op of ops.slice(0, 3)) list.push(op)
    const walked: OpRun[] = []
    for (const run of list) {
      walked.push(run)
      if (walked.length === 1) for (const op of ops.slice(3)) list.push(op)
    }
    expect(walked).toEqual(packOps(ops.slice(0, 3)))
    expect([...list]).toEqual(packOps(ops))
  })

  it('from(n) gives the ops from number n on, and cuts the run n falls inside', () => {
    let cut = 0
    for (const seed of SEEDS.slice(0, 60)) {
      for (const { applied } of replicas(seed)) {
        const list = new RunList()
        for (const op of applied) list.push(op)
        const all = [...list]
        for (let n = 0; n <= applied.length; n++) {
          const runs = [...list.from(n)]
          for (const run of runs) assertRunShape(run)
          expect(unpack(runs), `seed ${seed}, from ${n}`).toEqual(applied.slice(n))
          // Only the first run may differ from the runs of the whole list: it is the rest of a run that was cut.
          expect(runs.slice(1)).toEqual(all.slice(all.length - runs.length + 1))
          if (runs.length > 0 && JSON.stringify(runs[0]) !== JSON.stringify(all[all.length - runs.length])) cut++
        }
      }
    }
    expect(cut).toBeGreaterThan(1000)
  })

  it('from(n) reads the same while the list grows, and refuses a number that is not there', () => {
    const doc = new Doc('ann')
    const ops = [...doc.insert(0, 'abcd'), ...doc.delete(1, 2)]
    const list = new RunList()
    for (const op of ops.slice(0, 3)) list.push(op)
    // Inside the open run.
    expect([...list.from(1)]).toEqual(packOps(ops.slice(1, 3)))
    expect([...list.from(3)]).toEqual([])
    const walk = list.from(2)
    for (const op of ops.slice(3)) list.push(op)
    expect([...walk]).toEqual(packOps(ops.slice(2, 3)))
    expect([...list.from(2)]).toEqual(packOps(ops.slice(2)))
    expect([...list.from(ops.length)]).toEqual([])
    for (const n of [-1, 0.5, ops.length + 1, Number.NaN]) expect(() => [...list.from(n)], String(n)).toThrow(RangeError)
  })

  it('is empty before the first op', () => {
    const list = new RunList()
    expect(list.ops).toBe(0)
    expect([...list]).toEqual([])
  })
})

describe("a document's history as runs", () => {
  it('gives back every op it applied, field by field and in the order applied', () => {
    for (const seed of SEEDS) {
      for (const { doc, applied } of replicas(seed)) {
        expect(doc.allOps(), `seed ${seed}`).toEqual(applied)
        expect(doc.opCount).toBe(applied.length)
        expect(doc.opsSince({})).toEqual(applied)
      }
    }
  })

  it('opsSince gives exactly the applied ops the other side does not hold', () => {
    let partly = 0
    for (const seed of SEEDS) {
      const all = replicas(seed)
      for (const { doc, applied } of all) {
        for (const other of all) {
          const version = other.doc.version()
          const want = missing(applied, version)
          expect(doc.opsSince(version), `seed ${seed}`).toEqual(want)
          const runs = doc.runsSince(version)
          for (const run of runs) assertRunShape(run)
          expect(unpack(runs)).toEqual(want)
          // The same after the version went over the wire.
          expect(doc.runsSince(JSON.parse(JSON.stringify(version)) as Version)).toEqual(runs)
          if (want.length > 0 && want.length < applied.length) partly++
        }
      }
    }
    expect(partly).toBeGreaterThan(100)
  })

  it('runsSince cuts a run the other side holds the start of, at every place', () => {
    const ann = new Doc('ann')
    const typed = ann.insert(0, 'a😀bcd')
    const gone = [...ann.delete(4), ...ann.delete(3), ...ann.delete(2)]
    expect(ann.runsSince({})).toEqual(packOps([...typed, ...gone]))
    expect(ann.runsSince({})).toHaveLength(2)
    for (let held = 0; held <= 8; held++) {
      const version: Version = held === 0 ? {} : { ann: held }
      const rest = [...typed, ...gone].slice(held)
      const runs = ann.runsSince(version)
      expect(runs, `held ${held}`).toEqual(packOps(rest))
      expect(runs.reduce((n, run) => n + runLength(run), 0)).toBe(rest.length)
    }
    // The other side holds all of ann's ops and some ops ann never saw.
    expect(ann.runsSince({ ann: 8, bob: 3 })).toEqual([])
    expect(ann.runsSince({ bob: 3 })).toEqual(packOps([...typed, ...gone]))
  })

  it('runsSince keeps the order applied when ops of one agent were applied in two parts', () => {
    const ann = new Doc('ann')
    const bob = new Doc('bob')
    const cy = new Doc('cy')
    const first = ann.insert(0, 'ab')
    const between = bob.insert(0, 'x')
    const second = ann.insert(2, 'cd')
    cy.applyAll(first)
    cy.applyAll(between)
    cy.applyAll(second)
    // ann's four ops are one run in ann, but cy applied bob's op between them.
    expect(ann.runsSince({})).toHaveLength(1)
    expect(unpack(cy.runsSince({}))).toEqual([...first, ...between, ...second])
    expect(cy.runsSince({})).toHaveLength(3)
    // A side that holds bob's op gets ann's two parts as cy applied them, still two runs.
    expect(cy.runsSince({ bob: 1 })).toEqual([...packOps(first), ...packOps(second)])
    expect(cy.runsSince({ ann: 3 })).toEqual([...packOps(between), ...packOps(second.slice(1))])
  })

  it('refuses to serve runs from before a snapshot, as opsSince does', () => {
    const src = new Doc('ann')
    src.insert(0, 'ab')
    const loaded = new Doc('bob')
    loaded.loadSnapshot(src.snapshot())
    expect(() => loaded.runsSince({})).toThrow(/snapshot/)
    expect(loaded.runsSince(src.version())).toEqual([])
    expect(loaded.opCount).toBe(0)
    expect(loaded.allOps()).toEqual([])
    const more = loaded.insert(2, 'cd')
    expect(loaded.opCount).toBe(2)
    expect(loaded.runsSince(src.version())).toEqual(packOps(more))
  })

  it('keeps one entry for a stretch typed in one go, however long', () => {
    const doc = new Doc('ann')
    for (let n = 0; n < 5000; n++) doc.insert(n, 'x')
    expect(doc.opCount).toBe(5000)
    const runs = doc.runsSince({})
    expect(runs).toHaveLength(1)
    expect(runLength(runs[0]!)).toBe(5000)
    for (let n = 0; n < 3000; n++) doc.delete(doc.length - 1)
    expect(doc.runsSince({})).toHaveLength(2)
    expect(doc.opCount).toBe(8000)
  })

  it('hands out ops made anew: changing them changes nothing in the document', () => {
    const doc = new Doc('ann')
    doc.insert(0, 'abc')
    doc.delete(1)
    const before = JSON.stringify(doc.allOps())
    const ops = doc.allOps() as Op[]
    expect(ops).not.toBe(doc.allOps())
    for (const op of ops) {
      ;(op.id as { seq: number }).seq += 100
      ;(op.parents as unknown[]).length = 0
    }
    ops.length = 0
    expect(JSON.stringify(doc.allOps())).toBe(before)
    expect(JSON.stringify(doc.opsSince({}))).toBe(before)
    const copy = new Doc('bob')
    copy.applyAll(doc.allOps())
    expect(copy.text()).toBe('ac')
  })
})
