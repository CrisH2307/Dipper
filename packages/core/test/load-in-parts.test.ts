import { describe, expect, it } from 'vitest'
import { Doc, rgaIntegrate } from '../src/index.ts'
import type { Op, Snapshot, SnapshotRun, TextChange } from '../src/index.ts'
import { LinearStore } from '../src/store/linear.ts'
import { SeqSet } from '../src/snapshot.ts'
import { replicas } from './histories.ts'

/** `runs` cut into `k` parts of nearly the same length, none empty. */
const parts = (runs: readonly SnapshotRun[], k: number): SnapshotRun[][] => {
  const out: SnapshotRun[][] = []
  for (let i = 0; i < k; i++) out.push(runs.slice(Math.floor((i * runs.length) / k), Math.floor(((i + 1) * runs.length) / k)))
  return out
}

const loadedInParts = (snapshot: Snapshot, k: number, agent = 'reader'): Doc => {
  const doc = new Doc(agent)
  const load = doc.beginLoad(snapshot)
  for (const part of parts(snapshot.runs, k)) load.add(part)
  load.finish()
  return doc
}

describe('a snapshot loaded in parts', () => {
  it('gives the same document as loaded whole, for every number of parts from 1 to the number of runs', () => {
    let documents = 0
    for (let seed = 1; seed <= 12; seed++) {
      for (const { doc } of replicas(seed, 50)) {
        const snapshot = doc.snapshot()
        if (snapshot.runs.length === 0) continue
        documents++
        const whole = new Doc('reader')
        whole.loadSnapshot(snapshot)
        // One more op on top, to see that the loaded documents go on alike.
        const [next] = new Doc('writer').insert(0, '!')
        whole.apply({ ...next!, parents: snapshot.heads.map((id) => ({ ...id })) })
        for (let k = 1; k <= snapshot.runs.length; k++) {
          const stepwise = loadedInParts(snapshot, k)
          expect(stepwise.snapshot(), `seed ${seed}, ${k} parts`).toEqual(snapshot)
          expect(stepwise.text()).toBe(doc.text())
          stepwise.apply({ ...next!, parents: snapshot.heads.map((id) => ({ ...id })) })
          expect(stepwise.snapshot()).toEqual(whole.snapshot())
        }
      }
    }
    expect(documents).toBeGreaterThan(20)
  })

  it('tells its listeners once, at the end, with the whole text', () => {
    const source = new Doc('ann')
    source.insert(0, 'hello world')
    source.delete(2, 3)
    source.insert(4, '\u{1F600}!')
    const snapshot = source.snapshot()
    expect(snapshot.runs.length).toBeGreaterThan(2)
    const doc = new Doc('reader')
    const heard: TextChange[] = []
    let settled = 0
    doc.onChange((change) => heard.push(change))
    doc.onSettled(() => settled++)
    const load = doc.beginLoad(snapshot)
    for (const run of snapshot.runs) load.add([run])
    expect(heard).toEqual([])
    load.finish()
    expect(heard).toEqual([{ kind: 'load', text: source.text(), local: false }])
    expect(settled).toBe(1)
    expect(doc.length).toBe(source.length)
  })

  it('tells a listener that was added during the load too, and builds no text when nobody listens', () => {
    const source = new Doc('writer')
    source.insert(0, 'hello world')
    source.delete(2, 3)
    const snapshot = source.snapshot()
    const doc = new Doc('reader')
    const load = doc.beginLoad(snapshot)
    load.add(snapshot.runs)
    const heard: TextChange[] = []
    doc.onChange((change) => heard.push(change))
    load.finish()
    expect(heard).toEqual([{ kind: 'load', text: 'he world', local: false }])
    // Nobody listens: the store is never asked for its text.
    let asked = 0
    const quiet = new Doc('reader', {
      store: () => {
        const store = new LinearStore()
        const text = store.text.bind(store)
        store.text = () => {
          asked++
          return text()
        }
        return store
      },
    })
    quiet.loadSnapshot(snapshot)
    expect(asked).toBe(0)
    expect(quiet.text()).toBe('he world')
    expect(asked).toBe(1)
    // A snapshot in which everything is deleted changes no text, so no listener hears of it.
    source.delete(0, source.length)
    const gone = new Doc('reader')
    const silent: TextChange[] = []
    gone.onChange((change) => silent.push(change))
    gone.loadSnapshot(source.snapshot())
    expect(silent).toEqual([])
    expect(gone.text()).toBe('')
  })

  it('ends the load and leaves the document empty and usable when the store refuses a run', () => {
    const source = new Doc('writer')
    source.insert(0, 'abc')
    source.insert(0, 'xyz')
    const snapshot = source.snapshot()
    expect(snapshot.runs).toHaveLength(2)
    let stores = 0
    const doc = new Doc('reader', {
      store: () => {
        const store = new LinearStore()
        // Only the first store of this document is broken: it takes one stretch and refuses the next.
        if (stores++ > 0) return store
        const append = store.append.bind(store)
        let calls = 0
        store.append = (stretch) => {
          if (calls++ > 0) throw new Error('the store is full')
          append(stretch)
        }
        return store
      },
    })
    expect(() => doc.loadSnapshot(snapshot)).toThrow('the store is full')
    expect([doc.text(), doc.version(), stores]).toEqual(['', {}, 2])
    doc.loadSnapshot(snapshot)
    expect(doc.text()).toBe(source.text())
  })

  it('takes no edit, no op and makes no snapshot until it is finished', () => {
    const source = new Doc('ann')
    const ops = source.insert(0, 'abc')
    const snapshot = source.snapshot()
    const more = source.insert(3, 'd')
    const doc = new Doc('reader')
    const load = doc.beginLoad(snapshot)
    load.add(snapshot.runs)
    expect(() => doc.insert(0, 'x')).toThrow(/being loaded/)
    expect(() => doc.delete(0)).toThrow(/being loaded/)
    expect(() => doc.apply(more[0]!)).toThrow(/being loaded/)
    expect(() => doc.applyAll(more)).toThrow(/being loaded/)
    expect(() => doc.snapshot()).toThrow(/being loaded/)
    expect(() => doc.loadSnapshot(snapshot)).toThrow(/being loaded/)
    expect(() => doc.beginLoad(snapshot)).toThrow(/being loaded/)
    expect(() => doc.startOver(snapshot, [])).toThrow(/being loaded/)
    expect(() => new Doc('reader').startOverFrom(doc)).toThrow(/still being loaded/)
    load.finish()
    expect(doc.applyAll(more)).toBe(1)
    expect(doc.text()).toBe('abcd')
    expect(() => load.add(snapshot.runs)).toThrow(/over/)
    expect(() => load.finish()).toThrow(/over/)
    // And only an empty document can begin.
    expect(() => doc.beginLoad(snapshot)).toThrow(/only an empty document/)
    const other = new Doc('bob')
    other.applyAll(ops)
    expect(() => other.beginLoad(snapshot)).toThrow(/only an empty document/)
  })

  it('applies ops that were waiting once the snapshot covers what they need', () => {
    const source = new Doc('ann')
    source.insert(0, 'abc')
    const snapshot = source.snapshot()
    const later = source.insert(3, 'de')
    const doc = new Doc('reader')
    expect(doc.applyAll(later)).toBe(0)
    const load = doc.beginLoad(snapshot)
    load.add(snapshot.runs)
    expect(load.finish()).toBe(2)
    expect(doc.text()).toBe('abcde')
  })

  it('goes by the head as it was when the load began', () => {
    const source = new Doc('ann')
    source.insert(0, 'abc')
    const snapshot = source.snapshot()
    const head = { ...snapshot, version: { ...snapshot.version }, heads: snapshot.heads.map((id) => ({ ...id })) }
    const doc = new Doc('reader')
    const load = doc.beginLoad(head)
    head.version.ann = 99
    head.heads[0]!.seq = 98
    load.add(snapshot.runs)
    load.finish()
    expect(doc.snapshot()).toEqual(snapshot)
  })

  describe('a part that is wrong', () => {
    const source = new Doc('ann')
    source.insert(0, 'hello')
    source.insert(2, 'XY')
    const snapshot = source.snapshot()
    const [first, ...rest] = snapshot.runs

    const cases: Array<[string, SnapshotRun[], RegExp]> = [
      ['an item a second time, in a later part', [first!], /appears twice/],
      ['an item ahead of the version', [{ ...rest[0]!, seq: 40 }], /ahead of the version/],
      ['a run whose last item alone is ahead of the version', [{ ...rest[0]!, seq: 6, lamport: 5 }], /ahead of the version/],
      ['a run whose last item alone is there a second time', [rest[0]!, { ...rest[1]!, seq: 3, lamport: 1, text: 'abc' }], /appears twice/],
      ['an item ahead of maxLamport', [{ ...rest[0]!, lamport: 400 }], /ahead of maxLamport/],
      ['a run with no text', [{ ...rest[0]!, text: '' }], /bad run/],
      ['something that is not a list of runs', 'runs' as unknown as SnapshotRun[], /bad run/],
    ]
    for (const [name, wrong, message] of cases) {
      it(`refuses ${name}, and leaves the document empty and usable`, () => {
        const doc = new Doc('reader')
        const load = doc.beginLoad(snapshot)
        load.add([first!])
        expect(() => load.add(wrong)).toThrow(message)
        expect(() => load.add(rest)).toThrow(/over/)
        expect(() => load.finish()).toThrow(/over/)
        expect(doc.text()).toBe('')
        expect(doc.version()).toEqual({})
        // The same document can load the snapshot after all.
        expect(doc.loadSnapshot(snapshot)).toBe(0)
        expect(doc.snapshot()).toEqual(snapshot)
      })
    }

    it('refuses a head that is malformed or of another ordering rule, before anything changes', () => {
      const doc = new Doc('reader')
      expect(() => doc.beginLoad({ ...snapshot, format: 2 as 1 })).toThrow(/expected format/)
      expect(() => doc.beginLoad({ ...snapshot, algorithm: 'other' })).toThrow(/cannot load a other snapshot/)
      expect(() => doc.beginLoad({ ...snapshot, heads: [{ agent: 'ann', seq: 99 }] })).toThrow(/ahead of the version/)
      expect(doc.insert(0, 'x')).toHaveLength(1)
    })

    it('leaves a whole snapshot that is wrong unloaded, on the store the document was made with', () => {
      let made = 0
      const doc = new Doc('reader', {
        store: () => {
          made++
          return new LinearStore()
        },
      })
      expect(() => doc.loadSnapshot({ ...snapshot, runs: [...snapshot.runs, first!] })).toThrow(/appears twice/)
      expect(made).toBe(2)
      expect(doc.text()).toBe('')
      doc.loadSnapshot(snapshot)
      expect(doc.text()).toBe(source.text())
    })
  })
})

