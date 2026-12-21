import { describe, expect, it } from 'vitest'
import { Doc, rgaIntegrate, sameIds } from '../src/index.ts'
import type { Op } from '../src/index.ts'

const sync = (a: Doc, b: Doc): void => {
  a.mergeFrom(b)
  b.mergeFrom(a)
}

describe('local edits', () => {
  it('inserts and deletes text', () => {
    const d = new Doc('ann')
    d.insert(0, 'hello')
    d.insert(5, ' world')
    d.delete(0, 1)
    d.insert(0, 'H')
    expect(d.text()).toBe('Hello world')
    expect(d.length).toBe(11)
  })

  it('gives each op a unique, contiguous (agent, seq) id', () => {
    const d = new Doc('ann')
    const ops = [...d.insert(0, 'ab'), ...d.delete(1, 1), ...d.insert(1, 'c')]
    expect(ops.map((o) => o.id.seq)).toEqual([0, 1, 2, 3])
    expect(new Set(ops.map((o) => o.id.agent))).toEqual(new Set(['ann']))
  })

  it('raises the Lamport clock past every op it has seen', () => {
    const a = new Doc('ann')
    const b = new Doc('bob')
    b.applyAll(a.insert(0, 'xyz'))
    const [op] = b.insert(0, 'q')
    expect(op!.lamport).toBe(4)
  })

  it('rejects positions outside the text', () => {
    const d = new Doc('ann')
    expect(() => d.insert(1, 'x')).toThrow(RangeError)
    expect(() => d.delete(0, 1)).toThrow(RangeError)
  })

  it('records originRight, parents and pos for later algorithms', () => {
    const d = new Doc('ann')
    d.insert(0, 'ac')
    const [op] = d.insert(1, 'b')
    expect(op).toMatchObject({ kind: 'ins', pos: 1, originLeft: { agent: 'ann', seq: 0 }, originRight: { agent: 'ann', seq: 1 } })
    expect(op!.parents).toEqual([{ agent: 'ann', seq: 1 }])
  })
})

