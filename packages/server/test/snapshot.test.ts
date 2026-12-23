import { describe, expect, it } from 'vitest'
import { Doc, rgaIntegrate } from '@dipper/core'
import type { Integrate, Op, Version } from '@dipper/core'
import { Relay } from '../src/relay.ts'
import type { RelayOptions } from '../src/relay.ts'
import { SNAPSHOT_EVERY, SNAPSHOT_GROWTH, SNAPSHOT_RETRY_CAP, buildSnapshot, snapshotBytes, snapshotDue, snapshotDueByBytes, snapshotRetryWait } from '../src/snapshot.ts'
import { MemoryStores } from '../src/store/memory.ts'
import type { OpLogStore, OpLogStores, SavedSnapshot } from '../src/store/types.ts'
import { Conn, frame, history, passOn } from './helpers.ts'

const setup = (stores: OpLogStores = new MemoryStores(), options: RelayOptions = {}, algorithm = 'fuguemax', integrate?: Integrate) => {
  const relay = new Relay(stores, options)
  /** Say hello with `version` and build the document from the welcome, the way a client does. */
  const join = (agent: string, version: Version = {}) => {
    const conn = new Conn()
    relay.receive(conn, frame({ t: 'hello', doc: 'notes', agent, version }, algorithm))
    const [welcome] = conn.take()
    if (welcome?.t !== 'welcome') throw new Error(`expected a welcome, got ${JSON.stringify(welcome)}`)
    const doc = new Doc(agent, integrate === undefined ? {} : { integrate })
    if (welcome.snapshot !== undefined) doc.loadSnapshot(welcome.snapshot)
    doc.applyAll(welcome.ops)
    return { conn, doc, welcome }
  }
  /** Send `ops` in batches of `size`. */
  const push = (conn: Conn, ops: readonly Op[], size = 20): void => {
    for (let i = 0; i < ops.length; i += size) relay.receive(conn, frame({ t: 'ops', ops: ops.slice(i, i + size) }, algorithm))
  }
  /** What the store holds, read with the relay's hold on the log released. */
  const saved = (): { size: number; snapshot: SavedSnapshot | null } => {
    const log = stores.open('notes', algorithm)
    try {
      return { size: log.size, snapshot: log.loadSnapshot() }
    } finally {
      log.close()
    }
  }
  return { relay, stores, join, push, saved }
}

/** `inner` with some calls of every log it opens replaced. */
const wrap = (inner: OpLogStores, replace: (log: OpLogStore) => Partial<OpLogStore>): OpLogStores => ({
  open: (name, algorithm) => {
    const log = inner.open(name, algorithm)
    return passOn(log, replace(log))
  },
})

describe('buildSnapshot', () => {
  it('covers the whole log, built from nothing or from an earlier snapshot (40 seeds)', () => {
    for (let seed = 0; seed < 40; seed++) {
      const { ops, reference } = history(seed)
      const log = new MemoryStores().open('notes', 'fuguemax')
      const half = Math.floor(ops.length / 2)
      log.append(ops.slice(0, half))
      const early = buildSnapshot(log, null)
      expect(early?.seq, `seed ${seed}`).toBe(half)
      log.append(ops.slice(half))
      const late = buildSnapshot(log, early)
      expect(late, `seed ${seed}`).toEqual(buildSnapshot(log, null))
      expect(late?.seq, `seed ${seed}`).toBe(ops.length)
      expect(buildSnapshot(log, late), `seed ${seed}`).toBe(late)

      const copy = new Doc('copy')
      copy.loadSnapshot(late!.snapshot)
      expect(copy.text(), `seed ${seed}`).toBe(reference.text())
      expect(copy.itemIds(), `seed ${seed}`).toEqual(reference.itemIds())
      expect(copy.version(), `seed ${seed}`).toEqual(reference.version())
    }
  })

  it('starts again from the log when the earlier snapshot does not fit it', () => {
    const { ops, reference } = history(1)
    const other = new Doc('dan')
    other.insert(0, 'not this document')
    const log = new MemoryStores().open('notes', 'fuguemax')
    log.append(ops)
    const built = buildSnapshot(log, { seq: 5, snapshot: other.snapshot() })
    expect(built).toEqual(buildSnapshot(log, null))
    const copy = new Doc('copy')
    copy.loadSnapshot(built!.snapshot)
    expect(copy.text()).toBe(reference.text())
  })

  it('builds nothing for an empty log or an ordering rule it does not know', () => {
    const stores = new MemoryStores()
    expect(buildSnapshot(stores.open('empty', 'fuguemax'), null)).toBeNull()
    const log = stores.open('notes', 'some-later-rule')
    log.append(history(2).ops)
    expect(buildSnapshot(log, null)).toBeNull()
  })

  it('uses the ordering rule of the log', () => {
    const { ops, reference } = history(3, 120, rgaIntegrate)
    const log = new MemoryStores().open('notes', 'rga')
    log.append(ops)
    const built = buildSnapshot(log, null)
    expect(built?.snapshot.algorithm).toBe('rga')
    const copy = new Doc('copy', { integrate: rgaIntegrate })
    copy.loadSnapshot(built!.snapshot)
    expect(copy.itemIds()).toEqual(reference.itemIds())
  })
})

