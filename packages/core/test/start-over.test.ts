import { describe, expect, it } from 'vitest'
import { Doc, UndoManager, fugueMaxIntegrate, mulberry32, randInt, rgaIntegrate } from '../src/index.ts'
import type { Integrate, Op, Snapshot, TextChange } from '../src/index.ts'

/** A snapshot as it arrives: through JSON. */
const wire = (doc: Doc): Snapshot => JSON.parse(JSON.stringify(doc.snapshot())) as Snapshot

/** The sum of a version: how many ops a document has applied. */
const count = (doc: Doc): number => Object.values(doc.version()).reduce((sum, seq) => sum + seq, 0)

/**
 * A relay and a client that was away. `relay` stands for the log: it holds
 * every op that reached it. The client saw the first ops, then both went on
 * apart. Returns what the relay would send: a snapshot and the ops after it.
 */
const apart = (integrate: Integrate = fugueMaxIntegrate) => {
  const relay = new Doc('relay', { integrate })
  const bob = new Doc('bob', { integrate })
  const ann = new Doc('ann', { integrate })
  bob.insert(0, 'shared text')
  relay.mergeFrom(bob)
  ann.mergeFrom(relay)
  // Ann types offline. Bob keeps typing through the relay.
  ann.insert(11, ' by ann')
  ann.delete(0, 1)
  bob.insert(0, 'Bob was here. ')
  relay.mergeFrom(bob)
  const snapshot = wire(relay)
  const after = bob.insert(bob.length, '!')
  relay.applyAll(after)
  return { relay, bob, ann, snapshot, after }
}

