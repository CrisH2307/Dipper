import { describe, expect, it } from 'vitest'
import { fugueMaxTreeOrder } from '../fuzz/oracle-tree.ts'
import { Doc, check, fugueMaxIntegrate, generate, playScenario, sameIds, scenarios } from '../src/index.ts'
import type { CheckOptions, Integrate, Item, ItemStore } from '../src/index.ts'

const oracle = (doc: Doc) => fugueMaxTreeOrder(doc.allOps())

describe('FugueMax list form', () => {
  it('tags documents with its name', () => {
    expect(new Doc('ann', { integrate: fugueMaxIntegrate }).algorithm).toBe('fuguemax')
  })

  it('matches plain typing and deleting', () => {
    const d = new Doc('ann', { integrate: fugueMaxIntegrate })
    d.insert(0, 'hello')
    d.insert(5, ' world')
    d.delete(0, 1)
    d.insert(0, 'H')
    expect(d.text()).toBe('Hello world')
  })

  it('orders two concurrent inserts with the same origins by agent', () => {
    // Base "ac". Ann and Bob each insert between a and c without seeing the
    // other. Both inserts have the same two origins, so the lower agent goes first.
    const a = new Doc('ann', { integrate: fugueMaxIntegrate })
    const b = new Doc('bob', { integrate: fugueMaxIntegrate })
    a.insert(0, 'ac')
    b.mergeFrom(a)
    a.insert(1, 'b')
    b.insert(1, 'x')
    a.mergeFrom(b)
    b.mergeFrom(a)
    expect(a.text()).toBe(b.text())
    expect(a.text()).toBe('abxc')
  })

  it('throws on an item whose origin is unknown', () => {
    const d = new Doc('ann', { integrate: fugueMaxIntegrate })
    expect(() =>
      d.apply({ kind: 'ins', id: { agent: 'bob', seq: 0 }, parents: [], lamport: 1, pos: 0, content: 'x', originLeft: { agent: 'cat', seq: 0 }, originRight: null }),
    ).toThrow()
  })
})

describe('tree-form oracle', () => {
  it('agrees with the list form on the scenarios', () => {
    for (const scenario of Object.values(scenarios)) {
      for (const d of playScenario(scenario, fugueMaxIntegrate)) expect(sameIds(d.itemIds(), oracle(d))).toBe(true)
    }
  })

  it('agrees with the list form on 300 fuzz seeds', () => {
    const config: CheckOptions = { integrate: fugueMaxIntegrate, oracle }
    for (let seed = 0; seed < 300; seed++) {
      const run = generate(seed, config)
      const verdict = check(run.replicas, run.events, config)
      expect(verdict.ok, `seed ${seed}: ${verdict.reason}`).toBe(true)
    }
  })

  // The comparison is only worth trusting if it fails for an ordering that
  // converges but is not FugueMax. Both variants below converge.
  const variant = (tie: (a: string, b: string) => boolean, scan: (oright: number, right: number) => boolean): Integrate => {
    const integrate = (store: ItemStore, item: Item): number => {
      const leftOf = (it: Item): number => (it.originLeft === null ? -1 : store.indexOfId(it.originLeft))
      const rightOf = (it: Item): number => (it.originRight === null ? store.size : store.indexOfId(it.originRight))
      const left = leftOf(item)
      const right = rightOf(item)
      let dest = left + 1
      let scanning = false
      for (let i = dest; ; i++) {
        if (!scanning) dest = i
        if (i === store.size || i === right) break
        const other = store.get(i)
        const oleft = leftOf(other)
        if (oleft < left) break
        if (oleft === left) {
          const oright = rightOf(other)
          if (oright === right && tie(item.id.agent, other.id.agent)) break
          scanning = scan(oright, right)
        }
      }
      return dest
    }
    return Object.assign(integrate, { algorithm: 'variant' })
  }

  const firstOracleFailure = (integrate: Integrate): { converged: boolean; seed: number } => {
    let converged = true
    for (let seed = 0; seed < 100; seed++) {
      const run = generate(seed, { integrate })
      if (!check(run.replicas, run.events, { integrate }).ok) converged = false
      if (!check(run.replicas, run.events, { integrate, oracle }).ok) return { converged, seed }
    }
    return { converged, seed: -1 }
  }

  it('rejects a convergent ordering with the tie-break reversed', () => {
    const result = firstOracleFailure(variant((a, b) => a > b, (oright, right) => oright < right))
    expect(result.converged).toBe(true)
    expect(result.seed).toBeGreaterThanOrEqual(0)
  })

  it('rejects a convergent ordering with the right-origin rule reversed', () => {
    const result = firstOracleFailure(variant((a, b) => a < b, (oright, right) => oright > right))
    expect(result.converged).toBe(true)
    expect(result.seed).toBeGreaterThanOrEqual(0)
  })
})
