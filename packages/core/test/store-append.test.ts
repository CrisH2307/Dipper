import { describe, expect, it } from 'vitest'
import { CheckedStore } from '../fuzz/checked-store.ts'
import { mulberry32, randInt } from '../src/index.ts'
import type { Id, ItemStore } from '../src/index.ts'
import { TreeStore } from '../src/store/tree.ts'
import { codePointsIn, itemsOf } from '../src/store/types.ts'
import type { ItemStretch } from '../src/store/types.ts'
import { TINY, checkedTree, id, item, snapshot, stores, type } from './store-helpers.ts'

const stretch = (agent: string, seq: number, content: string, extra: Partial<ItemStretch> = {}): ItemStretch => ({
  agent,
  seq,
  lamport: seq + 1,
  originLeft: null,
  originRight: null,
  content,
  len: [...content].length,
  deleted: false,
  ...extra,
})

/** The same stretch put in item by item, which is what `append` must equal. */
const oneByOne = (store: ItemStore, s: ItemStretch): void => {
  for (const it of itemsOf(s)) store.insertAt(store.size, it)
}

for (const [name, make] of Object.entries(stores)) {
  describe(`append a stretch (${name})`, () => {
    it('ends with the same items as putting them in one by one at the end', () => {
      const cases: ItemStretch[][] = [
        [stretch('ann', 0, 'hello')],
        [stretch('ann', 0, 'hello', { deleted: true })],
        [stretch('ann', 0, 'ab'), stretch('ann', 2, 'cd', { originLeft: id('ann', 1), deleted: true }), stretch('ann', 4, 'ef', { originLeft: id('ann', 3) })],
        [stretch('ann', 0, 'x'.repeat(300), { originRight: id('bob', 7) }), stretch('bob', 7, 'y')],
        [stretch('ann', 10, 'a😀b👍🏽c'), stretch('ann', 0, '😀😀😀😀😀😀😀😀😀', { deleted: true, lamport: 40 })],
        [stretch('bob', 3, 'q', { originLeft: id('zed', 9), originRight: id('zed', 1), lamport: 77 })],
      ]
      for (const list of cases) {
        const whole = make()
        const single = make()
        for (const s of list) {
          whole.append(s)
          oneByOne(single, s)
        }
        expect(snapshot(whole)).toEqual(snapshot(single))
        expect([whole.size, whole.visibleLength, whole.text()]).toEqual([single.size, single.visibleLength, single.text()])
        // Every lookup answers alike.
        for (let raw = 0; raw < single.size; raw++) {
          const it = single.get(raw)
          expect(whole.get(raw)).toEqual(it)
          expect(whole.byId(it.id)).toEqual(it)
          expect(whole.indexOfId(it.id)).toBe(raw)
          expect(whole.visibleIndexOfRaw(raw)).toBe(single.visibleIndexOfRaw(raw))
        }
        for (let pos = 0; pos < single.visibleLength; pos++) expect(whole.rawIndexOfVisible(pos)).toBe(single.rawIndexOfVisible(pos))
      }
    })

    it('puts a stretch after what is there, also after items that were inserted', () => {
      const store = make()
      store.insertAt(0, item('cat', 0, 'C'))
      store.insertAt(0, item('cat', 1, 'A'))
      store.append(stretch('ann', 0, 'xyz'))
      store.insertAt(1, item('cat', 2, 'B'))
      store.append(stretch('ann', 3, '!', { originLeft: id('ann', 2) }))
      expect(store.text()).toBe('ABCxyz!')
      expect(store.indexOfId(id('ann', 3))).toBe(6)
    })

    it('goes on like any other items: edits and deletes inside an appended stretch work', () => {
      const store = make()
      store.append(stretch('ann', 0, 'abcdefghij'))
      expect(store.markDeleted(id('ann', 4))).toBe(true)
      expect(store.markDeleted(id('ann', 4))).toBe(false)
      store.insertAt(2, item('bob', 0, 'X', { originLeft: id('ann', 1), originRight: id('ann', 2) }))
      expect(store.text()).toBe('abXcdfghij')
      expect(store.byId(id('ann', 4))?.deleted).toBe(true)
      expect(store.get(3)).toEqual({ id: id('ann', 2), content: 'c', originLeft: id('ann', 1), originRight: null, lamport: 3, deleted: false })
    })

    it('refuses a stretch that holds an ID that is already there, and changes nothing', () => {
      const store = make()
      store.append(stretch('ann', 100, 'x'.repeat(10)))
      store.insertAt(0, item('ann', 300, 'i'))
      const before = snapshot(store)
      const clashes: ItemStretch[] = [
        stretch('ann', 100, 'a'),
        stretch('ann', 109, 'a'),
        stretch('ann', 105, 'abc'),
        stretch('ann', 95, 'abcdef'),
        stretch('ann', 109, 'abcdef'),
        stretch('ann', 90, 'y'.repeat(40)),
        stretch('ann', 300, 'z'),
        stretch('ann', 296, 'zzzzz'),
        stretch('ann', 150, 'w'.repeat(200)),
      ]
      for (const s of clashes) {
        expect(() => store.append(s), `${s.seq} for ${s.len}`).toThrow(/duplicate/)
        expect(snapshot(store)).toEqual(before)
      }
      // Right beside what is there is fine.
      store.append(stretch('ann', 110, 'ok'))
      store.append(stretch('ann', 98, 'ok'))
      store.append(stretch('bob', 100, 'other agent'))
      expect(store.size).toBe(before.length + 15)
    })

    it('refuses a stretch whose text does not hold its number of whole code points, and changes nothing', () => {
      const store = make()
      const wrong: ItemStretch[] = [
        stretch('ann', 0, 'abc', { len: 2 }),
        stretch('ann', 0, 'abc', { len: 4 }),
        stretch('ann', 0, '', { len: 0 }),
        stretch('ann', 0, 'a', { len: 1.5 }),
        // One emoji is two UTF-16 units and one item.
        stretch('ann', 0, '😀', { len: 2 }),
        // Half a pair alone, at the start, in the middle and at the end.
        stretch('ann', 0, '\ud83d', { len: 1 }),
        stretch('ann', 0, 'a\ude00b', { len: 3 }),
        stretch('ann', 0, 'ab\ud83d', { len: 3 }),
        stretch('ann', 0, '\ud83d\ud83d\ude00', { len: 2 }),
      ]
      for (const s of wrong) {
        expect(() => store.append(s), JSON.stringify(s.content)).toThrow(RangeError)
        expect(store.size).toBe(0)
      }
    })
  })
}