describe('Doc.startOver', () => {
  it('ends with everything the relay holds and everything this document held', () => {
    const { relay, ann, snapshot, after } = apart()
    const mine = ann.opsSince(relay.version())
    expect(mine).toHaveLength(8)
    expect(ann.startOver(snapshot, after)).toBe(true)

    const all = new Doc('all')
    all.mergeFrom(relay)
    all.applyAll(mine)
    expect(ann.text()).toBe(all.text())
    expect(ann.itemIds()).toEqual(all.itemIds())
    expect(ann.version()).toEqual(all.version())
    expect(ann.pendingCount).toBe(0)
    // What the relay lacks is exactly what was kept, ready to send.
    expect(ann.opsSince(relay.version())).toEqual(mine)
    relay.applyAll(ann.opsSince(relay.version()))
    expect(relay.text()).toBe(ann.text())
  })

  it('goes on under the same agent without using an ID twice, and with a clock past every op it holds', () => {
    const { relay, ann, snapshot, after } = apart()
    const before = ann.version().ann
    const newest = Math.max(...relay.allOps().map((op) => op.lamport), ...ann.allOps().map((op) => op.lamport))
    ann.startOver(snapshot, after)
    expect(ann.snapshot().maxLamport).toBe(newest)
    const [next] = ann.insert(0, '>')
    expect(next?.id).toEqual({ agent: 'ann', seq: before })
    // An op made after seeing the relay's ops must count as later than each of them.
    expect(next?.lamport).toBe(newest + 1)
    relay.applyAll(ann.opsSince(relay.version()))
    expect(relay.text()).toBe(ann.text())
    expect(relay.pendingCount).toBe(0)
  })

  it('tells the listeners the whole new text once, and keeps them', () => {
    const { ann, snapshot, after } = apart()
    const changes: TextChange[] = []
    let settled = 0
    ann.onChange((change) => changes.push(change))
    ann.onSettled(() => settled++)
    ann.startOver(snapshot, after)
    expect(changes).toEqual([{ kind: 'load', text: ann.text(), local: false }])
    expect(settled).toBe(1)
    ann.insert(0, 'x')
    expect(changes).toHaveLength(2)
    expect(changes[1]).toMatchObject({ kind: 'ins', pos: 0, text: 'x', local: true })
    expect(settled).toBe(2)
  })

  it('tells the listeners nothing when the visible text stays the same', () => {
    const relay = new Doc('relay')
    const ann = new Doc('ann')
    ann.insert(0, 'same')
    relay.mergeFrom(ann)
    // The relay learned of a delete of a character that Ann deleted too: new ops, same text.
    const bob = new Doc('bob')
    bob.mergeFrom(relay)
    relay.applyAll(bob.delete(0, 1))
    ann.delete(0, 1)
    const changes: TextChange[] = []
    ann.onChange((change) => changes.push(change))
    ann.startOver(wire(relay), [])
    expect(changes).toEqual([])
    expect(ann.text()).toBe('ame')
    expect(ann.version()).toEqual({ ann: 5, bob: 1 })
  })

  it('keeps every character under its ID, so a caret kept by ID is still on its character', () => {
    const { ann, snapshot, after } = apart()
    // Ann's text is "hared text by ann". Three carets: after "hared", after "by", at the very end.
    const carets = [5, 13, ann.length].map((pos) => ({ id: ann.anchorAt(pos), left: [...ann.text()][pos - 1] }))
    ann.startOver(snapshot, after)
    expect(ann.text()).toBe('Bob was here. hared text by ann!')
    for (const { id, left } of carets) {
      const pos = ann.posOfAnchor(id)
      expect(pos).toBeDefined()
      expect([...ann.text()][pos! - 1]).toBe(left)
      expect(ann.anchorAt(pos!)).toEqual(id)
    }
  })

  it('keeps ops that were waiting for an op that has not arrived', () => {
    const { relay, bob, ann, snapshot, after } = apart()
    // Two ops of Cy reach Ann out of order: the second waits for the first, which the relay does not have either.
    const cy = new Doc('cy')
    cy.mergeFrom(relay)
    const [first, second] = cy.insert(0, 'cy') as [Op, Op]
    ann.apply(second)
    expect(ann.pendingCount).toBe(1)
    ann.startOver(snapshot, after)
    expect(ann.pendingCount).toBe(1)
    expect(ann.apply(first)).toBe(2)
    bob.applyAll(ann.opsSince(bob.version()))
    expect(bob.text()).toBe(ann.text())
  })

  it('drops waiting ops that the relay already holds', () => {
    const { relay, ann, after } = apart()
    // The op after the snapshot reached Ann early, before the ops it builds on.
    ann.applyAll(after)
    expect(ann.pendingCount).toBe(1)
    ann.startOver(wire(relay), [])
    expect(ann.pendingCount).toBe(0)
    expect(ann.text()).toContain('!')
  })

  it('says no and changes nothing when this document began as a snapshot the relay no longer covers', () => {
    const { relay, snapshot } = apart()
    const ann = new Doc('ann')
    ann.loadSnapshot(wire(relay))
    ann.insert(0, 'mine ')
    const before = { text: ann.text(), version: ann.version(), ids: ann.itemIds(), ops: [...ann.allOps()] }
    // A relay that lost the end of its log: it is back at the older snapshot.
    expect(ann.startOver(snapshot, [])).toBe(false)
    expect({ text: ann.text(), version: ann.version(), ids: ann.itemIds(), ops: [...ann.allOps()] }).toEqual(before)
    // It still works as before.
    ann.insert(0, 'still ')
    expect(ann.text()).toBe(`still ${before.text}`)
  })

  it('throws and changes nothing for a snapshot of another ordering', () => {
    const { ann } = apart()
    const other = new Doc('bob', { integrate: rgaIntegrate })
    other.insert(0, 'rga')
    const text = ann.text()
    expect(() => ann.startOver(wire(other), [])).toThrow(/cannot load a rga snapshot/)
    expect(ann.text()).toBe(text)
  })

  it('throws when called from a change listener', () => {
    const { ann, snapshot, after } = apart()
    let error: unknown = null
    const stop = ann.onChange(() => {
      try {
        ann.startOver(snapshot, after)
      } catch (e) {
        error = e
      }
    })
    ann.insert(0, 'x')
    stop()
    expect(String(error)).toMatch(/while it is changing/)
  })

  it('keeps the ordering and the store of the document', () => {
    const { ann, relay, snapshot, after } = apart(rgaIntegrate)
    ann.startOver(snapshot, after)
    expect(ann.algorithm).toBe('rga')
    relay.applyAll(ann.opsSince(relay.version()))
    expect(relay.itemIds()).toEqual(ann.itemIds())
  })

  it('leaves the undo list working: it names characters by ID, and every one is still there', () => {
    const { relay, ann, snapshot, after } = apart()
    const undo = new UndoManager(ann)
    undo.record(ann.insert(ann.length, ' END'), [])
    ann.startOver(snapshot, after)
    expect(ann.text()).toContain(' END')
    const undone = undo.undo()
    expect(undone.length).toBe(4)
    expect(ann.text()).not.toContain(' END')
    relay.applyAll(ann.opsSince(relay.version()))
    expect(relay.text()).toBe(ann.text())
  })
})

