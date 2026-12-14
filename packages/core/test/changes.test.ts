import { describe, expect, it } from 'vitest'
import { Doc, SimNetwork, fugueMaxIntegrate, generate, rgaIntegrate } from '../src/index.ts'
import type { TextChange } from '../src/index.ts'

/** Keep a plain buffer in step with a document, the way an editor would. */
const mirror = (doc: Doc): { text: () => string; changes: TextChange[] } => {
  const chars: string[] = []
  const changes: TextChange[] = []
  doc.onChange((c) => {
    changes.push(c)
    if (c.kind === 'ins') chars.splice(c.pos, 0, c.text)
    else if (c.kind === 'del') chars.splice(c.pos, 1)
    else chars.splice(0, chars.length, ...c.text)
  })
  return { text: () => chars.join(''), changes }
}

describe('change listener', () => {
  it('reports local and remote edits with visible positions', () => {
    const a = new Doc('ann')
    const b = new Doc('bob')
    const seen = mirror(b)
    b.applyAll(a.insert(0, 'héy'))
    b.insert(3, '!')
    b.applyAll(a.delete(1, 1))
    expect(seen.text()).toBe('hy!')
    expect(seen.changes.map((c) => [c.kind, c.kind === 'load' ? -1 : c.pos, c.local])).toEqual([
      ['ins', 0, false],
      ['ins', 1, false],
      ['ins', 2, false],
      ['ins', 3, true],
      ['del', 1, false],
    ])
  })

  it('reports nothing for a delete of a character that is already deleted', () => {
    const a = new Doc('ann')
    const b = new Doc('bob')
    b.applyAll(a.insert(0, 'x'))
    const seen = mirror(b)
    b.delete(0, 1)
    b.applyAll(a.delete(0, 1))
    expect(seen.changes).toHaveLength(1)
    expect(b.text()).toBe('')
  })

  it('reports buffered ops when they are finally applied', () => {
    const a = new Doc('ann')
    const [first, second] = a.insert(0, 'ab')
    const b = new Doc('bob')
    const seen = mirror(b)
    b.apply(second!)
    expect(seen.changes).toHaveLength(0)
    b.apply(first!)
    expect(seen.text()).toBe('ab')
  })

  it('calls listeners after the op is counted in the version, the heads and the log', () => {
    const d = new Doc('ann')
    const seen: unknown[] = []
    d.onChange((c) => seen.push([c.kind === 'load' ? -1 : c.op.id.seq, d.version(), d.heads(), d.allOps().length, d.text()]))
    d.insert(0, 'ab')
    d.delete(0, 1)
    expect(seen).toEqual([
      [0, { ann: 1 }, [{ agent: 'ann', seq: 0 }], 1, 'a'],
      [1, { ann: 2 }, [{ agent: 'ann', seq: 1 }], 2, 'ab'],
      [2, { ann: 3 }, [{ agent: 'ann', seq: 2 }], 3, 'b'],
    ])
  })

  it('stops after unsubscribe', () => {
    const d = new Doc('ann')
    let calls = 0
    const stop = d.onChange(() => calls++)
    d.insert(0, 'a')
    stop()
    d.insert(1, 'b')
    expect(calls).toBe(1)
  })

  it('tells settled listeners once per call that changed the text, after its changes', () => {
    const a = new Doc('ann')
    const b = new Doc('bob')
    const log: string[] = []
    b.onChange((c) => log.push(c.kind))
    b.onSettled(() => log.push(`settled ${b.text()}`))
    const typed = a.insert(0, 'abc')
    b.applyAll(typed)
    b.apply(a.delete(1, 1)[0]!)
    b.insert(2, 'xy')
    b.delete(0, 2)
    b.mergeFrom(a)
    expect(log).toEqual(['ins', 'ins', 'ins', 'settled abc', 'del', 'settled ac', 'ins', 'ins', 'settled acxy', 'del', 'del', 'settled xy'])
  })

  it('tells settled listeners nothing when a call leaves the text as it was', () => {
    const a = new Doc('ann')
    const [first, second] = a.insert(0, 'ab')
    const b = new Doc('bob')
    let settled = 0
    b.onSettled(() => settled++)
    b.applyAll([])
    b.apply(second!)
    expect(settled).toBe(0)
    b.apply(first!)
    expect(settled).toBe(1)
    b.applyAll([first!, second!])
    b.delete(0, 0)
    b.insert(0, '')
    b.delete(0, 1)
    b.applyAll(a.delete(0, 1))
    expect(settled).toBe(2)
  })

  it('tells settled listeners with no change listener attached, and stops after unsubscribe', () => {
    const d = new Doc('ann')
    let settled = 0
    const stop = d.onSettled(() => settled++)
    d.insert(0, 'ab')
    stop()
    d.insert(2, 'c')
    expect(settled).toBe(1)
  })

  it('tells settled listeners once for a snapshot and the waiting ops it releases', () => {
    const a = new Doc('ann')
    a.insert(0, 'ab')
    const snapshot = a.snapshot()
    const later = a.insert(2, 'c')
    const b = new Doc('bob')
    const log: string[] = []
    b.onChange((c) => log.push(c.kind))
    b.onSettled(() => log.push(`settled ${b.text()}`))
    b.applyAll(later)
    b.loadSnapshot(snapshot)
    expect(log).toEqual(['load', 'ins', 'settled abc'])
  })

  it('tells settled listeners when a change listener throws, and a later call settles again', () => {
    const a = new Doc('ann')
    const b = new Doc('bob')
    let settled = 0
    let fail = true
    b.onChange(() => {
      if (fail) throw new Error('listener failed')
    })
    b.onSettled(() => settled++)
    expect(() => b.applyAll(a.insert(0, 'a'))).toThrow('listener failed')
    expect(settled).toBe(1)
    fail = false
    b.applyAll(a.insert(1, 'b'))
    expect(settled).toBe(2)
  })

  it('lets a settled listener edit the document, which settles again', () => {
    const d = new Doc('ann')
    const seen: string[] = []
    d.onSettled(() => {
      seen.push(d.text())
      if (d.length === 1) d.insert(1, '!')
    })
    d.insert(0, 'a')
    expect(seen).toEqual(['a', 'a!'])
  })

  for (const integrate of [rgaIntegrate, fugueMaxIntegrate]) {
    it(`replaying the changes rebuilds the text on 200 fuzz seeds (${integrate.algorithm})`, () => {
      for (let seed = 0; seed < 200; seed++) {
        const run = generate(seed, { integrate })
        const net = new SimNetwork({ replicas: run.replicas, integrate })
        const mirrors = net.docs.map(mirror)
        for (const e of run.events) net.step(e)
        net.settle()
        net.docs.forEach((d, i) => expect(mirrors[i]!.text(), `seed ${seed} ${d.agent}`).toBe(d.text()))
      }
    })
  }
})
