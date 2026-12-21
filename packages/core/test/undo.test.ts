import { describe, expect, it } from 'vitest'
import { Doc, SimNetwork, UNDO_LIMIT, UndoManager, idKey, mulberry32, nextSeq, pick, randInt, sameIds } from '../src/index.ts'
import type { Op } from '../src/index.ts'

const sync = (a: Doc, b: Doc): void => {
  a.mergeFrom(b)
  b.mergeFrom(a)
}

/** A local insert, recorded as one action. */
const type = (doc: Doc, undo: UndoManager, pos: number, text: string): Op[] => {
  const ops = doc.insert(pos, text)
  undo.record(ops)
  return ops
}

/** A local delete, recorded as one action. What it removes is read before the delete, as an editor would. */
const remove = (doc: Doc, undo: UndoManager, pos: number, count: number): Op[] => {
  const removed = [{ anchor: doc.anchorAt(pos), text: [...doc.text()].slice(pos, pos + count).join('') }]
  const ops = doc.delete(pos, count)
  undo.record(ops, removed)
  return ops
}

describe('undo and redo on one replica', () => {
  it('takes back typed text and puts it back', () => {
    const doc = new Doc('ann')
    const undo = new UndoManager(doc)
    type(doc, undo, 0, 'hello')
    expect(undo.undo()).toHaveLength(5)
    expect(doc.text()).toBe('')
    expect(undo.redo()).toHaveLength(5)
    expect(doc.text()).toBe('hello')
  })

  it('brings back deleted text and removes it again', () => {
    const doc = new Doc('ann')
    const undo = new UndoManager(doc)
    doc.insert(0, 'hello')
    remove(doc, undo, 1, 3)
    expect(doc.text()).toBe('ho')
    undo.undo()
    expect(doc.text()).toBe('hello')
    undo.redo()
    expect(doc.text()).toBe('ho')
  })

  it('keeps an emoji with a skin tone whole', () => {
    const wave = '\u{1F44B}\u{1F3FD}'
    expect([...wave]).toHaveLength(2)
    const doc = new Doc('ann')
    const undo = new UndoManager(doc)
    type(doc, undo, 0, 'a')
    type(doc, undo, 1, wave)
    undo.undo()
    expect(doc.text()).toBe('a')
    undo.redo()
    expect(doc.text()).toBe(`a${wave}`)
    remove(doc, undo, 1, 2)
    expect(doc.text()).toBe('a')
    undo.undo()
    expect(doc.text()).toBe(`a${wave}`)
    undo.redo()
    expect(doc.text()).toBe('a')
  })

  it('returns no ops and changes nothing when the list is empty', () => {
    const doc = new Doc('ann')
    const undo = new UndoManager(doc)
    doc.insert(0, 'kept')
    expect(undo.canUndo).toBe(false)
    expect(undo.canRedo).toBe(false)
    expect(undo.undo()).toEqual([])
    expect(undo.redo()).toEqual([])
    expect(doc.text()).toBe('kept')
    expect(doc.allOps()).toHaveLength(4)
  })

  it(`keeps the last ${UNDO_LIMIT} actions and drops the oldest`, () => {
    const doc = new Doc('ann')
    const undo = new UndoManager(doc)
    for (let n = 0; n <= UNDO_LIMIT; n++) type(doc, undo, doc.length, 'x')
    expect(doc.length).toBe(UNDO_LIMIT + 1)
    for (let n = 0; n < UNDO_LIMIT; n++) expect(undo.undo()).toHaveLength(1)
    expect(undo.undo()).toEqual([])
    expect(doc.text()).toBe('x')
  })

  it('takes a smaller limit', () => {
    const doc = new Doc('ann')
    const undo = new UndoManager(doc, { limit: 2 })
    for (const ch of 'abc') type(doc, undo, doc.length, ch)
    undo.undo()
    undo.undo()
    expect(undo.undo()).toEqual([])
    expect(doc.text()).toBe('a')
    expect(() => new UndoManager(doc, { limit: 0 })).toThrow(RangeError)
  })

  it('clears the redo list on a new local action, and not on undo or redo', () => {
    const doc = new Doc('ann')
    const undo = new UndoManager(doc)
    type(doc, undo, 0, 'a')
    type(doc, undo, 1, 'b')
    type(doc, undo, 2, 'c')
    undo.undo()
    undo.undo()
    expect(doc.text()).toBe('a')
    undo.redo()
    expect(undo.canRedo).toBe(true)
    undo.redo()
    expect(doc.text()).toBe('abc')
    undo.undo()
    type(doc, undo, 2, 'z')
    expect(undo.canRedo).toBe(false)
    expect(undo.redo()).toEqual([])
    expect(doc.text()).toBe('abz')
  })

  it('undoes a replace, a delete and an insert recorded together, in one step', () => {
    const doc = new Doc('ann')
    const undo = new UndoManager(doc)
    doc.insert(0, 'hello')
    const removed = [{ anchor: doc.anchorAt(1), text: 'ell' }]
    undo.record([...doc.delete(1, 3), ...doc.insert(1, 'ipp')], removed)
    expect(doc.text()).toBe('hippo')
    undo.undo()
    expect(doc.text()).toBe('hello')
    expect(undo.canUndo).toBe(false)
    undo.redo()
    expect(doc.text()).toBe('hippo')
  })

  it('undoes an insert whose character was deleted and brought back by an undo', () => {
    const doc = new Doc('ann')
    const undo = new UndoManager(doc)
    type(doc, undo, 0, 'abc')
    remove(doc, undo, 1, 1)
    undo.undo()
    expect(doc.text()).toBe('abc')
    // The "b" on screen is a new character with a new ID. Undoing the typing must still take it.
    undo.undo()
    expect(doc.text()).toBe('')
    undo.redo()
    expect(doc.text()).toBe('abc')
    undo.redo()
    expect(doc.text()).toBe('ac')
  })

  it('puts text back after a character that an earlier undo brought back', () => {
    const doc = new Doc('ann')
    const undo = new UndoManager(doc)
    doc.insert(0, 'apqs')
    remove(doc, undo, 2, 1)
    remove(doc, undo, 1, 2)
    expect(doc.text()).toBe('a')
    undo.undo()
    expect(doc.text()).toBe('aps')
    // The "q" was deleted from behind the old "p". It belongs behind the new "p", not at the end.
    undo.undo()
    expect(doc.text()).toBe('apqs')
  })

  it('walks back through every state and forward again, on 200 seeds', () => {
    for (let seed = 0; seed < 200; seed++) {
      const rand = mulberry32(seed)
      const doc = new Doc('ann')
      const undo = new UndoManager(doc)
      doc.insert(0, 'base text')
      const states = [doc.text()]
      for (let n = 0; n < 30; n++) {
        if (doc.length === 0 || rand() < 0.6) {
          let text = ''
          for (let k = 1 + randInt(rand, 4); k > 0; k--) text += pick(rand, ['a', 'b', 'c', '\u{1F600}', '\n'])
          type(doc, undo, randInt(rand, doc.length + 1), text)
        } else {
          const pos = randInt(rand, doc.length)
          remove(doc, undo, pos, 1 + randInt(rand, Math.min(4, doc.length - pos)))
        }
        states.push(doc.text())
        // Step back a few actions and forward again now and then, so later actions meet text an undo brought back.
        if (rand() < 0.2) {
          const back = 1 + randInt(rand, Math.min(3, states.length - 1))
          for (let k = 1; k <= back; k++) {
            undo.undo()
            expect(doc.text(), `seed ${seed}`).toBe(states[states.length - 1 - k])
          }
          for (let k = back - 1; k >= 0; k--) {
            undo.redo()
            expect(doc.text(), `seed ${seed}`).toBe(states[states.length - 1 - k])
          }
        }
      }
      for (let k = states.length - 2; k >= 0; k--) {
        undo.undo()
        expect(doc.text(), `seed ${seed}`).toBe(states[k])
      }
      expect(undo.canUndo).toBe(false)
      for (let k = 1; k < states.length; k++) {
        undo.redo()
        expect(doc.text(), `seed ${seed}`).toBe(states[k])
      }
      expect(undo.canRedo).toBe(false)
    }
  })
})