describe('code points of a text', () => {
  it('counts a pair as one, and gives -1 for half a pair', () => {
    expect(codePointsIn('')).toBe(0)
    expect(codePointsIn('abc')).toBe(3)
    expect(codePointsIn('a😀b')).toBe(3)
    expect(codePointsIn('😀😀')).toBe(2)
    for (const half of ['\ud83d', '\ude00', 'a\ud83d', '\ude00a', '\ud83da', '\ude00\ud83d']) expect(codePointsIn(half), JSON.stringify(half)).toBe(-1)
  })
})

describe('append on the tree store', () => {
  it('keeps every rule of the tree, at every size, with runs cut at the longest run', () => {
    for (const options of [TINY, { width: 4, maxRunLength: 1 }, { width: 5, maxRunLength: 7 }, {}]) {
      const { tree, store } = checkedTree(options)
      const rand = mulberry32(5)
      let seq = 0
      let last: Id | null = null
      for (let i = 0; i < 400; i++) {
        const len = 1 + randInt(rand, i % 7 === 0 ? 200 : 12)
        const emoji = rand() < 0.3
        const content = Array.from({ length: len }, (_, k) => (emoji && k % 3 === 0 ? '😀' : String.fromCharCode(97 + ((seq + k) % 26)))).join('')
        // Sometimes the stretch goes on where the one before stopped, as the parts of one snapshot run do.
        const follows = last !== null && rand() < 0.5
        store.append({ agent: 'ann', seq, lamport: seq + 1, originLeft: follows ? last : null, originRight: null, content, len, deleted: rand() < 0.4 })
        seq += len
        last = id('ann', seq - 1)
        if (i % 50 === 0) tree.checkInvariants()
      }
      tree.checkInvariants()
      store.verify()
      const stats = tree.stats()
      expect(stats.runs).toBeGreaterThan(400)
      if (options !== undefined && 'width' in options) expect(stats.height).toBeGreaterThan(3)
    }
  })

  it('agrees with the linear store through a session that mixes appends, typing and deletes', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const { tree, store } = checkedTree(seed % 2 === 0 ? TINY : { width: 6, maxRunLength: 5 })
      const rand = mulberry32(seed)
      const next: Record<string, number> = { ann: 0, bob: 0 }
      for (let step = 0; step < 300; step++) {
        const agent = rand() < 0.5 ? 'ann' : 'bob'
        const roll = rand()
        if (roll < 0.4) {
          const len = 1 + randInt(rand, 20)
          store.append({ agent, seq: next[agent]!, lamport: step + 1, originLeft: store.size === 0 ? null : store.get(store.size - 1).id, originRight: null, content: 'abcdefghijklmnopqrstuvwxyz'.slice(0, len), len, deleted: rand() < 0.3 })
          next[agent]! += len
        } else if (roll < 0.75) {
          const text = 'xyz'.slice(0, 1 + randInt(rand, 3))
          type(store, agent, next[agent]!, step + 1, randInt(rand, store.size + 1), text)
          next[agent]! += text.length
        } else if (store.size > 0) {
          store.markDeleted(store.get(randInt(rand, store.size)).id)
        }
      }
      tree.checkInvariants()
      store.verify()
    }
  })

  it('takes one long stretch with emoji without walking it from the start for every run', () => {
    const tree = new TreeStore()
    const len = 200_000
    const content = '😀a'.repeat(len / 2)
    const start = performance.now()
    tree.append({ agent: 'ann', seq: 0, lamport: 1, originLeft: null, originRight: null, content, len, deleted: false })
    const ms = performance.now() - start
    expect(tree.size).toBe(len)
    expect(tree.text()).toBe(content)
    expect(tree.get(len - 1).content).toBe('a')
    expect(tree.get(len - 2).content).toBe('😀')
    tree.checkInvariants()
    // 3,125 runs. Walking the text from its start for each would read 300 million units. Far under a second as built.
    expect(ms).toBeLessThan(2000)
  })
})

describe('the checked store', () => {
  it('passes an append on to both stores and compares them', () => {
    const { store } = checkedTree(TINY)
    store.append(stretch('ann', 0, 'hello world'))
    expect(store.text()).toBe('hello world')
    expect(() => store.append(stretch('ann', 5, 'x'))).toThrow(/duplicate/)
    // A store that drops what it is given is found out at once.
    const lazy = new TreeStore()
    lazy.append = () => {}
    expect(() => new CheckedStore(lazy).append(stretch('ann', 0, 'a'))).toThrow(/checked store/)
  })
})
