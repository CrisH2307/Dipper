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

/** A relay that holds `ops` in its log, sent by one writer in batches of 7. `base.version` is where it is told the log begins. */
const relayWith = (ops: readonly Op[], options: RelayOptions = {}, stores: OpLogStores = new MemoryStores()) => {
  const base: { version: Version | null } = { version: null }
  const relay = new Relay(stores, { baseOf: () => base.version, ...options })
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
  return { relay, base, stores, welcomeFor }
}

describe('the relay and a client that is behind the base', () => {
  it('tells it to start over, with the newest snapshot and every op after it (20 seeds)', () => {
    for (let seed = 0; seed < 20; seed++) {
      const { ops, reference } = history(seed)
      const { base, welcomeFor } = relayWith(ops, { snapshotEvery: 16 })
      // The log begins somewhere in the middle. The client saw less than that.
      const cut = Math.floor(ops.length / 2)
      base.version = versionAfter(ops.slice(0, cut))
      const seen = versionAfter(ops.slice(0, cut - 5))
      const welcome = welcomeFor(seen)
      expect(welcome.startOver, `seed ${seed}`).toBe(true)
      expect(welcome.version, `seed ${seed}`).toEqual(reference.version())

      // The snapshot holds everything below the base, and with the ops after it the whole document.
      const doc = new Doc('late')
      doc.loadSnapshot(welcome.snapshot!)
      for (const [agent, seq] of Object.entries(base.version)) expect(doc.version()[agent] ?? 0, `seed ${seed}`).toBeGreaterThanOrEqual(seq)
      for (const op of welcome.ops) expect(doc.apply(op), `seed ${seed}`).toBe(1)
      expect(doc.itemIds(), `seed ${seed}`).toEqual(reference.itemIds())
      expect(doc.text(), `seed ${seed}`).toBe(reference.text())
    }
  })

  it('sends every op after the snapshot, also those the client says it holds', () => {
    const { ops, reference } = history(3)
    const { base, welcomeFor } = relayWith(ops, { snapshotEvery: 50 })
    base.version = versionAfter(ops.slice(0, 60))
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

  it('takes a snapshot for it when none holds everything below the base', () => {
    const { ops, reference } = history(5, 40)
    // Far below the 1,000 ops of the default rule: no snapshot exists yet.
    const { relay, base, stores, welcomeFor } = relayWith(ops)
    base.version = reference.version()
    const welcome = welcomeFor({ ann: 1 })
    expect(welcome.startOver).toBe(true)
    expect(welcome.ops).toEqual([])
    expect(welcome.snapshot?.version).toEqual(reference.version())
    // The relay lets go of the log, so the test can read what was saved.
    relay.close()
    const log = stores.open('notes', 'fuguemax')
    expect(log.loadSnapshot()?.seq).toBe(ops.length)
    log.close()
  })

  it('sends only the ops it lacks to a client that holds everything below the base', () => {
    const { ops, reference } = history(8)
    const { base, welcomeFor } = relayWith(ops, { snapshotEvery: 16 })
    const cut = Math.floor(ops.length / 2)
    base.version = versionAfter(ops.slice(0, cut))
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
    const { base, welcomeFor } = relayWith(ops, { snapshotEvery: 16 })
    base.version = reference.version()
    const welcome = welcomeFor({})
    expect('startOver' in welcome).toBe(false)
    expect(welcome.snapshot).toBeDefined()
  })

  it('has no base unless it is handed one: every client gets ops, however far behind', () => {
    const { ops } = history(11)
    const relay = new Relay(new MemoryStores(), { snapshotEvery: 16 })
    const writer = new Conn()
    relay.receive(writer, frame({ t: 'hello', doc: 'notes', agent: 'writer', version: {} }))
    relay.receive(writer, frame({ t: 'ops', ops }))
    const conn = new Conn()
    relay.receive(conn, frame({ t: 'hello', doc: 'notes', agent: 'late', version: { late: 0 } }))
    const [welcome] = conn.take()
    expect(welcome).toMatchObject({ t: 'welcome', ops })
    expect('startOver' in welcome!).toBe(false)
  })

  it('sends ops as before when no snapshot can be saved: the whole log is still there', () => {
    const { ops } = history(12, 40)
    const inner = new MemoryStores()
    const failing: OpLogStores = {
      open: (docName, algorithm) => {
        const log = inner.open(docName, algorithm)
        log.saveSnapshot = () => {
          throw new Error('disk full')
        }
        return log
      },
    }
    const { base, welcomeFor } = relayWith(ops, {}, failing)
    base.version = versionAfter(ops)
    const welcome = welcomeFor(versionAfter(ops.slice(0, 10)))
    expect('startOver' in welcome).toBe(false)
    expect('snapshot' in welcome).toBe(false)
    expect(welcome.ops).toEqual(ops.slice(10))
  })

  it('sends ops as before for a base that the log does not reach', () => {
    const { ops } = history(13, 40)
    const { base, welcomeFor } = relayWith(ops)
    // A base from some other log: it names ops this log never held, so no snapshot of this log can hold them.
    base.version = { ...versionAfter(ops), zed: 4 }
    const welcome = welcomeFor(versionAfter(ops.slice(0, 10)))
    expect('startOver' in welcome).toBe(false)
    expect(welcome.ops).toEqual(ops.slice(10))
  })
})