describe('what can be recorded', () => {
  it('refuses the ops of another agent', () => {
    const a = new Doc('ann')
    const b = new Doc('bob')
    const undo = new UndoManager(a)
    const ops = b.insert(0, 'x')
    a.applyAll(ops)
    expect(() => undo.record(ops)).toThrow(/local/)
    expect(undo.canUndo).toBe(false)
  })

  it('refuses a delete without the text it removed', () => {
    const doc = new Doc('ann')
    const undo = new UndoManager(doc)
    doc.insert(0, 'abc')
    const anchor = doc.anchorAt(0)
    expect(() => undo.record(doc.delete(0, 2))).toThrow(RangeError)
    expect(() => undo.record(doc.delete(0, 1), [{ anchor, text: 'cc' }])).toThrow(RangeError)
    expect(undo.canUndo).toBe(false)
  })

  it('refuses a removed run with an insert in the middle of its deletes', () => {
    const doc = new Doc('ann')
    const undo = new UndoManager(doc)
    doc.insert(0, 'abc')
    const removed = [{ anchor: doc.anchorAt(0), text: 'ab' }]
    const ops = [...doc.delete(0, 1), ...doc.insert(0, 'x'), ...doc.delete(1, 1)]
    expect(() => undo.record(ops, removed)).toThrow(RangeError)
    expect(undo.canUndo).toBe(false)
  })

  it('ignores an action with no ops', () => {
    const doc = new Doc('ann')
    const undo = new UndoManager(doc)
    type(doc, undo, 0, 'a')
    undo.undo()
    undo.record([])
    expect(undo.canUndo).toBe(false)
    expect(undo.canRedo).toBe(true)
  })
})

