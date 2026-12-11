import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { StoreMismatch } from '../fuzz/checked-store.ts'
import type { Id, Item } from '../src/index.ts'
import type { TreeStoreOptions } from '../src/store/tree.ts'
import { TINY, checkedTree, id, type } from './store-helpers.ts'

// A random editing session played against a tree inside a checked store, so
// every call is compared with the linear store. The commands mimic what a
// document does to its store (typing runs, typing on, inserts inside runs,
// deletes forward and backward) and add items a document never makes but the
// interface allows.
type Cmd =
  | { t: 'type'; agent: number; at: number; text: string }
  | { t: 'more'; text: string }
  | { t: 'del'; at: number; count: number; back: boolean }
  | { t: 'tick'; agent: number }
  | { t: 'odd'; agent: number; at: number; content: string; deleted: boolean; loose: boolean }
  | { t: 'probe'; at: number }

const AGENTS = ['ann', 'bob', 'cat', 'dan']
const agent = fc.integer({ min: 0, max: AGENTS.length - 1 })
const at = fc.nat()
// "😀" and "𝄞" are surrogate pairs: one item, two UTF-16 units.
const text = fc.string({ unit: fc.constantFrom('a', 'b', 'é', '😀', '𝄞'), minLength: 1, maxLength: 12 })

const cmdArb: fc.Arbitrary<Cmd> = fc.oneof(
  { weight: 5, arbitrary: fc.record({ t: fc.constant('type' as const), agent, at, text }) },
  { weight: 4, arbitrary: fc.record({ t: fc.constant('more' as const), text }) },
  { weight: 4, arbitrary: fc.record({ t: fc.constant('del' as const), at, count: fc.integer({ min: 1, max: 5 }), back: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('tick' as const), agent }) },
  {
    weight: 1,
    arbitrary: fc.record({
      t: fc.constant('odd' as const),
      agent,
      at,
      content: fc.constantFrom('x', 'ab', 'a😀', '\ud83d', '\ude00'),
      deleted: fc.boolean(),
      loose: fc.boolean(),
    }),
  },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('probe' as const), at }) },
)

/** Run a call that may be out of range. Both stores must then throw the same RangeError. */
const mayThrow = (call: () => unknown): void => {
  try {
    call()
  } catch (err) {
    if (!(err instanceof RangeError)) throw err
  }
}

const play = (cmds: readonly Cmd[], options: TreeStoreOptions): ReturnType<typeof checkedTree> => {
  const pair = checkedTree(options)
  const { tree, store } = pair
  const nextSeq = AGENTS.map(() => 0)
  let lamport = 0
  let last: { agent: number; id: Id } | undefined

  const typeAt = (who: number, raw: number, chars: string): void => {
    const n = [...chars].length
    type(store, AGENTS[who]!, nextSeq[who]!, lamport + 1, raw, chars)
    nextSeq[who]! += n
    lamport += n
    last = { agent: who, id: id(AGENTS[who]!, nextSeq[who]! - 1) }
  }

  cmds.forEach((cmd, step) => {
    switch (cmd.t) {
      case 'type':
        typeAt(cmd.agent, cmd.at % (store.size + 1), cmd.text)
        break
      case 'more':
        // The last typist carries on where they stopped. This extends their
        // run unless something else happened in between.
        if (last === undefined) typeAt(0, 0, cmd.text)
        else typeAt(last.agent, store.indexOfId(last.id) + 1, cmd.text)
        break
      case 'del':
        for (let n = 0; n < cmd.count && store.size > 0; n++) {
          const raw = (((cmd.at + (cmd.back ? -n : n)) % store.size) + store.size) % store.size
          store.markDeleted(store.get(raw).id)
        }
        break
      case 'tick':
        // An op of this agent that adds no item, as a delete is in a document.
        nextSeq[cmd.agent]!++
        lamport++
        break
      case 'odd': {
        const raw = cmd.at % (store.size + 1)
        const odd: Item = {
          id: id(AGENTS[cmd.agent]!, nextSeq[cmd.agent]!++),
          content: cmd.content,
          originLeft: cmd.loose || raw === 0 ? null : store.get(raw - 1).id,
          originRight: cmd.loose || raw === store.size ? null : store.get(raw).id,
          lamport: ++lamport,
          deleted: cmd.deleted,
        }
        store.insertAt(raw, odd)
        break
      }
      case 'probe': {
        const raw = cmd.at % (store.size + 2)
        mayThrow(() => store.get(raw))
        mayThrow(() => store.get(-1 - raw))
        mayThrow(() => store.rawIndexOfVisible(raw))
        mayThrow(() => store.visibleIndexOfRaw(raw))
        for (const name of [...AGENTS, 'eve']) {
          store.byId(id(name, cmd.at % 50))
          store.indexOfId(id(name, cmd.at % 50))
        }
        break
      }
    }
    if (step % 500 === 499) {
      store.verify()
      tree.checkInvariants()
    }
  })
  store.verify()
  tree.checkInvariants()
  return pair
}

const SHAPES: Array<[name: string, options: TreeStoreOptions]> = [
  ['width 4, runs of at most 4', TINY],
  ['width 4, runs of at most 64', { width: 4 }],
  ['default width and run length', {}],
]

describe('tree store against the linear store', () => {
  for (const [name, options] of SHAPES) {
    it(`gives the same answer to every call in a long random session (${name})`, () => {
      fc.assert(
        // Without `size: 'max'` fast-check keeps arrays to about ten entries.
        fc.property(fc.array(cmdArb, { minLength: 1, maxLength: 1500, size: 'max' }), (cmds) => {
          play(cmds, options)
        }),
        { numRuns: 30 },
      )
    })
  }

  it('builds a tree several levels deep in a session of a few thousand calls', () => {
    // Guards the property above against quietly testing only shallow trees.
    const cmds = fc.sample(fc.array(cmdArb, { minLength: 1500, maxLength: 1500 }), { seed: 7, numRuns: 1 })[0]!
    const { tree, store } = play(cmds, TINY)
    expect(store.size).toBeGreaterThan(3000)
    expect(tree.stats().height).toBeGreaterThanOrEqual(5)
  })

  it('reports a mismatch as a StoreMismatch, not as a RangeError', () => {
    expect(new StoreMismatch('x')).not.toBeInstanceOf(RangeError)
  })
})
