import { describe, expect, it } from 'vitest'
import { MAX_RUN_OPS, RunList, TreeStore, assertOpShape, assertRunShape, encodeRuns, isInsertRun, mulberry32, opsOfRun, packOps, randInt, runLength, splitRun, unpackRun } from '../src/index.ts'
import type { DeleteOp, Id, InsertOp, Item, Op, OpRun } from '../src/index.ts'
import { histories } from './histories.ts'

const id = (agent: string, seq: number): Id => ({ agent, seq })
const unpack = (runs: readonly OpRun[]): Op[] => runs.flatMap((run) => [...opsOfRun(run)])

/** An insert that continues `agent`'s typing: the op before it is its parent and its left origin. */
const typed = (agent: string, seq: number, content: string, extra: Partial<InsertOp> = {}): InsertOp => ({
  kind: 'ins',
  id: id(agent, seq),
  parents: seq === 0 ? [] : [id(agent, seq - 1)],
  lamport: seq + 1,
  pos: seq,
  content,
  originLeft: seq === 0 ? null : id(agent, seq - 1),
  originRight: null,
  ...extra,
})

const erased = (agent: string, seq: number, target: Id, pos: number, extra: Partial<DeleteOp> = {}): DeleteOp => ({
  kind: 'del',
  id: id(agent, seq),
  parents: [id(agent, seq - 1)],
  lamport: seq + 1,
  pos,
  target,
  ...extra,
})

const SEEDS = Array.from({ length: 200 }, (_, n) => n + 1)