describe('merge', () => {
  it('merges ops from agents named like built in object members', () => {
    for (const agent of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      const a = new Doc(agent)
      a.insert(0, 'hi')
      const b = new Doc('bob')
      b.insert(0, '!')
      sync(a, b)
      expect(a.text(), agent).toBe(b.text())
      expect(b.text(), agent).toHaveLength(3)
      expect(a.opsSince(JSON.parse(JSON.stringify(b.version()))), agent).toEqual([])
    }
  })

  it('converges two replicas that exchange all ops', () => {
    const a = new Doc('ann')
    const b = new Doc('bob')
    a.insert(0, 'abc')
    b.insert(0, 'xyz')
    sync(a, b)
    a.delete(1, 2)
    b.insert(3, '!')
    sync(a, b)
    expect(a.text()).toBe(b.text())
    expect(sameIds(a.itemIds(), b.itemIds())).toBe(true)
  })

  it('treats a duplicate op as a no-op', () => {
    const a = new Doc('ann')
    const b = new Doc('bob')
    const ops = a.insert(0, 'hi')
    expect(b.applyAll(ops)).toBe(2)
    expect(b.applyAll(ops)).toBe(0)
    expect(b.text()).toBe('hi')
  })

  it('buffers an op that arrives before its parents', () => {
    const a = new Doc('ann')
    const b = new Doc('bob')
    const ops = a.insert(0, 'abc')
    expect(b.apply(ops[2]!)).toBe(0)
    expect(b.apply(ops[1]!)).toBe(0)
    expect(b.pendingCount).toBe(2)
    expect(b.apply(ops[0]!)).toBe(3)
    expect(b.text()).toBe('abc')
    expect(b.pendingCount).toBe(0)
  })

  it('waits for a parent from another agent', () => {
    const a = new Doc('ann')
    const b = new Doc('bob')
    const c = new Doc('cat')
    const fromA = a.insert(0, 'a')
    b.applyAll(fromA)
    const fromB = b.insert(1, 'b')
    expect(c.applyAll(fromB)).toBe(0)
    expect(c.applyAll(fromA)).toBe(2)
    expect(c.text()).toBe('ab')
  })

  it('keeps an op buffered until the last thing it waits for arrives', () => {
    const a = new Doc('ann')
    const b = new Doc('bob')
    const [fromA] = a.insert(0, 'a')
    const [fromB] = b.insert(0, 'b')
    const c = new Doc('cat')
    c.applyAll([fromA!, fromB!])
    // Has both earlier ops as parents.
    const [fromC] = c.insert(2, 'c')
    for (const order of [
      [fromA!, fromB!],
      [fromB!, fromA!],
    ]) {
      const d = new Doc('dan')
      expect(d.apply(fromC!)).toBe(0)
      expect(d.apply(order[0]!)).toBe(1)
      expect(d.pendingCount).toBe(1)
      expect(d.apply(order[1]!)).toBe(2)
      expect(d.pendingCount).toBe(0)
      expect(d.text()).toBe(c.text())
    }
  })

  it('waits for the op before it and for a parent from another agent', () => {
    const a = new Doc('ann')
    const b = new Doc('bob')
    const [a0] = a.insert(0, 'a')
    b.apply(a0!)
    const [b0, b1] = b.insert(1, 'bc')
    const c = new Doc('cat')
    expect(c.apply(b1!)).toBe(0)
    expect(c.apply(b0!)).toBe(0)
    expect(c.pendingCount).toBe(2)
    expect(c.apply(a0!)).toBe(3)
    expect(c.text()).toBe('abc')
  })

  it('ignores a second copy of a buffered op', () => {
    const a = new Doc('ann')
    const ops = a.insert(0, 'ab')
    const b = new Doc('bob')
    expect(b.apply(ops[1]!)).toBe(0)
    expect(b.apply(ops[1]!)).toBe(0)
    expect(b.pendingCount).toBe(1)
    expect(b.apply(ops[0]!)).toBe(2)
    expect(b.text()).toBe('ab')
  })

  it('applies a long run of ops received backwards', () => {
    const a = new Doc('ann')
    const ops = a.insert(0, 'x'.repeat(30_000))
    a.delete(0, 10)
    const all = [...a.allOps()].reverse()
    const b = new Doc('bob')
    expect(b.applyAll(all)).toBe(all.length)
    expect(b.pendingCount).toBe(0)
    expect(b.text()).toBe(a.text())
    expect(ops.length).toBe(30_000)
  })

  it('never applies an op whose seq skips a number', () => {
    const a = new Doc('ann')
    const b = new Doc('bob')
    a.insert(0, 'a')
    const [second] = a.insert(1, 'b')
    // Strip parents so only the seq gap can hold it back.
    const orphan: Op = { ...second!, parents: [] }
    expect(b.apply(orphan)).toBe(0)
    expect(b.text()).toBe('')
  })

  it('keeps one tombstone when two replicas delete the same character', () => {
    const a = new Doc('ann')
    const b = new Doc('bob')
    b.applyAll(a.insert(0, 'abc'))
    a.delete(1, 1)
    b.delete(1, 1)
    sync(a, b)
    expect(a.text()).toBe('ac')
    expect(b.text()).toBe('ac')
    expect(a.itemIds()).toHaveLength(3)
    expect(sameIds(a.itemIds(), b.itemIds())).toBe(true)
  })

  it('refuses to merge documents with different orderings', () => {
    const a = new Doc('ann')
    const b = new Doc('bob', { integrate: Object.assign(() => 0, { algorithm: 'other' }) })
    expect(() => a.mergeFrom(b)).toThrow(/cannot merge/)
  })

  it('rejects malformed ops', () => {
    const d = new Doc('ann')
    expect(() => d.apply({ kind: 'ins' } as unknown as Op)).toThrow(TypeError)
  })

  it('rejects an insert that carries more or less than one code point', () => {
    const [op] = new Doc('ann').insert(0, 'x')
    for (const content of ['', 'xy', '\u{1F600}\u{1F600}', 'e\u0301']) {
      expect(() => new Doc('bob').apply({ ...op!, content }), JSON.stringify(content)).toThrow(TypeError)
    }
    const d = new Doc('bob')
    d.apply({ ...op!, content: '\u{1F600}' })
    expect(d.length).toBe(1)
  })
})

describe('RGA ordering', () => {
  const rga = { integrate: rgaIntegrate }

  it('puts the newer of two inserts at one spot first', () => {
    const a = new Doc('ann', rga)
    a.insert(0, 'ac')
    const b = new Doc('bob', rga)
    b.applyAll(a.allOps())
    b.insert(1, 'b') // lamport 3
    a.mergeFrom(b)
    expect(a.text()).toBe('abc')
  })

  it('breaks equal timestamps with the higher agent first', () => {
    const a = new Doc('ann', rga)
    const b = new Doc('bob', rga)
    a.insert(0, 'a')
    b.insert(0, 'b')
    sync(a, b)
    expect(a.text()).toBe('ba')
    expect(b.text()).toBe('ba')
  })

  it('does not interleave words typed forward at one spot', () => {
    const a = new Doc('ann', rga)
    const b = new Doc('bob', rga)
    a.insert(0, 'abc')
    b.insert(0, 'xyz')
    sync(a, b)
    expect(['abcxyz', 'xyzabc']).toContain(a.text())
  })
})

describe('isVisible', () => {
  it('is true for a character in the text and false once it is deleted', () => {
    const d = new Doc('ann')
    const [a, b] = d.insert(0, 'ab')
    expect(d.isVisible(a!.id)).toBe(true)
    d.delete(0, 1)
    expect(d.isVisible(a!.id)).toBe(false)
    expect(d.isVisible(b!.id)).toBe(true)
  })

  it('is false for a character that has not arrived', () => {
    const d = new Doc('ann')
    expect(d.isVisible({ agent: 'bob', seq: 0 })).toBe(false)
  })
})
