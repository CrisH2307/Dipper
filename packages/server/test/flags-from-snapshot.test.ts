import { describe, expect, it } from 'vitest'
import { Doc, mulberry32, pick, randInt } from '@dipper/core'
import type { Op, Snapshot } from '@dipper/core'
import { judge, loggedFromSnapshot, record } from '../src/logged.ts'
import type { Logged } from '../src/logged.ts'
import { Relay } from '../src/relay.ts'
import { MemoryStores } from '../src/store/memory.ts'
import type { OpLogStores } from '../src/store/types.ts'
import { Conn, frame, history } from './helpers.ts'

// Brief B3: the relay can rebuild its flags from a snapshot and the log after it. A wrong flag lets a bad op past
// the check or refuses a good one, so the flags are compared with those of a full replay on every seed.
const SEEDS = 40

/** The flags as the relay builds them today: every op of the log, front to back. */
const fullReplay = (ops: readonly Op[]): Logged => {
  const logged: Logged = new Map()
  for (const op of ops) {
    expect(judge(logged, op), `${op.id.agent}:${op.id.seq}`).toBe('new')
    record(logged, op)
  }
  return logged
}

/** The snapshot the relay would take of a log that holds exactly `ops`. */
const snapshotOf = (ops: readonly Op[]): Snapshot => {
  const doc = new Doc('relay')
  doc.applyAll(ops)
  return doc.snapshot()
}

/** A store that holds `ops` as the log of `notes`, with a snapshot of the first `cut` of them when `cut` is given. */
const storesWith = (ops: readonly Op[], cut: number | null, snapshot: Snapshot | null = null): MemoryStores => {
  const stores = new MemoryStores()
  const log = stores.open('notes', 'fuguemax')
  log.append(ops)
  if (cut !== null) log.saveSnapshot({ seq: cut, snapshot: snapshot ?? snapshotOf(ops.slice(0, cut)) })
  log.close()
  return stores
}

/** `stores`, and every position the relay read the log from. */
const watchReads = (stores: OpLogStores): { stores: OpLogStores; reads: number[] } => {
  const reads: number[] = []
  return {
    reads,
    stores: {
      open: (docName, algorithm) => {
        const log = stores.open(docName, algorithm)
        // The relay reads through either call. Both count.
        const readFrom = log.readFrom
        log.readFrom = (seq) => {
          reads.push(seq)
          return readFrom(seq)
        }
        const runsFrom = log.runsFrom
        log.runsFrom = (seq) => {
          reads.push(seq)
          return runsFrom(seq)
        }
        return log
      },
    },
  }
}

/** A relay on `stores` with one client connected, and what the relay read to open the document. */
const openRoom = (stores: MemoryStores, flagsFromSnapshot: boolean) => {
  const watched = watchReads(stores)
  const relay = new Relay(watched.stores, { flagsFromSnapshot })
  const join = (agent: string): Conn => {
    const conn = new Conn()
    relay.receive(conn, frame({ t: 'hello', doc: 'notes', agent, version: {} }))
    return conn
  }
  const watcher = join('watcher')
  const welcome = watcher.take()
  const opening = watched.reads.splice(0)
  return { relay, join, watcher, welcome, opening }
}