describe('start over from a document that was loaded in parts', () => {
  it('ends as start over from the snapshot and the ops does, with local edits kept', () => {
    let compared = 0
    for (let seed = 1; seed <= 10; seed++) {
      const all = replicas(seed, 60)
      const relayDoc = all[0]!.doc
      const snapshot = relayDoc.snapshot()
      if (snapshot.runs.length < 2) continue
      // The relay moves on after its snapshot, and the client holds edits the relay never saw.
      const after: Op[] = relayDoc.insert(relayDoc.length, ' and on')
      const make = (): Doc => {
        const client = new Doc('client')
        client.insert(0, 'mine ')
        return client
      }
      const whole = make()
      expect(whole.startOver(snapshot, after)).toBe(true)

      const stepwise = make()
      const heard: TextChange[] = []
      stepwise.onChange((change) => heard.push(change))
      const fresh = loadedInParts(snapshot, Math.min(3, snapshot.runs.length), 'client')
      fresh.applyAll(after)
      expect(stepwise.startOverFrom(fresh)).toBe(true)
      expect(stepwise.snapshot()).toEqual(whole.snapshot())
      expect(stepwise.text()).toBe(whole.text())
      expect(heard).toEqual([{ kind: 'load', text: whole.text(), local: false }])
      // The agent goes on with its own next seq.
      expect(stepwise.insert(0, 'z')[0]!.id).toEqual(whole.insert(0, 'z')[0]!.id)
      compared++
    }
    expect(compared).toBeGreaterThan(5)
  })

  it('refuses a document of another agent or ordering rule, and itself', () => {
    const doc = new Doc('client')
    expect(() => doc.startOverFrom(new Doc('other'))).toThrow(/same agent/)
    expect(() => doc.startOverFrom(doc)).toThrow(/from itself/)
  })

  it('makes an empty document of the same agent, ordering rule and store, to load into', () => {
    let made = 0
    const doc = new Doc('client', {
      integrate: rgaIntegrate,
      store: () => {
        made++
        return new LinearStore()
      },
    })
    doc.insert(0, 'typed here')
    const fresh = doc.blank()
    expect(made).toBe(2)
    expect([fresh.agent, fresh.algorithm, fresh.text(), fresh.version()]).toEqual(['client', 'rga', '', {}])
    expect(fresh).not.toBe(doc)
    // It is one the document accepts to start over from.
    const source = new Doc('writer', { integrate: rgaIntegrate })
    source.insert(0, 'from the relay')
    fresh.loadSnapshot(source.snapshot())
    expect(doc.startOverFrom(fresh)).toBe(true)
    expect(doc.text()).toContain('from the relay')
    expect(doc.text()).toContain('typed here')
  })
})

