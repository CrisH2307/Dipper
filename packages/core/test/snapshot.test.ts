import { describe, expect, it } from 'vitest'
import { Doc, LinearStore, assertSnapshotShape, decodeRuns, encodeRuns, fugueMaxIntegrate, mulberry32, randInt, rgaIntegrate } from '../src/index.ts'
import type { Integrate, Item, Op, Snapshot, TextChange } from '../src/index.ts'
import { stretchesOf } from '../src/snapshot.ts'
import type { SnapshotRun } from '../src/snapshot.ts'
import { itemsOf } from '../src/store/types.ts'

/** Three replicas edit and merge at random. Returns one replica that has everything. */
const randomHistory = (seed: number, integrate: Integrate, steps = 120): Doc => {
  const rand = mulberry32(seed)
  const docs = ['ann', 'bob', 'cy'].map((name) => new Doc(name, { integrate }))
  for (let i = 0; i < steps; i++) {
    const doc = docs[randInt(rand, 3)] as Doc
    const roll = rand()
    if (roll < 0.55 || doc.length === 0) doc.insert(randInt(rand, doc.length + 1), [...'abc😀é'].slice(0, 1 + randInt(rand, 5)).join(''))
    else if (roll < 0.8) doc.delete(randInt(rand, doc.length), 1)
    else doc.mergeFrom(docs[randInt(rand, 3)] as Doc)
  }
  const all = docs[0] as Doc
  for (const other of docs) all.mergeFrom(other)
  return all
}

const items = (doc: Doc): Item[] => [...decodeRuns(doc.snapshot().runs)]

describe.each([
  ['fuguemax', fugueMaxIntegrate],
  ['rga', rgaIntegrate],
])('snapshots under %s', (_name, integrate) => {
  it('snapshot plus the later ops gives the same document as replaying every op', () => {
    for (let seed = 0; seed < 150; seed++) {
      const full = randomHistory(seed, integrate)
      const ops = full.allOps()
      const cut = randInt(mulberry32(seed + 1000), ops.length + 1)
      const early = new Doc('early', { integrate })
      early.applyAll(ops.slice(0, cut))
      // Through JSON, as it travels on the wire and sits on disk.
      const snapshot = JSON.parse(JSON.stringify(early.snapshot())) as Snapshot
      for (const store of [undefined, () => new LinearStore()]) {
        const late = new Doc('late', { integrate, ...(store ? { store } : {}) })
        late.loadSnapshot(snapshot)
        expect(late.text()).toBe(early.text())
        late.applyAll(ops.slice(cut))
        expect(late.text()).toBe(full.text())
        expect(late.snapshot()).toEqual(full.snapshot())
        expect(late.allOps()).toEqual(ops.slice(cut))
      }
    }
  })

  it('a document loaded from a snapshot keeps editing and converges', () => {
    const full = randomHistory(7, integrate)
    const a = new Doc('zed', { integrate })
    a.loadSnapshot(full.snapshot())
    a.insert(a.length, 'tail')
    a.delete(0, 1)
    const theirs = full.insert(0, 'head')
    full.applyAll(a.opsSince(full.version()))
    a.applyAll(theirs)
    expect(a.text()).toBe(full.text())
    // Heads are a set: two replicas may list them in another order.
    const sorted = (s: Snapshot): Snapshot => ({ ...s, heads: [...s.heads].sort((x, y) => (x.agent < y.agent ? -1 : 1)) })
    expect(sorted(a.snapshot())).toEqual(sorted(full.snapshot()))
  })
})

describe('run packing', () => {
  it('packs typed text into one run and unpacks it unchanged', () => {
    const d = new Doc('ann')
    d.insert(0, 'hello world')
    d.delete(2, 3)
    const { runs } = d.snapshot()
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ agent: 'ann', seq: 0, text: 'hello world', deleted: [2, 3, 6] })
    expect(encodeRuns(decodeRuns(runs))).toEqual(runs)
  })

  it('marks a run that starts with a deleted item', () => {
    const d = new Doc('ann')
    d.insert(0, 'abc')
    d.delete(0, 1)
    expect(d.snapshot().runs[0]?.deleted).toEqual([0, 1, 2])
    expect(items(d).map((i) => i.deleted)).toEqual([true, false, false])
  })

  it('round trips every random history', () => {
    for (let seed = 0; seed < 100; seed++) {
      const runs = randomHistory(seed, fugueMaxIntegrate).snapshot().runs
      expect(encodeRuns(decodeRuns(runs))).toEqual(runs)
    }
  })
})

