import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { Doc, fugueMaxIntegrate, rgaIntegrate, sameIds } from '../src/index.ts'
import type { Integrate, Op } from '../src/index.ts'

const AGENTS = ['ann', 'bob', 'cat'] as const

type Edit = { replica: number; insert: boolean; at: number; text: string }

const editArb: fc.Arbitrary<Edit> = fc.record({
  replica: fc.integer({ min: 0, max: AGENTS.length - 1 }),
  insert: fc.boolean(),
  at: fc.nat(),
  text: fc.string({ unit: fc.constantFrom('a', 'b', 'c', 'x', 'y', 'é', '😀'), minLength: 1, maxLength: 3 }),
})

/** Each replica edits locally and sometimes syncs with another one. Returns every op made. */
const run = (integrate: Integrate, edits: Edit[], syncs: boolean[]): { docs: Doc[]; ops: Op[] } => {
  const docs = AGENTS.map((a) => new Doc(a, { integrate }))
  const ops: Op[] = []
  edits.forEach((e, i) => {
    const d = docs[e.replica]!
    if (e.insert || d.length === 0) ops.push(...d.insert(e.at % (d.length + 1), e.text))
    else ops.push(...d.delete(e.at % d.length, 1))
    if (syncs[i]) docs[(e.replica + 1) % docs.length]!.mergeFrom(d)
  })
  return { docs, ops }
}

const RUNS = 300

// Every property must hold for every ordering.
for (const integrate of [rgaIntegrate, fugueMaxIntegrate]) {
  describe(`properties (${integrate.algorithm})`, () => {
    it('applying an op twice is a no-op', () => {
      fc.assert(
        fc.property(fc.array(editArb, { maxLength: 30 }), fc.array(fc.boolean(), { maxLength: 30 }), (edits, syncs) => {
          const { ops } = run(integrate, edits, syncs)
          const once = new Doc('zed', { integrate })
          once.applyAll(ops)
          const twice = new Doc('zed', { integrate })
          twice.applyAll(ops)
          twice.applyAll(ops)
          expect(twice.text()).toBe(once.text())
          expect(sameIds(twice.itemIds(), once.itemIds())).toBe(true)
        }),
        { numRuns: RUNS },
      )
    })

    it('any delivery order of the same ops converges', () => {
      fc.assert(
        fc.property(
          fc.array(editArb, { maxLength: 30 }),
          fc.array(fc.boolean(), { maxLength: 30 }),
          fc.infiniteStream(fc.nat()),
          (edits, syncs, stream) => {
            const { docs, ops } = run(integrate, edits, syncs)
            for (const d of docs) for (const other of docs) d.mergeFrom(other)
            // A fresh replica receives the same ops shuffled, buffering whatever is early.
            const shuffled = [...ops]
            const it = stream[Symbol.iterator]()
            for (let i = shuffled.length - 1; i > 0; i--) {
              const j = it.next().value! % (i + 1)
              ;[shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!]
            }
            const late = new Doc('zed', { integrate })
            late.applyAll(shuffled)
            expect(late.pendingCount).toBe(0)
            for (const d of docs) {
              expect(d.text()).toBe(late.text())
              expect(sameIds(d.itemIds(), late.itemIds())).toBe(true)
            }
          },
        ),
        { numRuns: RUNS },
      )
    })

    it('concurrent ops commute', () => {
      fc.assert(
        fc.property(fc.array(editArb, { maxLength: 20 }), fc.array(editArb, { maxLength: 20 }), (left, right) => {
          const base = new Doc('ann', { integrate })
          base.insert(0, 'base')
          const a = new Doc('bob', { integrate })
          const b = new Doc('cat', { integrate })
          a.mergeFrom(base)
          b.mergeFrom(base)
          const apply = (d: Doc, es: Edit[]): Op[] =>
            es.flatMap((e): Op[] =>
              e.insert || d.length === 0 ? d.insert(e.at % (d.length + 1), e.text) : d.delete(e.at % d.length, 1),
            )
          const opsA = apply(a, left)
          const opsB = apply(b, right)
          const ab = new Doc('zed', { integrate })
          ab.mergeFrom(base)
          ab.applyAll([...opsA, ...opsB])
          const ba = new Doc('zed', { integrate })
          ba.mergeFrom(base)
          ba.applyAll([...opsB, ...opsA])
          expect(ab.text()).toBe(ba.text())
          expect(sameIds(ab.itemIds(), ba.itemIds())).toBe(true)
        }),
        { numRuns: RUNS },
      )
    })
  })
}