describe('undo with another replica editing', () => {
  it('removes only its own text when someone typed inside it', () => {
    const a = new Doc('ann')
    const b = new Doc('bob')
    const undo = new UndoManager(a)
    type(a, undo, 0, 'abc')
    sync(a, b)
    b.insert(1, 'X')
    sync(a, b)
    expect(a.text()).toBe('aXbc')
    undo.undo()
    sync(a, b)
    expect(a.text()).toBe('X')
    expect(b.text()).toBe('X')
  })

  it('puts the text back around what the other typed on redo', () => {
    const a = new Doc('ann')
    const b = new Doc('bob')
    const undo = new UndoManager(a)
    type(a, undo, 0, 'abc')
    sync(a, b)
    b.insert(1, 'X')
    sync(a, b)
    undo.undo()
    undo.redo()
    sync(a, b)
    expect(a.text()).toBe('aXbc')
    expect(b.text()).toBe('aXbc')
  })

  it('brings back its own deleted character when the others around it are gone', () => {
    const a = new Doc('ann')
    const b = new Doc('bob')
    const undo = new UndoManager(a)
    a.insert(0, 'abc')
    sync(a, b)
    remove(a, undo, 1, 1)
    b.delete(2, 1)
    b.delete(0, 1)
    sync(a, b)
    expect(a.text()).toBe('')
    undo.undo()
    sync(a, b)
    expect(a.text()).toBe('b')
    expect(b.text()).toBe('b')
  })

  it('redoes typing next to text that arrived after the undo', () => {
    const a = new Doc('ann')
    const b = new Doc('bob')
    const undo = new UndoManager(a)
    type(a, undo, 0, 'ab')
    undo.undo()
    sync(a, b)
    b.insert(0, 'X')
    sync(a, b)
    undo.redo()
    sync(a, b)
    expect(a.text()).toBe(b.text())
    expect([...a.text()].sort().join('')).toBe('Xab')
    expect(a.text()).toContain('ab')
    expect(sameIds(a.itemIds(), b.itemIds())).toBe(true)
  })

  it('skips characters someone else already deleted, and redo does not bring those back', () => {
    const a = new Doc('ann')
    const b = new Doc('bob')
    const undo = new UndoManager(a)
    type(a, undo, 0, 'abc')
    sync(a, b)
    b.delete(1, 1)
    sync(a, b)
    expect(undo.undo()).toHaveLength(2)
    expect(a.text()).toBe('')
    undo.redo()
    sync(a, b)
    expect(a.text()).toBe('ac')
    expect(b.text()).toBe('ac')
  })

  it('counts an undo with nothing left to delete as one step', () => {
    const a = new Doc('ann')
    const b = new Doc('bob')
    const undo = new UndoManager(a)
    type(a, undo, 0, 'x')
    type(a, undo, 1, 'y')
    sync(a, b)
    b.delete(1, 1)
    sync(a, b)
    expect(undo.undo()).toEqual([])
    expect(a.text()).toBe('x')
    expect(undo.undo()).toHaveLength(1)
    expect(a.text()).toBe('')
    undo.redo()
    expect(a.text()).toBe('x')
    expect(undo.redo()).toEqual([])
    expect(a.text()).toBe('x')
  })

  it('never undoes what another replica did', () => {
    const a = new Doc('ann')
    const b = new Doc('bob')
    const undo = new UndoManager(a)
    type(a, undo, 0, 'mine')
    sync(a, b)
    b.insert(4, ' theirs')
    b.delete(0, 1)
    sync(a, b)
    expect(a.text()).toBe('ine theirs')
    undo.undo()
    expect(undo.undo()).toEqual([])
    sync(a, b)
    expect(b.text()).toBe(' theirs')
  })
})