describe('relay snapshots', () => {
  it('waits at least 1,000 logged ops between snapshots unless told otherwise', () => {
    expect(SNAPSHOT_EVERY).toBe(1000)
    expect(() => new Relay(new MemoryStores(), { snapshotEvery: 0 })).toThrow(RangeError)
  })

  it('waits longer for the next snapshot the more the last one covers', () => {
    expect(SNAPSHOT_GROWTH).toBe(0.5)
    // Nothing covered yet, or little: the shortest wait decides.
    expect(snapshotDue(999, 0, 1000)).toBe(false)
    expect(snapshotDue(1000, 0, 1000)).toBe(true)
    expect(snapshotDue(2499, 1500, 1000)).toBe(false)
    expect(snapshotDue(2500, 1500, 1000)).toBe(true)
    // Above that, half of what is covered.
    expect(snapshotDue(149_999, 100_000, 1000)).toBe(false)
    expect(snapshotDue(150_000, 100_000, 1000)).toBe(true)
  })

  it('takes a number of snapshots during one long run that grows with the logarithm of its length', () => {
    const count = (length: number): { seqs: number[]; text: string; expected: string } => {
      const source = new Doc('ann')
      source.insert(0, 'abcdefghi\n'.repeat(length / 10))
      const seqs: number[] = []
      const stores = wrap(new MemoryStores(), (log) => ({
        saveSnapshot: (snapshot) => {
          seqs.push(snapshot.seq)
          log.saveSnapshot(snapshot)
        },
      }))
      const { join, push } = setup(stores, { snapshotEvery: 10 })
      push(join('ann').conn, source.allOps(), 20)
      return { seqs, text: join('fresh').doc.text(), expected: source.text() }
    }
    const short = count(2000)
    const long = count(8000)
    // A snapshot every 10 ops would be 200 and 800 of them.
    expect(short.seqs.length).toBeLessThan(20)
    expect(long.seqs.length).toBeLessThan(short.seqs.length + 6)
    // Each one covers at least half as much again as the one before.
    for (const { seqs } of [short, long]) {
      for (let i = 1; i < seqs.length - 1; i++) expect(seqs[i]!).toBeGreaterThanOrEqual(seqs[i - 1]! * (1 + SNAPSHOT_GROWTH))
    }
    expect(short.text).toBe(short.expected)
    expect(long.text).toBe(long.expected)
  })

  it('brings the snapshot up to date for a client that joins with nothing in the middle of a long run', () => {
    const source = new Doc('ann')
    source.insert(0, 'abcdefghi\n'.repeat(300))
    const ops = source.allOps()
    let saves = 0
    const inner = new MemoryStores()
    const stores = wrap(inner, (log) => ({
      saveSnapshot: (snapshot) => {
        saves++
        log.saveSnapshot(snapshot)
      },
    }))
    const { join, push } = setup(stores, { snapshotEvery: 50 })
    const writer = join('ann')
    // 2,000 ops: the last snapshot during the run is far behind the log by now.
    push(writer.conn, ops.slice(0, 2000), 20)
    const during = saves

    // A client that holds everything below the base gets the ops it lacks and causes no snapshot.
    const cut = inner.archiveOf('notes').length
    expect(cut).toBeGreaterThan(0)
    const returning = join('returning', { ann: cut })
    expect(returning.welcome.snapshot).toBeUndefined()
    expect(returning.welcome.ops.length).toBe(2000 - cut)
    expect(saves).toBe(during)

    const fresh = join('fresh')
    expect(saves).toBe(during + 1)
    expect(fresh.welcome.snapshot).toBeDefined()
    expect(fresh.welcome.ops).toEqual([])
    expect(fresh.doc.text()).toBe(source.text().slice(0, 2000))

    // Fewer than 50 new ops: the next empty join gets them loose and no new snapshot is built.
    push(writer.conn, ops.slice(2000, 2049), 20)
    const next = join('next')
    expect(saves).toBe(during + 1)
    expect(next.welcome.ops.length).toBe(49)
    expect(next.doc.text()).toBe(source.text().slice(0, 2049))

    // One more op makes it 50.
    push(writer.conn, ops.slice(2049, 2050), 20)
    const last = join('last')
    expect(saves).toBe(during + 2)
    expect(last.welcome.ops).toEqual([])
    expect(last.doc.text()).toBe(source.text().slice(0, 2050))
  })

  it('saves a snapshot every N logged ops and sends it to a client that has nothing (20 seeds)', () => {
    for (let seed = 0; seed < 20; seed++) {
      const { ops, reference } = history(seed, 200)
      const stores = new MemoryStores()
      const { join, push } = setup(stores, { snapshotEvery: 50 })
      const writer = join('writer')
      expect(writer.welcome.snapshot, `seed ${seed}`).toBeUndefined()
      push(writer.conn, ops)

      const fresh = join('fresh')
      expect(fresh.welcome.snapshot, `seed ${seed}`).toBeDefined()
      expect(fresh.welcome.ops.length, `seed ${seed}`).toBeLessThan(50)
      expect(fresh.welcome.version, `seed ${seed}`).toEqual(reference.version())
      expect(fresh.doc.text(), `seed ${seed}`).toBe(reference.text())
      expect(fresh.doc.itemIds(), `seed ${seed}`).toEqual(reference.itemIds())

      // A client that holds everything below the base gets ops: a snapshot cannot be merged into a document.
      const cut = stores.archiveOf('notes').length
      expect(cut, `seed ${seed}`).toBeGreaterThan(0)
      const held = new Doc('held')
      held.applyAll(ops.slice(0, cut))
      const returning = join('returning', held.version())
      expect(returning.welcome.snapshot, `seed ${seed}`).toBeUndefined()
      expect(returning.welcome.ops, `seed ${seed}`).toEqual(ops.slice(cut))
    }
  })

  it('serves the same document after a restart, from the snapshot and the ops logged after it (20 seeds)', () => {
    let tails = 0
    for (let seed = 0; seed < 20; seed++) {
      const { ops, reference } = history(seed, 200)
      const stores = new MemoryStores()
      // Without cuts, so that one client below can replay the whole log op by op. Restarts on a cut log are in log-cut.test.ts.
      const before = setup(stores, { snapshotEvery: 40, cutLog: false })
      before.push(before.join('writer').conn, ops, 7)
      // Closed with the writer still connected, so the newest snapshot is older than the log.
      before.relay.close()

      const after = setup(stores, { cutLog: false })
      const { size, snapshot } = after.saved()
      expect(size, `seed ${seed}`).toBe(ops.length)
      expect(snapshot!.seq, `seed ${seed}`).toBeGreaterThan(0)
      expect(snapshot!.seq, `seed ${seed}`).toBeLessThanOrEqual(size)
      tails += size - snapshot!.seq

      const fresh = after.join('fresh')
      expect(fresh.welcome.snapshot, `seed ${seed}`).toEqual(snapshot!.snapshot)
      expect(fresh.welcome.ops, `seed ${seed}`).toEqual(ops.slice(snapshot!.seq))
      expect(fresh.doc.text(), `seed ${seed}`).toBe(reference.text())
      expect(fresh.doc.itemIds(), `seed ${seed}`).toEqual(reference.itemIds())

      // A document loaded from the snapshot and one replayed op by op keep converging.
      const replayed = after.join('replayed', { replayed: 0 })
      expect(replayed.welcome.snapshot, `seed ${seed}`).toBeUndefined()
      expect(replayed.doc.itemIds(), `seed ${seed}`).toEqual(reference.itemIds())
      fresh.conn.take()
      const mine = fresh.doc.insert(Math.floor(fresh.doc.length / 2), 'new')
      const theirs = replayed.doc.insert(0, 'top')
      after.push(fresh.conn, mine)
      after.push(replayed.conn, theirs)
      for (const [from, to] of [[fresh, replayed], [replayed, fresh]] as const) {
        for (const message of from.conn.take()) if (message.t === 'ops') from.doc.applyAll(message.ops)
        expect(to.conn.closed, `seed ${seed}`).toBe(false)
      }
      expect(fresh.doc.text(), `seed ${seed}`).toBe(replayed.doc.text())
      expect(fresh.doc.itemIds(), `seed ${seed}`).toEqual(replayed.doc.itemIds())
    }
    // Guards against a run where every snapshot happened to cover its whole log.
    expect(tails).toBeGreaterThan(100)
  })

  it('saves a snapshot of the whole log when the last client leaves', () => {
    const { ops, reference } = history(4)
    const { relay, join, push, saved } = setup()
    const a = join('ann-2')
    const b = join('bob-2')
    push(a.conn, ops)
    relay.disconnect(a.conn)
    relay.disconnect(b.conn)
    const { size, snapshot } = saved()
    expect(snapshot?.seq).toBe(size)
    const copy = new Doc('copy')
    copy.loadSnapshot(snapshot!.snapshot)
    expect(copy.text()).toBe(reference.text())
  })

  it('sends an rga snapshot for an rga document', () => {
    const { ops, reference } = history(5, 120, rgaIntegrate)
    const { join, push } = setup(new MemoryStores(), { snapshotEvery: 30 }, 'rga', rgaIntegrate)
    push(join('writer').conn, ops)
    const fresh = join('fresh')
    expect(fresh.welcome.snapshot?.algorithm).toBe('rga')
    expect(fresh.doc.itemIds()).toEqual(reference.itemIds())
  })

  it('ignores a saved snapshot that belongs to another log of the same name, then replaces it', () => {
    const { ops, reference } = history(6)
    const inner = new MemoryStores()
    const seedLog = inner.open('notes', 'fuguemax')
    seedLog.append(ops)
    seedLog.close()
    const other = new Doc('dan')
    other.insert(0, 'not this document')
    const stale: SavedSnapshot = { seq: 5, snapshot: other.snapshot() }
    let serveStale = true
    const { relay, join, saved } = setup(wrap(inner, (log) => ({ loadSnapshot: () => (serveStale ? stale : log.loadSnapshot()) })))

    const fresh = join('fresh')
    expect(fresh.welcome.snapshot).toBeUndefined()
    expect(fresh.welcome.ops).toEqual(ops)
    relay.disconnect(fresh.conn)
    serveStale = false
    const { size, snapshot } = saved()
    expect(snapshot?.seq).toBe(size)
    expect(snapshot?.snapshot.version).toEqual(reference.version())
  })

  it('carries on without a snapshot when one cannot be saved, and reports it', () => {
    const { ops, reference } = history(7)
    const errors: string[] = []
    const stores = wrap(new MemoryStores(), () => ({
      saveSnapshot: () => {
        throw new Error('disk full')
      },
    }))
    const { join, push } = setup(stores, { snapshotEvery: 30, onSnapshotError: (doc, e) => errors.push(`${doc}: ${(e as Error).message}`) })
    const writer = join('writer')
    push(writer.conn, ops)
    expect(writer.conn.closed).toBe(false)
    expect(writer.conn.take().every((m) => m.t === 'ack')).toBe(true)
    expect(errors.length).toBeGreaterThan(0)
    expect(errors[0]).toBe('notes: disk full')
    const fresh = join('fresh')
    expect(fresh.welcome.snapshot).toBeUndefined()
    expect(fresh.doc.text()).toBe(reference.text())
  })

  describe('by the bytes of the log, when the relay is told a factor', () => {
    it('is due by the bytes logged after the last snapshot, and never before the fewest ops', () => {
      const k = 4
      // No snapshot yet: the first one is due after `every` ops, whatever they weigh.
      expect(snapshotDueByBytes({ ops: 999, bytes: 1e9 }, null, 1000, k)).toBe(false)
      expect(snapshotDueByBytes({ ops: 1000, bytes: 1 }, null, 1000, k)).toBe(true)
      // Below `every` ops it is never due, however many bytes they take.
      expect(snapshotDueByBytes({ ops: 999, bytes: 1e9 }, 100, 1000, k)).toBe(false)
      // From `every` ops on, the bytes decide: due at k times the snapshot, not due one byte under.
      expect(snapshotDueByBytes({ ops: 1000, bytes: k * 50_000 - 1 }, 50_000, 1000, k)).toBe(false)
      expect(snapshotDueByBytes({ ops: 1000, bytes: k * 50_000 }, 50_000, 1000, k)).toBe(true)
      expect(snapshotDueByBytes({ ops: 90_000, bytes: k * 50_000 - 1 }, 50_000, 1000, k)).toBe(false)
      // Another factor moves the line. With 0 the fewest ops alone decide.
      expect(snapshotDueByBytes({ ops: 1000, bytes: 99 }, 50, 1000, 2)).toBe(false)
      expect(snapshotDueByBytes({ ops: 1000, bytes: 100 }, 50, 1000, 2)).toBe(true)
      expect(snapshotDueByBytes({ ops: 1000, bytes: 0 }, 50, 1000, 0)).toBe(true)
      expect(() => new Relay(new MemoryStores(), { snapshotTailFactor: -1 })).toThrow(RangeError)
      expect(() => new Relay(new MemoryStores(), { snapshotTailFactor: Number.NaN })).toThrow(RangeError)
    })

    /**
     * One agent types `length` characters into a relay, in batches of 20. `watch` is called after every batch with
     * the last snapshot the store was asked to keep and what the log holds after it.
     */
    const typeInto = (length: number, options: RelayOptions, watch: (last: SavedSnapshot | null, tail: { ops: number; bytes: number }, batch: number) => void = () => {}) => {
      const source = new Doc('ann')
      const ops = source.insert(0, 'abcdefghi\n'.repeat(length / 10))
      const saves: SavedSnapshot[] = []
      // The log the relay has open now. A restarted relay opens it again through the same wrapper.
      let open: OpLogStore | null = null
      const stores = wrap(new MemoryStores(), (log) => {
        open = log
        return {
          saveSnapshot: (snapshot) => {
            saves.push(snapshot)
            log.saveSnapshot(snapshot)
          },
        }
      })
      const tail = (): { ops: number; bytes: number } => {
        const covered = saves.at(-1)?.seq ?? 0
        return { ops: open!.size - covered, bytes: open!.bytesFrom(covered) }
      }
      /** Send the ops from `from` up to `to` to `relay` as the connection `conn`. */
      const send = (relay: Relay, conn: Conn, from: number, to: number): void => {
        for (let i = from; i < to; i += 20) {
          relay.receive(conn, frame({ t: 'ops', ops: ops.slice(i, Math.min(to, i + 20)) }))
          watch(saves.at(-1) ?? null, tail(), i / 20)
        }
      }
      return { ...setup(stores, options), source, ops, saves, tail, send }
    }

    it('keeps the log after the last snapshot within k times that snapshot, through 50,000 typed characters', () => {
      const k = 4
      const EVERY = 10
      let checked = 0
      const run = typeInto(50_000, { snapshotEvery: EVERY, snapshotTailFactor: k }, (last, tail, batch) => {
        if (last === null) return
        // After every batch: either the fewest ops are not reached yet, or the bytes are under k times the snapshot.
        // A batch that crossed the line caused a snapshot at once, so the log is never more than one batch over.
        expect(tail.ops < EVERY || tail.bytes < k * snapshotBytes(last), `batch ${batch}`).toBe(true)
        checked++
      })
      run.send(run.relay, run.join('ann').conn, 0, run.ops.length)
      expect(checked).toBeGreaterThan(2400)
      // Far fewer snapshots than one for every 10 ops, which would be 5,000. A typed batch is one short line of
      // the log, so the log outweighs a snapshot only after about as many ops as the document holds.
      expect(run.saves.length).toBeGreaterThan(5)
      expect(run.saves.length).toBeLessThan(1000)
      // The wait for the next snapshot grows with the document: late ones are further apart than early ones.
      const gaps = run.saves.slice(1).map((save, i) => save.seq - run.saves[i]!.seq)
      expect(Math.min(...gaps.slice(-3))).toBeGreaterThan(Math.max(...gaps.slice(0, 3)))
      expect(run.join('fresh').doc.text()).toBe(run.source.text())
    })

    it('takes the next snapshots at the same points after a restart as without one', () => {
      const options = { snapshotEvery: 10, snapshotTailFactor: 4 }
      const whole = typeInto(6000, options)
      whole.send(whole.relay, whole.join('ann').conn, 0, 6000)

      const cut = typeInto(6000, options)
      const stop = 3100
      cut.send(cut.relay, cut.join('ann').conn, 0, stop)
      // The relay stops at a point where ops were logged after the last snapshot.
      const before = cut.tail()
      expect(before.ops).toBeGreaterThan(0)
      const saved = cut.saves.length
      // It goes away without a word, as in a crash: no snapshot on the way out.
      cut.relay.close()

      // A new relay on the same store. The writer comes back with what it has, so the join causes no snapshot.
      const restarted = setup(cut.stores, options)
      const writer = restarted.join('ann', { ann: stop })
      expect(cut.saves.length).toBe(saved)
      expect(cut.tail()).toEqual(before)
      cut.send(restarted.relay, writer.conn, stop, 6000)
      // Every later snapshot covers the same ops as in the run that never stopped.
      expect(cut.saves.map((save) => save.seq)).toEqual(whole.saves.map((save) => save.seq))
      expect(restarted.join('fresh').doc.text()).toBe(whole.source.text())
    })
  })

  describe('after a snapshot failed to save', () => {
    const EVERY = 5
    /** A store whose snapshot saves fail while `failing` is true, and that counts every save it was asked for. */
    const flaky = () => {
      const state = { failing: true, attempts: 0 }
      const stores = wrap(new MemoryStores(), (log) => ({
        saveSnapshot: (snapshot) => {
          state.attempts += 1
          if (state.failing) throw new Error('disk full')
          log.saveSnapshot(snapshot)
        },
      }))
      return { state, stores }
    }
    /** `count` batches of `EVERY` ops each, taken from `ops` starting at batch number `from`. Each one makes a snapshot due. */
    const batches = (push: (conn: Conn, ops: readonly Op[], size?: number) => void, conn: Conn, ops: readonly Op[], from: number, count: number): void =>
      push(conn, ops.slice(from * EVERY, (from + count) * EVERY), EVERY)

    it('waits longer after each failure: 5 tries in 20 batches, not 20, and a success resets the wait', () => {
      const { state, stores } = flaky()
      const errors: string[] = []
      const { relay, join, push, saved } = setup(stores, { snapshotEvery: EVERY, onSnapshotError: (doc, e) => errors.push(`${doc}: ${(e as Error).message}`) })
      const ops = new Doc('ann').insert(0, 'x'.repeat(60 * EVERY))
      const writer = join('ann')

      // Every batch makes a snapshot due. The tries come after batch 1, 2, 4, 8 and 16: the wait doubles each time.
      const tries: number[] = []
      for (let batch = 0; batch < 20; batch++) {
        const before = state.attempts
        batches(push, writer.conn, ops, batch, 1)
        if (state.attempts > before) tries.push(batch + 1)
      }
      expect(tries).toEqual([1, 2, 4, 8, 16])
      expect(errors).toEqual(Array(5).fill('notes: disk full'))
      // The room lived through every failure: all 20 batches were logged and acknowledged.
      expect(writer.conn.closed).toBe(false)
      expect(writer.conn.take().map((m) => m.t)).toEqual(Array(20).fill('ack'))

      // The disk has room again. Nothing is tried before the wait is over, at batch 32. Then the snapshot is saved.
      state.failing = false
      batches(push, writer.conn, ops, 20, 11)
      expect(state.attempts).toBe(5)
      batches(push, writer.conn, ops, 31, 1)
      expect(state.attempts).toBe(6)

      // The wait is reset: after the next failure the next try comes one interval later, not 32 intervals later.
      // After a snapshot of 32 batches the next one is due 16 batches on (`SNAPSHOT_GROWTH`), at batch 48.
      state.failing = true
      batches(push, writer.conn, ops, 32, 15)
      expect(state.attempts).toBe(6)
      batches(push, writer.conn, ops, 47, 1)
      expect(state.attempts).toBe(7)
      batches(push, writer.conn, ops, 48, 1)
      expect(state.attempts).toBe(8)
      expect(writer.conn.closed).toBe(false)

      // What the store holds is the one snapshot that could be saved.
      writer.conn.take()
      const late = join('late', { late: 0 })
      expect(late.doc.text()).toBe('x'.repeat(49 * EVERY))
      // The second failure set a wait of two intervals, so the last leave tries nothing either.
      relay.disconnect(late.conn)
      relay.disconnect(writer.conn)
      expect(state.attempts).toBe(8)
      expect(saved().snapshot?.seq).toBe(32 * EVERY)
    })

    it('doubles the wait with each failure in a row, up to 64 intervals', () => {
      expect([1, 2, 3, 4, 5, 6, 7].map((failures) => snapshotRetryWait(failures, 1000))).toEqual([1000, 2000, 4000, 8000, 16_000, 32_000, 64_000])
      expect(SNAPSHOT_RETRY_CAP).toBe(64)
      for (const failures of [8, 20, 2000]) expect(snapshotRetryWait(failures, 1000)).toBe(64_000)
    })

    it('tries nothing during the wait, not for a join with nothing and not when the last client leaves, and the join still gets every op', () => {
      const { state, stores } = flaky()
      const { relay, join, push } = setup(stores, { snapshotEvery: EVERY })
      const ops = new Doc('ann').insert(0, 'hello world, this is text')
      const writer = join('ann')
      // Two batches: tries after the first and after the second. The wait is now two intervals.
      push(writer.conn, ops.slice(0, 2 * EVERY), EVERY)
      expect(state.attempts).toBe(2)
      // One more interval of ops. Without the wait, the join below would try, and so would the leave.
      push(writer.conn, ops.slice(2 * EVERY, 3 * EVERY), EVERY)
      expect(state.attempts).toBe(2)

      const fresh = join('fresh')
      expect(state.attempts).toBe(2)
      expect(fresh.welcome.snapshot).toBeUndefined()
      expect(fresh.welcome.ops).toEqual(ops.slice(0, 3 * EVERY))
      expect(fresh.doc.text()).toBe('hello world, th')

      relay.disconnect(fresh.conn)
      relay.disconnect(writer.conn)
      expect(state.attempts).toBe(2)
    })

    it('forgets the wait when the document is unloaded: the next client to open it makes the relay try at once', () => {
      const { state, stores } = flaky()
      const { relay, join, push, saved } = setup(stores, { snapshotEvery: EVERY })
      const ops = new Doc('ann').insert(0, 'hello world')
      const writer = join('ann')
      push(writer.conn, ops.slice(0, 2 * EVERY), EVERY)
      expect(state.attempts).toBe(2)
      relay.disconnect(writer.conn)
      expect(state.attempts).toBe(2)

      state.failing = false
      const fresh = join('fresh')
      expect(state.attempts).toBe(3)
      expect(fresh.welcome.snapshot).toBeDefined()
      expect(fresh.doc.text()).toBe('hello worl')
      relay.disconnect(fresh.conn)
      expect(saved().snapshot?.seq).toBe(2 * EVERY)
    })
  })

  it('takes no snapshot of a document whose ordering rule it does not know', () => {
    const errors: unknown[] = []
    const { relay, join, push, saved } = setup(new MemoryStores(), { snapshotEvery: 10, onSnapshotError: (_, e) => errors.push(e) }, 'some-later-rule')
    const writer = join('writer')
    push(writer.conn, history(8).ops)
    relay.disconnect(writer.conn)
    expect(saved().snapshot).toBeNull()
    expect(errors).toEqual([])
  })
})