describe('the flags from a snapshot', () => {
  it('equal the flags of a full replay, for a snapshot at any point of the log (40 seeds)', () => {
    let deletes = 0
    for (let seed = 0; seed < SEEDS; seed++) {
      const { ops } = history(seed)
      const rand = mulberry32(seed + 500)
      const whole = fullReplay(ops)
      for (const cut of [1, 1 + randInt(rand, ops.length - 1), 1 + randInt(rand, ops.length - 1), ops.length]) {
        const logged = loggedFromSnapshot(snapshotOf(ops.slice(0, cut)))
        expect(logged, `seed ${seed}, the first ${cut} ops`).toEqual(fullReplay(ops.slice(0, cut)))
        for (const op of ops.slice(cut)) {
          expect(judge(logged, op), `seed ${seed}, cut ${cut}, ${op.id.agent}:${op.id.seq}`).toBe('new')
          record(logged, op)
        }
        expect(logged, `seed ${seed}, cut ${cut}`).toEqual(whole)
      }
      deletes += ops.filter((op) => op.kind === 'del').length
    }
    // The seeds hold both kinds of op, or the comparison above would prove little.
    expect(deletes).toBeGreaterThan(SEEDS * 10)
  })

  it('count one op for a character outside the basic plane', () => {
    const doc = new Doc('ann')
    const ops = [...doc.insert(0, 'a😀b'), ...doc.delete(1, 1)]
    expect(loggedFromSnapshot(doc.snapshot())).toEqual(fullReplay(ops))
    expect(loggedFromSnapshot(doc.snapshot()).get('ann')).toEqual([true, true, true, false])
  })

  it('are empty for an empty document', () => {
    expect(loggedFromSnapshot(new Doc('ann').snapshot())).toEqual(new Map())
  })

  it('refuse a snapshot that holds an item its version does not cover', () => {
    const doc = new Doc('ann')
    doc.insert(0, 'abc')
    const snapshot = doc.snapshot()
    expect(() => loggedFromSnapshot({ ...snapshot, version: { ann: 2 } })).toThrow(/ann:2/)
    expect(() => loggedFromSnapshot({ ...snapshot, version: {} })).toThrow(/ann:0/)
  })

  it('refuse a snapshot that holds the same item twice', () => {
    const doc = new Doc('ann')
    doc.insert(0, 'abc')
    const snapshot = doc.snapshot()
    expect(() => loggedFromSnapshot({ ...snapshot, runs: [...snapshot.runs, ...snapshot.runs] })).toThrow(/ann:0 twice/)
  })
})