describe('packOps and opsOfRun', () => {
  it('gives every op back, field by field, for random histories', () => {
    const seen = { ops: 0, runs: 0, long: 0, insert: 0, up: 0, back: 0, astral: 0 }
    for (const seed of SEEDS) {
      for (const ops of histories(seed)) {
        const runs = packOps(ops)
        for (const run of runs) assertRunShape(run)
        expect(unpack(runs)).toEqual(ops)
        expect(runs.reduce((n, run) => n + runLength(run), 0)).toBe(ops.length)
        // A run is JSON: nothing in it is lost on the wire or on disk.
        const wired = JSON.parse(JSON.stringify(runs)) as OpRun[]
        expect(wired).toEqual(runs)
        expect(unpack(wired)).toEqual(ops)
        seen.ops += ops.length
        seen.runs += runs.length
        for (const run of runs) {
          if (runLength(run) === 1) continue
          seen.long++
          if (isInsertRun(run)) {
            seen.insert++
            if (run.t.length > runLength(run)) seen.astral++
          } else if (run.back === true) seen.back++
          else seen.up++
        }
      }
    }
    // The histories must exercise every kind of run, or the test above proves little.
    expect(seen.runs).toBeLessThan(seen.ops / 2)
    for (const kind of ['insert', 'up', 'back', 'astral'] as const) expect(seen[kind], kind).toBeGreaterThan(50)
  })

  it('writes each stretch in exactly one way: packing what a run stands for gives the run', () => {
    for (const seed of SEEDS.slice(0, 50)) {
      for (const ops of histories(seed)) {
        const runs = packOps(ops)
        expect(packOps(unpack(runs))).toEqual(runs)
        for (const run of runs) expect(packOps(opsOfRun(run))).toEqual([run])
      }
    }
  })

  it('writes typed text and Backspace as the design shows them', () => {
    const hello = [...'hello'].map((ch, k) => typed('ann', 40 + k, ch, { lamport: 57 + k, pos: 12 + k }))
    const back = [0, 1, 2].map((k) => erased('ann', 45 + k, id('ann', 44 - k), 16 - k, { lamport: 62 + k }))
    const runs = packOps([...hello, ...back])
    expect(runs.map((run) => JSON.stringify(run))).toEqual(['{"a":"ann","s":40,"l":57,"i":12,"t":"hello"}', '{"a":"ann","s":45,"l":62,"i":16,"d":44,"n":3,"back":true}'])
    expect(unpack(runs)).toEqual([...hello, ...back])
  })

  it('writes the first op of an agent, other agents and the end of the document in full', () => {
    const first = typed('ann', 0, 'a')
    const middle = typed('bob', 3, 'b', { parents: [id('bob', 2), id('ann', 0)], originLeft: id('ann', 0), originRight: id('bob', 1) })
    const start = typed('bob', 4, 'c', { originLeft: null })
    const other = erased('bob', 5, id('ann', 0), 0)
    const runs = packOps([first, middle, start, other])
    expect(runs).toEqual([
      { a: 'ann', s: 0, l: 1, i: 0, p: [], t: 'a', ol: null },
      { a: 'bob', s: 3, l: 4, i: 3, p: [2, ['ann', 0]], t: 'b', ol: ['ann', 0], or: 1 },
      { a: 'bob', s: 4, l: 5, i: 4, t: 'c', ol: null },
      { a: 'bob', s: 5, l: 6, i: 0, d: ['ann', 0] },
    ])
    for (const run of runs) assertRunShape(run)
    expect(unpack(runs)).toEqual([first, middle, start, other])
  })

  const pair = (change: Partial<InsertOp>): Op[] => [typed('ann', 5, 'a'), typed('ann', 6, 'b', change)]
  const apart: Record<string, Op[]> = {
    'an op of someone else arrived in between': pair({ parents: [id('ann', 5), id('bob', 0)] }),
    'the parent is not the op before': pair({ parents: [id('bob', 0)] }),
    'the lamport time jumps': pair({ lamport: 9 }),
    'the caret moved': pair({ pos: 3 }),
    'the left origin is not the op before': pair({ originLeft: id('bob', 0) }),
    'the right origin differs': pair({ originRight: id('bob', 0) }),
    'another agent': [typed('ann', 5, 'a'), typed('bob', 6, 'b')],
    'a seq is skipped': [typed('ann', 5, 'a'), typed('ann', 7, 'b', { parents: [id('ann', 5)], originLeft: id('ann', 5), lamport: 7, pos: 6 })],
    'a seq is skipped, and the op before the later one is its parent and left origin': [typed('ann', 5, 'a'), typed('ann', 7, 'b', { lamport: 7, pos: 6 })],
    'an insert and then a delete': [typed('ann', 5, 'a'), erased('ann', 6, id('ann', 5), 5)],
    'deletes by two agents': [erased('ann', 5, id('bob', 1), 4), erased('cy', 6, id('bob', 2), 4)],
    'deletes with a seq skipped': [erased('ann', 5, id('bob', 1), 4), erased('ann', 7, id('bob', 2), 4, { lamport: 7 })],
    'deletes with a jump in lamport time': [erased('ann', 5, id('bob', 1), 4), erased('ann', 6, id('bob', 2), 4, { lamport: 9 })],
    'deletes of two agents': [erased('ann', 5, id('bob', 1), 4), erased('ann', 6, id('cy', 2), 4)],
    'deletes that count up while the position moves': [erased('ann', 5, id('bob', 1), 4), erased('ann', 6, id('bob', 2), 3)],
    'deletes that count down while the position stays': [erased('ann', 5, id('bob', 2), 4), erased('ann', 6, id('bob', 1), 4)],
    'deletes that skip a target': [erased('ann', 5, id('bob', 1), 4), erased('ann', 6, id('bob', 3), 4)],
    'half of a character pair, then its other half': pair({ content: '\ude00' }).map((op, k) => (k === 0 ? { ...(op as InsertOp), content: '\ud83d' } : op)),
  }
  for (const [why, ops] of Object.entries(apart)) {
    it(`keeps two ops apart when ${why}`, () => {
      for (const op of ops) assertOpShape(op)
      const runs = packOps(ops)
      expect(runs).toHaveLength(2)
      expect(unpack(runs)).toEqual(ops)
    })
  }

  it('lets a run of deletes after a Backspace run count up again', () => {
    const back = [erased('ann', 5, id('bob', 4), 9), erased('ann', 6, id('bob', 3), 8)]
    const up = [erased('ann', 7, id('cy', 7), 2), erased('ann', 8, id('cy', 8), 2)]
    expect(packOps([...back, ...up])).toEqual([
      { a: 'ann', s: 5, l: 6, i: 9, d: ['bob', 4], n: 2, back: true },
      { a: 'ann', s: 7, l: 8, i: 2, d: ['cy', 7], n: 2 },
    ])
  })

  it('starts a new run when a run holds as many ops as a run may', () => {
    const list = new RunList()
    for (let k = 0; k <= MAX_RUN_OPS; k++) list.push(typed('ann', k, 'x'))
    const runs = [...list]
    expect(runs.map(runLength)).toEqual([MAX_RUN_OPS, 1])
    for (const run of runs) assertRunShape(run)
    expect(list.ops).toBe(MAX_RUN_OPS + 1)
  })

  it('unpackRun gives the first ops of a run when asked for fewer, and adds to the list it is handed', () => {
    for (const seed of SEEDS.slice(0, 40)) {
      for (const ops of histories(seed)) {
        let at = 0
        for (const run of packOps(ops)) {
          const n = runLength(run)
          const mine = ops.slice(at, at + n)
          expect(unpackRun(run)).toEqual(mine)
          expect([...opsOfRun(run)]).toEqual(mine)
          for (const max of [0, 1, 2, n - 1, n, n + 5]) {
            if (max < 0) continue
            expect(unpackRun(run, [], max), `seed ${seed}, max ${max}`).toEqual(mine.slice(0, max))
          }
          const out = ops.slice(0, 2)
          expect(unpackRun(run, out, 1)).toBe(out)
          expect(out).toEqual([...ops.slice(0, 2), ...mine.slice(0, 1)])
          at += n
        }
      }
    }
  })

  it('a list with a lower bound per run packs the same ops into shorter runs', () => {
    const ops = Array.from({ length: 25 }, (_, k) => typed('ann', k, k % 5 === 0 ? '😀' : 'x'))
    for (const maxOps of [1, 2, 7, 25, 26]) {
      const list = new RunList(maxOps)
      for (const op of ops) list.push(op)
      const runs = [...list]
      expect(runs.map(runLength), `at most ${maxOps}`).toEqual(Array.from({ length: Math.ceil(25 / maxOps) }, (_, i) => Math.min(maxOps, 25 - i * maxOps)))
      for (const run of runs) assertRunShape(run)
      expect(unpack(runs)).toEqual(ops)
      expect(list.runCount).toBe(runs.length)
      for (let n = 0; n <= 25; n++) expect(unpack([...list.from(n)])).toEqual(ops.slice(n))
    }
    expect(new RunList().runCount).toBe(0)
    for (const bad of [0, -1, 1.5, MAX_RUN_OPS + 1, Number.NaN]) expect(() => new RunList(bad), String(bad)).toThrow(RangeError)
  })

  it('does not turn a run of deletes around', () => {
    const ops = [erased('ann', 5, id('bob', 4), 9), erased('ann', 6, id('bob', 3), 8), erased('ann', 7, id('bob', 4), 8)]
    const runs = packOps(ops)
    expect(runs).toEqual([{ a: 'ann', s: 5, l: 6, i: 9, d: ['bob', 4], n: 2, back: true }, { a: 'ann', s: 7, l: 8, i: 8, d: ['bob', 4] }])
    expect(unpack(runs)).toEqual(ops)
  })
})

