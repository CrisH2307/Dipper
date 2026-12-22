import { describe, expect, it } from 'vitest'
import { Doc } from '@dipper/core'
import type { Op, Version, WelcomeMessage } from '@dipper/core'
import { Relay } from '../src/relay.ts'
import type { RelayOptions } from '../src/relay.ts'
import { MemoryStores } from '../src/store/memory.ts'
import type { OpLogStores } from '../src/store/types.ts'
import { Conn, frame, history } from './helpers.ts'

/** The version of a replica that applied `ops`. */
const versionAfter = (ops: readonly Op[]): Version => {
  const doc = new Doc('counter')
  doc.applyAll(ops)
  return doc.version()
}

/**
 * A relay that holds `ops`, sent by one writer in batches of 7. With a small
 * `snapshotEvery` it took several snapshots on the way, and each one after
 * the first cut the log below the one before it.
 */
const relayWith = (ops: readonly Op[], options: RelayOptions = {}, wrap: (inner: OpLogStores) => OpLogStores = (inner) => inner) => {
  const stores = new MemoryStores()
  const relay = new Relay(wrap(stores), options)
  const writer = new Conn()
  relay.receive(writer, frame({ t: 'hello', doc: 'notes', agent: 'writer', version: {} }))
  for (let i = 0; i < ops.length; i += 7) relay.receive(writer, frame({ t: 'ops', ops: ops.slice(i, i + 7) }))
  writer.take()
  /** The welcome for a client that says it holds `version`. */
  const welcomeFor = (version: Version): WelcomeMessage => {
    const conn = new Conn()
    relay.receive(conn, frame({ t: 'hello', doc: 'notes', agent: 'late', version }))
    const [welcome] = conn.take()
    relay.disconnect(conn)
    if (welcome?.t !== 'welcome') throw new Error(`no welcome: ${JSON.stringify(welcome)}`)
    return welcome
  }
  /** Where the log begins: how many ops are in the archive. */
  const cutAt = (): number => stores.archiveOf('notes').length
  return { relay, stores, welcomeFor, cutAt }
}