describe('a set of seqs', () => {
  it('says when a number of a range was added before, across words and blocks', () => {
    const cases: Array<[Array<[number, number]>, [number, number], boolean]> = [
      [[[0, 5]], [5, 9], true],
      [[[0, 5]], [4, 9], false],
      [[[10, 20]], [0, 10], true],
      [[[10, 20]], [0, 11], false],
      [[[10, 20]], [19, 20], false],
      [[[10, 20]], [12, 13], false],
      [[[70, 75]], [66, 80], false],
      [[[0, 32]], [32, 64], true],
      [[[0, 33]], [32, 64], false],
      [[[31, 33]], [0, 31], true],
      [[[31, 33]], [33, 100], true],
      [[[0, 100_000]], [100_000, 200_000], true],
      [[[0, 100_000]], [99_999, 100_001], false],
      [[[32_767, 32_769]], [32_768, 32_769], false],
      [[[2 ** 40, 2 ** 40 + 3]], [2 ** 40 + 3, 2 ** 40 + 70], true],
      [[[2 ** 40, 2 ** 40 + 3]], [2 ** 40 + 2, 2 ** 40 + 70], false],
      [[[5, 5]], [5, 6], true],
      [[[0, 3], [6, 9], [3, 6]], [9, 12], true],
      [[[0, 3], [6, 9], [3, 6]], [8, 9], false],
    ]
    for (const [before, [from, to], fresh] of cases) {
      const set = new SeqSet()
      for (const [a, b] of before) expect(set.add(a, b)).toBe(true)
      expect(set.add(from, to), `${JSON.stringify(before)} then ${from} to ${to}`).toBe(fresh)
    }
  })

  it('agrees with a plain set on random ranges', () => {
    let state = 7
    const rand = (n: number): number => {
      state = (state * 1103515245 + 12345) % 2147483648
      return state % n
    }
    for (let round = 0; round < 50; round++) {
      const set = new SeqSet()
      const plain = new Set<number>()
      for (let i = 0; i < 60; i++) {
        const from = rand(3000) + (round % 2 === 0 ? 0 : 32_000)
        const to = from + rand(90)
        let fresh = true
        for (let n = from; n < to; n++) if (plain.has(n)) fresh = false
        expect(set.add(from, to)).toBe(fresh)
        if (!fresh) break
        for (let n = from; n < to; n++) plain.add(n)
      }
    }
  })
})