describe('splitRun', () => {
  it('cuts every run at every point into two runs that stand for the same ops', () => {
    let cuts = 0
    for (const seed of SEEDS.slice(0, 60)) {
      for (const ops of histories(seed)) {
        for (const run of packOps(ops)) {
          const all = [...opsOfRun(run)]
          for (let k = 1; k < all.length; k++) {
            const [head, rest] = splitRun(run, k)
            assertRunShape(head)
            assertRunShape(rest)
            expect([...opsOfRun(head)]).toEqual(all.slice(0, k))
            expect([...opsOfRun(rest)]).toEqual(all.slice(k))
            // Each part is in the one form, and the two join back into the run.
            expect(packOps(opsOfRun(head))).toEqual([head])
            expect(packOps(opsOfRun(rest))).toEqual([rest])
            expect(packOps([...opsOfRun(head), ...opsOfRun(rest)])).toEqual([run])
            cuts++
          }
        }
      }
    }
    expect(cuts).toBeGreaterThan(5000)
  })

  it('cuts between characters, never inside a pair', () => {
    const run: OpRun = { a: 'ann', s: 3, l: 4, i: 0, t: 'a😀b', or: ['bob', 1] }
    expect(splitRun(run, 1)).toEqual([{ a: 'ann', s: 3, l: 4, i: 0, t: 'a', or: ['bob', 1] }, { a: 'ann', s: 4, l: 5, i: 1, t: '😀b', or: ['bob', 1] }])
    expect(splitRun(run, 2)).toEqual([{ a: 'ann', s: 3, l: 4, i: 0, t: 'a😀', or: ['bob', 1] }, { a: 'ann', s: 5, l: 6, i: 2, t: 'b', or: ['bob', 1] }])
  })

  it('refuses a cut that leaves a part empty', () => {
    const run: OpRun = { a: 'ann', s: 3, l: 4, i: 0, t: 'abc' }
    for (const k of [0, 3, 4, -1, 1.5]) expect(() => splitRun(run, k)).toThrow(RangeError)
    expect(() => splitRun({ a: 'ann', s: 3, l: 4, i: 0, d: 2 }, 1)).toThrow(RangeError)
  })
})