describe('a relay that opens a document from its snapshot', () => {
  /** Ops a client could send next: some good, some repeated, some with references that can never be right. */
  const nextBatches = (seed: number, ops: readonly Op[], cut: number): Op[][] => {
    const rand = mulberry32(seed + 900)
    const writers = ['dan', 'eve'].map((agent) => {
      const doc = new Doc(agent)
      doc.applyAll(ops)
      return doc
    })
    const before = ops.slice(0, cut)
    const oldDeletes = before.filter((op) => op.kind === 'del')
    const batches: Op[][] = []
    for (let round = 0; round < 24; round++) {
      const doc = pick(rand, writers)
      const fresh = doc.length > 0 && rand() < 0.3 ? doc.delete(randInt(rand, doc.length), 1) : doc.insert(randInt(rand, doc.length + 1), 'pq'.slice(0, 1 + randInt(rand, 2)))
      const first = fresh[0]!
      const roll = randInt(rand, 8)
      // Good ops, alone or after an op the log already has.
      if (roll === 0) batches.push([pick(rand, before), ...fresh])
      else batches.push([...fresh])
      // An op from before the snapshot, sent again.
      if (roll === 1) batches.push([pick(rand, before)])
      // The next seq is skipped.
      if (roll === 2) batches.push([{ ...first, id: { agent: first.id.agent, seq: first.id.seq + fresh.length + 1 } }])
      // A parent the log never had.
      if (roll === 3) batches.push([{ ...first, id: { agent: 'fay', seq: 0 }, parents: [{ agent: 'gus', seq: 7 }] }])
      // A character is put next to an op that is a delete, and a delete names a delete. Both ops named are covered by the snapshot.
      const dead = oldDeletes.length > 0 ? pick(rand, oldDeletes).id : null
      if (roll === 4 && dead !== null) batches.push([{ kind: 'ins', id: { agent: 'hal', seq: 0 }, parents: [], lamport: 1, pos: 0, content: 'z', originLeft: dead, originRight: null }])
      if (roll === 5 && dead !== null) batches.push([{ kind: 'del', id: { agent: 'ida', seq: 0 }, parents: [], lamport: 1, pos: 0, target: dead }])
    }
    return batches
  }

  it('gives the same answer to every next batch as a relay that replayed the whole log (40 seeds)', () => {
    const seen = new Set<string>()
    for (let seed = 0; seed < SEEDS; seed++) {
      const { ops } = history(seed)
      const cut = 1 + randInt(mulberry32(seed + 700), ops.length - 1)
      const replayed = openRoom(storesWith(ops, cut), false)
      const resumed = openRoom(storesWith(ops, cut), true)
      // One read the whole log to open the document. The other read only what follows the snapshot.
      expect(replayed.opening, `seed ${seed}`).toContain(0)
      expect(resumed.opening, `seed ${seed}`).not.toContain(0)
      expect(resumed.opening, `seed ${seed}`).toContain(cut)
      expect(resumed.welcome, `seed ${seed}`).toEqual(replayed.welcome)

      let a = replayed.join('sender')
      let b = resumed.join('sender')
      expect(b.take()).toEqual(a.take())
      for (const [i, batch] of nextBatches(seed, ops, cut).entries()) {
        const message = frame({ t: 'ops', ops: batch })
        replayed.relay.receive(a, message)
        resumed.relay.receive(b, message)
        const answers = a.take()
        expect(b.take(), `seed ${seed}, batch ${i}`).toEqual(answers)
        expect(b.closed, `seed ${seed}, batch ${i}`).toBe(a.closed)
        expect(resumed.watcher.take(), `seed ${seed}, batch ${i}`).toEqual(replayed.watcher.take())
        for (const answer of answers) seen.add(answer.t === 'error' ? answer.code : answer.t)
        if (!a.closed) continue
        replayed.relay.disconnect(a)
        resumed.relay.disconnect(b)
        a = replayed.join('sender')
        b = resumed.join('sender')
        expect(b.take(), `seed ${seed}, after batch ${i}`).toEqual(a.take())
      }
    }
    // Every kind of answer came up: taken, ahead of the log, and never valid.
    expect([...seen].sort()).toEqual(['ack', 'bad-message', 'gap'])
  })

  it('reads the whole log when the document has no snapshot', () => {
    const { ops } = history(1)
    const room = openRoom(storesWith(ops, null), true)
    expect(room.opening).toContain(0)
  })

  it('reads the whole log when the option is off, which is the default', () => {
    const { ops } = history(2)
    const watched = watchReads(storesWith(ops, 50))
    const relay = new Relay(watched.stores)
    relay.receive(new Conn(), frame({ t: 'hello', doc: 'notes', agent: 'watcher', version: {} }))
    expect(watched.reads).toContain(0)
  })

  it('falls back to the whole log when the snapshot is of another document', () => {
    const { ops } = history(3)
    const other = history(4).ops
    const cut = 50
    // Same number of ops, other ops: the ops after the cut do not follow from it.
    const stores = storesWith(ops, cut, snapshotOf(other.slice(0, cut)))
    const room = openRoom(stores, true)
    expect(room.opening).toContain(0)
    const honest = openRoom(storesWith(ops, null), false)
    // The snapshot that did not fit is not sent either: both clients get the ops.
    expect(room.welcome).toEqual(honest.welcome)
  })

  it('falls back to the whole log when the snapshot cannot be of any log', () => {
    const { ops } = history(6)
    const good = snapshotOf(ops.slice(0, 50))
    const room = openRoom(storesWith(ops, 50, { ...good, runs: [...good.runs, ...good.runs] }), true)
    expect(room.opening).toContain(0)
  })

  it('falls back to the whole log when the snapshot covers fewer ops than it says', () => {
    const log = history(5).ops.slice(0, 60)
    // No op follows the snapshot, so only the count of ops can show that it is short.
    const room = openRoom(storesWith(log, 60, snapshotOf(log.slice(0, 40))), true)
    expect(room.opening).toContain(0)
    expect(room.welcome).toEqual(openRoom(storesWith(log, null), false).welcome)
  })
})