// Like the convergence fuzzer in fuzz.test.ts, with undo and redo among the steps.
describe('undo under a random network', () => {
  const ALPHABET = ['a', 'b', 'c', 'x', '\u00e9', '\u{1F600}']

  const run = (seed: number): { texts: string[]; undos: number; redos: number } => {
    const rand = mulberry32(seed)
    const replicas = 2 + randInt(rand, 3)
    const net = new SimNetwork({ replicas })
    const managers = net.docs.map((doc) => new UndoManager(doc))
    let undos = 0
    let redos = 0
    for (let step = 0; step < 220; step++) {
      const roll = rand()
      const r = randInt(rand, replicas)
      const doc = net.docs[r]!
      const manager = managers[r]!
      if (roll < 0.25) {
        const before = doc.allOps().length
        if (doc.length === 0 || rand() < 0.65) {
          let text = ''
          for (let n = 1 + randInt(rand, 3); n > 0; n--) text += pick(rand, ALPHABET)
          net.step({ t: 'ins', r, pos: randInt(rand, doc.length + 1), text })
          manager.record(doc.allOps().slice(before))
        } else {
          const pos = randInt(rand, doc.length)
          const len = 1 + randInt(rand, Math.min(3, doc.length - pos))
          const removed = [{ anchor: doc.anchorAt(pos), text: [...doc.text()].slice(pos, pos + len).join('') }]
          net.step({ t: 'del', r, pos, len })
          manager.record(doc.allOps().slice(before), removed)
        }
      } else if (roll < 0.45) {
        const version = doc.version()
        const visible = new Set(doc.visibleIds().map(idKey))
        const back = rand() < 0.6
        const ops = back ? manager.undo() : manager.redo()
        if (ops.length > 0) back ? undos++ : redos++
        ops.forEach((op, i) => {
          // The rule the relay checks: each op is the next one from its agent.
          expect(op.id, `seed ${seed}`).toEqual({ agent: doc.agent, seq: nextSeq(version, doc.agent) + i })
          if (op.kind !== 'del') return
          expect(op.target.agent, `seed ${seed}: undo deleted a character of ${op.target.agent}`).toBe(doc.agent)
          expect(visible.has(idKey(op.target)), `seed ${seed}: undo deleted a character that was already gone`).toBe(true)
        })
        net.send(r, ops)
      } else if (roll < 0.9) {
        const links: Array<[number, number]> = []
        for (let from = 0; from < replicas; from++) {
          for (let to = 0; to < replicas; to++) if (net.queue(from, to).length > 0) links.push([from, to])
        }
        if (links.length === 0) continue
        const [from, to] = pick(rand, links)
        const op = pick(rand, net.queue(from, to))
        net.step({ t: roll < 0.82 ? 'deliver' : 'dup', from, to, op: idKey(op.id) })
      } else {
        const a = randInt(rand, replicas)
        const b = (a + 1 + randInt(rand, replicas - 1)) % replicas
        net.step({ t: net.isUp(a, b) ? 'cut' : 'heal', a, b })
      }
    }
    net.settle()
    const [first, ...rest] = net.docs
    for (const doc of rest) {
      expect(doc.pendingCount, `seed ${seed}`).toBe(0)
      expect(doc.text(), `seed ${seed}`).toBe(first!.text())
      expect(sameIds(doc.itemIds(), first!.itemIds()), `seed ${seed}`).toBe(true)
    }
    return { texts: net.docs.map((doc) => doc.text()), undos, redos }
  }

  it('converges on 300 seeds, and undo deletes only its own visible characters', () => {
    let undos = 0
    let redos = 0
    for (let seed = 0; seed < 300; seed++) {
      const result = run(seed)
      undos += result.undos
      redos += result.redos
    }
    // The run is only worth trusting if undo and redo did real work in it.
    expect(undos).toBeGreaterThan(1000)
    expect(redos).toBeGreaterThan(300)
  })

  it('gives the same result for the same seed', () => {
    expect(run(11)).toEqual(run(11))
  })
})