describe('assertRunShape', () => {
  const insert = { a: 'ann', s: 3, l: 4, i: 0, t: 'abc' }
  const remove = { a: 'ann', s: 3, l: 4, i: 5, d: ['bob', 7], n: 3 }
  const bad: Record<string, unknown> = {
    'not an object': 'run',
    'a list': [insert],
    'neither text nor target': { a: 'ann', s: 3, l: 4, i: 0 },
    'text and target': { ...insert, d: 1 },
    'an unknown field': { ...insert, o: 'sheet' },
    'a delete field on an insert': { ...insert, n: 3 },
    'an insert field on a delete': { ...remove, or: 1 },
    'no agent': { ...insert, a: '' },
    'an agent with the separator': { ...insert, a: 'a:b' },
    'a negative seq': { ...insert, s: -1 },
    'a seq that is no whole number': { ...insert, s: 1.5 },
    'a lamport time of 0': { ...insert, l: 0 },
    'a negative position': { ...insert, i: -1 },
    'empty text': { ...insert, t: '' },
    'text that is no string': { ...insert, t: 7 },
    'half of a character pair': { ...insert, t: 'a\ud83d' },
    'the first op of an agent without parents': { a: 'ann', s: 0, l: 1, i: 0, t: 'a', ol: null },
    'the first op of an agent without a left origin': { a: 'ann', s: 0, l: 1, i: 0, t: 'a', p: [] },
    'parents that are no list': { ...insert, p: 2 },
    'a parent of the own agent written in full': { ...insert, p: [['ann', 1]] },
    'a parent with a bad seq': { ...insert, p: [['bob', -1]] },
    'parents that are the default': { ...insert, p: [2] },
    'a left origin that is the default': { ...insert, ol: 2 },
    'a left origin of the own agent written in full': { ...insert, ol: ['ann', 1] },
    'a right origin of null': { ...insert, or: null },
    'a right origin with three parts': { ...insert, or: ['bob', 1, 2] },
    'a count of 1': { ...remove, n: 1 },
    'a count of 0': { ...remove, n: 0 },
    'a count that is no whole number': { ...remove, n: 2.5 },
    'a count above the limit': { ...remove, d: ['bob', 0], n: MAX_RUN_OPS + 1 },
    'back that is false': { ...remove, back: false },
    'back on a single delete': { a: 'ann', s: 3, l: 4, i: 5, d: ['bob', 7], back: true },
    'a run that counts down below seq 0': { ...remove, d: ['bob', 1], back: true },
    'a run that counts down below position 0': { ...remove, i: 1, back: true },
    'a bad target': { ...remove, d: 'bob:7' },
    'a seq that counts past the safe integers': { ...remove, s: Number.MAX_SAFE_INTEGER - 1 },
  }
  for (const [what, run] of Object.entries(bad)) {
    it(`rejects ${what}`, () => {
      expect(() => assertRunShape(run)).toThrow(TypeError)
    })
  }

  it('accepts runs at the edges of what is allowed', () => {
    const good: unknown[] = [
      insert,
      remove,
      { ...remove, d: ['bob', 2], i: 2, back: true },
      { a: 'ann', s: 0, l: 1, i: 0, p: [], t: '😀', ol: null },
      { ...insert, p: [2, ['bob', 0]], ol: null, or: 1 },
      { ...insert, p: [], ol: 1 },
      { ...remove, d: ['bob', 0], n: MAX_RUN_OPS },
      // Half of a character pair, alone: an op a document can make, so it has a form.
      { ...insert, t: '\ud83d' },
      { ...insert, t: '\ude00' },
    ]
    for (const run of good) expect(() => assertRunShape(run)).not.toThrow()
  })
})