describe('a run as stretches', () => {
  const run = (text: string, deleted: number[], extra: Partial<SnapshotRun> = {}): SnapshotRun => ({ agent: 'ann', seq: 10, lamport: 50, text, originLeft: { agent: 'bob', seq: 3 }, originRight: { agent: 'cy', seq: 4 }, deleted, ...extra })

  it('is one stretch, the text itself, when nothing is deleted', () => {
    expect([...stretchesOf(run('héllo😀', []))]).toEqual([
      { agent: 'ann', seq: 10, lamport: 50, originLeft: { agent: 'bob', seq: 3 }, originRight: { agent: 'cy', seq: 4 }, content: 'héllo😀', len: 6, deleted: false },
    ])
  })

  it('is one stretch for each part that is all visible or all deleted, each going on from the one before', () => {
    const origins = { originRight: { agent: 'cy', seq: 4 } }
    expect([...stretchesOf(run('hello world', [2, 3, 6]))]).toEqual([
      { agent: 'ann', seq: 10, lamport: 50, originLeft: { agent: 'bob', seq: 3 }, ...origins, content: 'he', len: 2, deleted: false },
      { agent: 'ann', seq: 12, lamport: 52, originLeft: { agent: 'ann', seq: 11 }, ...origins, content: 'llo', len: 3, deleted: true },
      { agent: 'ann', seq: 15, lamport: 55, originLeft: { agent: 'ann', seq: 14 }, ...origins, content: ' world', len: 6, deleted: false },
    ])
    // A run that starts with a deleted item has a leading 0, which is no stretch.
    expect([...stretchesOf(run('abc', [0, 1, 2]))].map((s) => [s.seq, s.content, s.deleted, s.originLeft])).toEqual([
      [10, 'a', true, { agent: 'bob', seq: 3 }],
      [11, 'bc', false, { agent: 'ann', seq: 10 }],
    ])
    expect([...stretchesOf(run('abc', [0, 3]))].map((s) => [s.seq, s.content, s.len, s.deleted])).toEqual([[10, 'abc', 3, true]])
  })

  it('cuts by code points, so an emoji is never cut in half', () => {
    const parts = [...stretchesOf(run('😀a😀😀b👍', [1, 2, 2, 1]))]
    expect(parts.map((s) => [s.seq, s.content, s.len, s.deleted])).toEqual([
      [10, '😀', 1, false],
      [11, 'a😀', 2, true],
      [13, '😀b', 2, false],
      [15, '👍', 1, true],
    ])
  })

  it('holds exactly the items of the run, for every run of 100 random histories', () => {
    let cut = 0
    for (let seed = 0; seed < 100; seed++) {
      for (const r of randomHistory(seed, seed % 2 === 0 ? fugueMaxIntegrate : rgaIntegrate).snapshot().runs) {
        const stretches = [...stretchesOf(r)]
        if (stretches.length > 1) cut++
        expect(stretches.flatMap((s) => [...itemsOf(s)])).toEqual([...decodeRuns([r])])
        for (const s of stretches) expect(s.len).toBe([...s.content].length)
        // Two neighbours never have the same flag: a part is as long as it can be.
        for (let i = 1; i < stretches.length; i++) expect(stretches[i]!.deleted).toBe(!stretches[i - 1]!.deleted)
      }
    }
    expect(cut).toBeGreaterThan(300)
  })
})

describe('loading', () => {
  it('reports the loaded text to listeners as one change', () => {
    const src = new Doc('ann')
    src.insert(0, 'héllo')
    src.delete(0, 1)
    const d = new Doc('bob')
    const seen: TextChange[] = []
    d.onChange((c) => seen.push(c))
    d.loadSnapshot(src.snapshot())
    expect(seen).toEqual([{ kind: 'load', text: 'éllo', local: false }])
  })

  it('applies ops that were waiting for what the snapshot brings', () => {
    const src = new Doc('ann')
    src.insert(0, 'ab')
    const snapshot = src.snapshot()
    const later: Op[] = src.insert(2, 'c')
    const d = new Doc('bob')
    expect(d.applyAll(later)).toBe(0)
    expect(d.loadSnapshot(snapshot)).toBe(1)
    expect(d.text()).toBe('abc')
  })

  it('drops waiting ops the snapshot already covers', () => {
    const src = new Doc('ann')
    const ops = src.insert(0, 'ab')
    const d = new Doc('bob')
    d.apply(ops[1] as Op)
    d.loadSnapshot(src.snapshot())
    expect(d.text()).toBe('ab')
    expect(d.pendingCount).toBe(0)
  })

  it('refuses a document that is not empty, and another ordering', () => {
    const src = new Doc('ann')
    src.insert(0, 'a')
    const d = new Doc('bob')
    d.insert(0, 'x')
    expect(() => d.loadSnapshot(src.snapshot())).toThrow(/empty/)
    expect(() => new Doc('cy', { integrate: rgaIntegrate }).loadSnapshot(src.snapshot())).toThrow(/fuguemax/)
  })

  it('refuses to serve ops from before the snapshot', () => {
    const src = new Doc('ann')
    src.insert(0, 'ab')
    const d = new Doc('bob')
    d.loadSnapshot(src.snapshot())
    expect(() => d.opsSince({})).toThrow(/snapshot/)
    expect(d.opsSince(src.version())).toEqual([])
  })
})

describe('assertSnapshotShape', () => {
  const good = (): Snapshot => {
    const d = new Doc('ann')
    d.insert(0, 'abc')
    return d.snapshot()
  }
  it('accepts what a document produces', () => {
    expect(() => assertSnapshotShape(good())).not.toThrow()
    expect(() => assertSnapshotShape(new Doc('ann').snapshot())).not.toThrow()
  })
  it.each([
    ['another format', (s: Snapshot) => ({ ...s, format: 2 })],
    ['an item ahead of the version', (s: Snapshot) => ({ ...s, version: { ann: 2 } })],
    ['a head ahead of the version', (s: Snapshot) => ({ ...s, heads: [{ agent: 'ann', seq: 9 }] })],
    ['an item twice', (s: Snapshot) => ({ ...s, runs: [...s.runs, ...s.runs] })],
    ['deleted counts that do not add up', (s: Snapshot) => ({ ...s, runs: s.runs.map((r) => ({ ...r, deleted: [1, 1] })) })],
    ['a lone surrogate', (s: Snapshot) => ({ ...s, runs: s.runs.map((r) => ({ ...r, text: 'a\ud83db' })) })],
    ['an item ahead of maxLamport', (s: Snapshot) => ({ ...s, maxLamport: 1 })],
  ])('rejects %s', (_name, breakIt) => {
    expect(() => assertSnapshotShape(breakIt(good()))).toThrow(TypeError)
  })
})
