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