describe('the one run rule', () => {
  /** Items in document order, where each either continues the one before or breaks the stretch in one random way. */
  const items = (seed: number): Item[] => {
    const rand = mulberry32(seed)
    const out: Item[] = []
    const next: Record<string, number> = { ann: 0, bob: 0 }
    let prev: Item | null = null
    for (let n = 0; n < 200; n++) {
      const roll: number = prev === null ? 9 : randInt(rand, 13)
      const agent: string = roll === 0 || prev === null ? (prev?.id.agent === 'ann' ? 'bob' : 'ann') : prev.id.agent
      const seq: number = roll === 1 || roll === 6 ? next[agent]! + 1 : next[agent]!
      next[agent] = seq + 1
      const item: Item = {
        id: id(agent, seq),
        content: 'x',
        // With roll 6 only the seq breaks the stretch: the left origin is the agent's op before, which is not the item before.
        originLeft: roll === 2 || prev === null ? null : roll === 3 ? id('cy', 0) : roll === 6 ? id(agent, seq - 1) : prev.id,
        originRight: roll === 4 ? id('cy', n) : (prev?.originRight ?? null),
        lamport: (prev?.lamport ?? 0) + (roll === 5 ? 2 : 1),
        deleted: false,
      }
      out.push(item)
      prev = item
    }
    return out
  }

  it('is the same in the tree store, the snapshot and packOps', () => {
    for (let seed = 1; seed <= 100; seed++) {
      const list = items(seed)
      const store = new TreeStore({ maxRunLength: 1000 })
      list.forEach((item, raw) => store.insertAt(raw, { ...item }))
      // Each item as the insert that made it. The parent and the position always continue, so only the item rule can part two ops.
      const ops = list.map((item, k): InsertOp => ({ kind: 'ins', id: item.id, parents: [id(item.id.agent, item.id.seq - 1)], lamport: item.lamport, pos: k, content: item.content, originLeft: item.originLeft, originRight: item.originRight }))
      const inSnapshot = encodeRuns(list).map((run) => run.text.length)
      const inOps = packOps(ops).map(runLength)
      expect(inOps).toEqual(inSnapshot)
      expect(store.stats().runs).toBe(inSnapshot.length)
      expect(inSnapshot.length).toBeGreaterThan(20)
      expect(inSnapshot.length).toBeLessThan(150)
    }
  })
})