describe.each([
  ['fuguemax', fugueMaxIntegrate],
  ['rga', rgaIntegrate],
])('Doc.startOver on random histories under %s', (_name, integrate) => {
  /**
   * Three writers edit and sometimes sync through a relay. At the end one of
   * them starts over from a snapshot the relay took at some earlier point and
   * the ops after it.
   */
  const run = (seed: number) => {
    const rand = mulberry32(seed)
    const relay = new Doc('relay', { integrate })
    const docs = ['ann', 'bob', 'cy'].map((name) => new Doc(name, { integrate }))
    let snapshot = wire(relay)
    let taken = 0
    for (let i = 0; i < 80; i++) {
      const doc = docs[randInt(rand, 3)] as Doc
      const roll = rand()
      if (roll < 0.5 || doc.length === 0) doc.insert(randInt(rand, doc.length + 1), [...'abc😀é'].slice(0, 1 + randInt(rand, 5)).join(''))
      else if (roll < 0.7) doc.delete(randInt(rand, doc.length), 1)
      else if (roll < 0.9) {
        // A full handshake with the relay, both ways.
        relay.mergeFrom(doc)
        doc.mergeFrom(relay)
      } else {
        snapshot = wire(relay)
        taken = relay.allOps().length
      }
    }
    return { relay, docs, snapshot, after: relay.allOps().slice(taken) }
  }

  it('equals a replica that applied the ops of both sides, on 300 seeds', () => {
    let kept = 0
    for (let seed = 0; seed < 300; seed++) {
      const { relay, docs, snapshot, after } = run(seed)
      const doc = docs[seed % 3] as Doc
      const mine = doc.opsSince(relay.version())
      kept += mine.length
      const all = new Doc('all', { integrate })
      all.mergeFrom(relay)
      all.applyAll(mine)
      const applied = count(doc)

      expect(doc.startOver(snapshot, after), `seed ${seed}`).toBe(true)
      expect(doc.text(), `seed ${seed}`).toBe(all.text())
      expect(doc.itemIds(), `seed ${seed}`).toEqual(all.itemIds())
      expect(doc.version(), `seed ${seed}`).toEqual(all.version())
      expect(doc.snapshot().maxLamport, `seed ${seed}`).toBe(all.snapshot().maxLamport)
      expect(doc.snapshot().runs, `seed ${seed}`).toEqual(all.snapshot().runs)
      expect(doc.pendingCount, `seed ${seed}`).toBe(0)
      expect(count(doc), `seed ${seed}`).toBeGreaterThanOrEqual(applied)
      // The handshake that follows: the relay takes what it lacks, in order, each op once.
      for (const op of doc.opsSince(relay.version())) expect(relay.apply(op), `seed ${seed}`).toBe(1)
      expect(relay.itemIds(), `seed ${seed}`).toEqual(doc.itemIds())
      // And the document goes on: a new edit reaches the relay.
      relay.applyAll(doc.insert(0, 'z'))
      expect(relay.text(), `seed ${seed}`).toBe(doc.text())
    }
    // The seeds must keep leaving the document with ops of its own to carry over.
    expect(kept).toBeGreaterThan(1000)
  })
})