describe('the relay and a client that is behind the base', () => {
  it('tells it to start over, with the newest snapshot and every op after it (20 seeds)', () => {
    for (let seed = 0; seed < 20; seed++) {
      const { ops, reference } = history(seed)
      const { welcomeFor, cutAt } = relayWith(ops, { snapshotEvery: 16 })
      // The log begins somewhere in the middle. The client saw less than that.
      const cut = cutAt()
      expect(cut, `seed ${seed}`).toBeGreaterThan(20)
      expect(cut, `seed ${seed}`).toBeLessThan(ops.length)
      const base = versionAfter(ops.slice(0, cut))
      const welcome = welcomeFor(versionAfter(ops.slice(0, cut - 5)))
      expect(welcome.startOver, `seed ${seed}`).toBe(true)
      expect(welcome.version, `seed ${seed}`).toEqual(reference.version())

      // The snapshot holds everything below the base, and with the ops after it the whole document.
      const doc = new Doc('late')
      doc.loadSnapshot(welcome.snapshot!)
      for (const [agent, seq] of Object.entries(base)) expect(doc.version()[agent] ?? 0, `seed ${seed}`).toBeGreaterThanOrEqual(seq)
      for (const op of welcome.ops) expect(doc.apply(op), `seed ${seed}`).toBe(1)
      expect(doc.itemIds(), `seed ${seed}`).toEqual(reference.itemIds())
      expect(doc.text(), `seed ${seed}`).toBe(reference.text())
    }
  })

  it('tells a client that lacks one op below the base, and nothing else, to start over', () => {
    const { ops } = history(2)
    const { welcomeFor, cutAt } = relayWith(ops, { snapshotEvery: 16 })
    const cut = cutAt()
    expect('startOver' in welcomeFor(versionAfter(ops.slice(0, cut)))).toBe(false)
    expect(welcomeFor(versionAfter(ops.slice(0, cut - 1))).startOver).toBe(true)
  })

  it('sends every op after the snapshot, also those the client says it holds', () => {
    const { ops, reference } = history(3)
    const { welcomeFor, cutAt } = relayWith(ops, { snapshotEvery: 50 })
    expect(cutAt()).toBeGreaterThan(0)
    // This client holds every op of two writers and none of the third. It builds on the snapshot, so it needs them all again.
    const welcome = welcomeFor({ ...reference.version(), ann: 0 })
    expect(welcome.startOver).toBe(true)
    expect(welcome.ops.length).toBeGreaterThan(0)
    expect(welcome.ops.some((op) => op.id.agent !== 'ann')).toBe(true)
    const doc = new Doc('late')
    doc.loadSnapshot(welcome.snapshot!)
    doc.applyAll(welcome.ops)
    expect(doc.itemIds()).toEqual(reference.itemIds())
  })

  it('brings the snapshot up to date for it first, in the middle of a long run', () => {
    const { ops, reference } = history(5, 160)
    const { stores, welcomeFor, cutAt } = relayWith(ops, { snapshotEvery: 16 })
    // The rule waits longer and longer between snapshots, so the newest one is well behind the log.
    const before = cutAt()
    const welcome = welcomeFor({ ann: 1 })
    expect(welcome.startOver).toBe(true)
    expect(welcome.ops).toEqual([])
    expect(welcome.snapshot?.version).toEqual(reference.version())
    // That snapshot cut the log below the one before it. The client was behind either way.
    expect(cutAt()).toBeGreaterThan(before)
    expect(stores.historyOf('notes').map((entry) => entry.op)).toEqual(ops)
  })

  it('sends only the ops it lacks to a client that holds everything below the base', () => {
    const { ops, reference } = history(8)
    const { welcomeFor, cutAt } = relayWith(ops, { snapshotEvery: 16 })
    const cut = cutAt()
    expect(cut).toBeGreaterThan(0)
    for (const seen of [cut, cut + 9, ops.length]) {
      const welcome = welcomeFor(versionAfter(ops.slice(0, seen)))
      expect('startOver' in welcome, `seen ${seen}`).toBe(false)
      expect('snapshot' in welcome, `seen ${seen}`).toBe(false)
      expect(welcome.ops, `seen ${seen}`).toEqual(ops.slice(seen))
    }
    expect(reference.allOps()).toHaveLength(ops.length)
  })

  it('sends a client with nothing the snapshot and does not call that starting over', () => {
    const { ops, reference } = history(9)
    const { welcomeFor, cutAt } = relayWith(ops, { snapshotEvery: 16 })
    expect(cutAt()).toBeGreaterThan(0)
    const welcome = welcomeFor({})
    expect('startOver' in welcome).toBe(false)
    const doc = new Doc('late')
    doc.loadSnapshot(welcome.snapshot!)
    doc.applyAll(welcome.ops)
    expect(doc.itemIds()).toEqual(reference.itemIds())
  })

  it('has no base when it is told not to cut: every client gets ops, however far behind', () => {
    const { ops } = history(11)
    const { stores, welcomeFor, cutAt } = relayWith(ops, { snapshotEvery: 16, cutLog: false })
    expect(cutAt()).toBe(0)
    const welcome = welcomeFor({ late: 0 })
    expect(welcome.ops).toEqual(ops)
    expect('startOver' in welcome).toBe(false)
    expect(stores.historyOf('notes')).toHaveLength(ops.length)
  })

  it('has no base before the second snapshot: one snapshot cuts nothing', () => {
    const { ops } = history(11, 30)
    // More than half the log between two snapshots: there is room for one and not for two.
    const { welcomeFor, cutAt } = relayWith(ops, { snapshotEvery: Math.floor(ops.length / 2) + 4 })
    expect(welcomeFor({}).snapshot).toBeDefined()
    expect(cutAt()).toBe(0)
    const welcome = welcomeFor({ late: 0 })
    expect(welcome.ops).toEqual(ops)
    expect('startOver' in welcome).toBe(false)
  })

  it('sends ops as before when no snapshot can be saved: nothing is cut then', () => {
    const { ops } = history(12, 40)
    const failing = (inner: OpLogStores): OpLogStores => ({
      open: (docName, algorithm) => {
        const log = inner.open(docName, algorithm)
        log.saveSnapshot = () => {
          throw new Error('disk full')
        }
        return log
      },
    })
    const { welcomeFor, cutAt } = relayWith(ops, { snapshotEvery: 4 }, failing)
    expect(cutAt()).toBe(0)
    const welcome = welcomeFor(versionAfter(ops.slice(0, 10)))
    expect('startOver' in welcome).toBe(false)
    expect('snapshot' in welcome).toBe(false)
    expect(welcome.ops).toEqual(ops.slice(10))
  })
})
