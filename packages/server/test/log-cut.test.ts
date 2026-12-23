import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Doc } from '@dipper/core'
import type { DeleteOp, InsertOp, Op, Version, WelcomeMessage } from '@dipper/core'
import { Relay } from '../src/relay.ts'
import type { RelayOptions } from '../src/relay.ts'
import { buildSnapshot } from '../src/snapshot.ts'
import { FileStores } from '../src/store/file.ts'
import { MemoryStores } from '../src/store/memory.ts'
import type { LogEntry, OpLogStore, OpLogStores, SavedSnapshot } from '../src/store/types.ts'
import { Conn, frame, history, passOn, readArchive } from './helpers.ts'

/** The version of a replica that applied `ops`. */
const versionAfter = (ops: readonly Op[]): Version => {
  const doc = new Doc('counter')
  doc.applyAll(ops)
  return doc.version()
}

/** A snapshot of exactly `ops`, as the first `ops.length` entries of a log. */
const snapshotOf = (ops: readonly Op[]): SavedSnapshot => {
  const doc = new Doc('relay')
  doc.applyAll(ops)
  return { seq: ops.length, snapshot: doc.snapshot() }
}

/** A store to run a relay on, and a way to read all it ever logged past the relay. */
interface Kind {
  readonly stores: OpLogStores
  /** The archive, oldest first. */
  archive(): LogEntry[]
  /** Open the log with no relay holding it, look, and close it again. */
  look<T>(read: (log: OpLogStore) => T): T
}

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const memory = (): Kind => {
  const stores = new MemoryStores()
  return { stores, archive: () => stores.archiveOf('notes'), look: (read) => lookAt(stores, read) }
}

const onDisk = (): Kind & { readonly dir: string } => {
  const dir = mkdtempSync(join(tmpdir(), 'dipper-cut-'))
  dirs.push(dir)
  // New stores for every look: a relay that restarts reads the files again.
  return { dir, stores: new FileStores(dir), archive: () => readArchive(dir, 'notes'), look: (read) => lookAt(new FileStores(dir), read) }
}

const lookAt = <T>(stores: OpLogStores, read: (log: OpLogStore) => T): T => {
  const log = stores.open('notes', 'fuguemax')
  try {
    return read(log)
  } finally {
    log.close()
  }
}

/** A relay on `stores`, with one writer in it. */
const start = (stores: OpLogStores, options: RelayOptions = {}) => {
  const relay = new Relay(stores, options)
  const writer = new Conn()
  relay.receive(writer, frame({ t: 'hello', doc: 'notes', agent: 'writer', version: {} }))
  writer.take()
  /** Send `ops` in batches of 7. */
  const push = (ops: readonly Op[]): void => {
    for (let i = 0; i < ops.length; i += 7) relay.receive(writer, frame({ t: 'ops', ops: ops.slice(i, i + 7) }))
  }
  /** The welcome for a client that says it holds `version`. */
  const welcomeFor = (version: Version): WelcomeMessage => {
    const conn = new Conn()
    relay.receive(conn, frame({ t: 'hello', doc: 'notes', agent: 'late', version }))
    const [welcome] = conn.take()
    relay.disconnect(conn)
    if (welcome?.t !== 'welcome') throw new Error(`no welcome: ${JSON.stringify(welcome)}`)
    return welcome
  }
  return { relay, writer, push, welcomeFor }
}

/** The document a client builds from a welcome that carries a snapshot. */
const built = (welcome: WelcomeMessage): Doc => {
  const doc = new Doc('late')
  doc.loadSnapshot(welcome.snapshot!)
  for (const op of welcome.ops) expect(doc.apply(op)).toBe(1)
  return doc
}

for (const [name, fresh] of [
  ['memory store', memory],
  ['file store', onDisk],
] as const) {
  describe(`the relay cutting a log, ${name}`, () => {
    it('cuts below the older of two snapshots, keeps both, and loses no op (20 seeds)', () => {
      for (let seed = 0; seed < 20; seed++) {
        const { ops, reference } = history(seed)
        const kind = fresh()
        const { relay, push } = start(kind.stores, { snapshotEvery: 16 })
        push(ops)
        relay.close()

        const { base, saved, size, hot } = kind.look((log) => ({ base: log.loadBase(), saved: log.loadSnapshot(), size: log.size, hot: [...log.readFrom(log.base)] }))
        expect(size, `seed ${seed}`).toBe(ops.length)
        // The base is an older snapshot than the newest one, and the log begins at it.
        expect(base!.seq, `seed ${seed}`).toBeGreaterThan(0)
        expect(saved!.seq, `seed ${seed}`).toBeGreaterThan(base!.seq)
        expect(hot[0]?.seq, `seed ${seed}`).toBe(base!.seq)
        expect(base, `seed ${seed}`).toEqual(snapshotOf(ops.slice(0, base!.seq)))
        expect(saved, `seed ${seed}`).toEqual(snapshotOf(ops.slice(0, saved!.seq)))
        // The archive followed by the log is the whole log, entry for entry.
        expect([...kind.archive(), ...hot], `seed ${seed}`).toEqual(ops.map((op, seq) => ({ seq, op })))
        expect(reference.allOps(), `seed ${seed}`).toHaveLength(ops.length)
      }
    })

    it('serves a cut log from a new relay, with every check still in force (20 seeds)', () => {
      for (let seed = 0; seed < 20; seed++) {
        const { ops, reference } = history(seed)
        const kind = fresh()
        const before = start(kind.stores, { snapshotEvery: 16 })
        before.push(ops)
        before.relay.close()
        expect(kind.archive().length, `seed ${seed}`).toBeGreaterThan(0)

        const { relay, writer, push, welcomeFor } = start(fresh === memory ? kind.stores : new FileStores((kind as ReturnType<typeof onDisk>).dir))
        // Nothing, behind the base, and at the base: a snapshot, a start over, and plain ops.
        const empty = welcomeFor({})
        expect('startOver' in empty, `seed ${seed}`).toBe(false)
        expect(built(empty).itemIds(), `seed ${seed}`).toEqual(reference.itemIds())
        // Read only now: a join with nothing may bring the snapshot up to date, and that cuts the log once more.
        const cut = kind.archive().length
        const behind = welcomeFor(versionAfter(ops.slice(0, cut - 1)))
        expect(behind.startOver, `seed ${seed}`).toBe(true)
        expect(built(behind).itemIds(), `seed ${seed}`).toEqual(reference.itemIds())
        const level = welcomeFor(versionAfter(ops.slice(0, cut)))
        expect('snapshot' in level, `seed ${seed}`).toBe(false)
        expect(level.ops, `seed ${seed}`).toEqual(ops.slice(cut))

        // Ops from below the base are known as logged: acked, and not logged twice.
        writer.take()
        push(ops.slice(0, 7))
        expect(writer.take().map((m) => m.t), `seed ${seed}`).toEqual(['ack'])
        // The flags of the ops below the base come from the base. A delete there is still known as a delete.
        const deleted = ops.slice(0, cut).find((op): op is DeleteOp => op.kind === 'del')
        const typed = new Doc('zed')
        const [next] = typed.insert(0, 'z') as [InsertOp]
        if (deleted !== undefined) {
          relay.receive(writer, frame({ t: 'ops', ops: [{ ...next, originLeft: deleted.id, parents: [deleted.id] }] }))
          expect(writer.take().map((m) => (m.t === 'error' ? m.code : m.t)), `seed ${seed}`).toEqual(['bad-message'])
        }
        const again = start(fresh === memory ? kind.stores : new FileStores((kind as ReturnType<typeof onDisk>).dir))
        again.relay.receive(again.writer, frame({ t: 'ops', ops: [{ ...next, id: { agent: 'zed', seq: 1 } }] }))
        expect(again.writer.take().map((m) => (m.t === 'error' ? m.code : m.t)), `seed ${seed}`).toEqual(['gap'])
        relay.close()
        again.relay.close()
        expect(kind.look((log) => log.size), `seed ${seed}`).toBe(ops.length)
      }
    })

    it('goes on cutting after a restart, and the archive never holds an entry twice', () => {
      const { ops } = history(31, 400)
      const kind = fresh()
      const third = Math.floor(ops.length / 3)
      let cuts: number[] = []
      for (const part of [ops.slice(0, third), ops.slice(third, 2 * third), ops.slice(2 * third)]) {
        const { relay, push } = start(fresh === memory ? kind.stores : new FileStores((kind as ReturnType<typeof onDisk>).dir), { snapshotEvery: 16 })
        push(part)
        relay.close()
        cuts = [...cuts, kind.archive().length]
      }
      expect(cuts[0]!).toBeGreaterThan(0)
      expect(cuts[1]!).toBeGreaterThan(cuts[0]!)
      expect(cuts[2]!).toBeGreaterThan(cuts[1]!)
      const hot = kind.look((log) => [...log.readFrom(log.base)])
      expect([...kind.archive(), ...hot]).toEqual(ops.map((op, seq) => ({ seq, op })))
    })

    it('opens a cut log from its snapshot too, and still knows where the log begins', () => {
      const { ops, reference } = history(7)
      const kind = fresh()
      const before = start(kind.stores, { snapshotEvery: 16 })
      before.push(ops)
      before.relay.close()
      const cut = kind.archive().length
      const { welcomeFor } = start(fresh === memory ? kind.stores : new FileStores((kind as ReturnType<typeof onDisk>).dir), { flagsFromSnapshot: true })
      expect(welcomeFor(versionAfter(ops.slice(0, cut - 1))).startOver).toBe(true)
      expect(welcomeFor(versionAfter(ops.slice(0, cut))).ops).toEqual(ops.slice(cut))
      expect(built(welcomeFor({})).itemIds()).toEqual(reference.itemIds())
    })

    it('leaves a log that was cut as it is when told not to cut, and cuts no further', () => {
      const { ops, reference } = history(8, 300)
      const half = Math.floor(ops.length / 2)
      const kind = fresh()
      const before = start(kind.stores, { snapshotEvery: 16 })
      before.push(ops.slice(0, half))
      before.relay.close()
      const cut = kind.archive().length
      expect(cut).toBeGreaterThan(0)
      const { relay, push, welcomeFor } = start(fresh === memory ? kind.stores : new FileStores((kind as ReturnType<typeof onDisk>).dir), { snapshotEvery: 16, cutLog: false })
      push(ops.slice(half))
      expect(welcomeFor(versionAfter(ops.slice(0, cut - 1))).startOver).toBe(true)
      expect(built(welcomeFor({})).itemIds()).toEqual(reference.itemIds())
      relay.close()
      expect(kind.archive()).toHaveLength(cut)
    })

    it('reports a cut that fails, loses nothing, and cuts at the next snapshot', () => {
      const { ops, reference } = history(9, 300)
      const kind = fresh()
      let failing = true
      const tried: number[] = []
      const stores: OpLogStores = {
        open: (docName, algorithm) => {
          const log = kind.stores.open(docName, algorithm)
          return passOn(log, {
            cutBelow: (base) => {
              tried.push(base.seq)
              if (failing) throw new Error('disk full')
              log.cutBelow(base)
            },
          })
        },
      }
      const errors: string[] = []
      const { relay, push, welcomeFor } = start(stores, { snapshotEvery: 16, onCutError: (docName, error) => errors.push(`${docName}: ${(error as Error).message}`) })
      const half = Math.floor(ops.length / 2)
      push(ops.slice(0, half))
      expect(tried.length).toBeGreaterThan(1)
      expect(errors).toEqual(tried.map(() => 'notes: disk full'))
      // Nothing was cut, so nobody is behind a base: a client far behind gets ops.
      const late = welcomeFor({ late: 0 })
      expect('startOver' in late).toBe(false)
      expect(late.ops).toEqual(ops.slice(0, half))

      failing = false
      const before = tried.length
      push(ops.slice(half))
      expect(tried.length).toBeGreaterThan(before)
      expect(errors).toHaveLength(before)
      expect(welcomeFor({ late: 0 }).startOver).toBe(true)
      expect(built(welcomeFor({})).itemIds()).toEqual(reference.itemIds())
      relay.close()
      expect(kind.archive().length).toBe(tried.at(-1))
      const hot = kind.look((log) => [...log.readFrom(log.base)])
      expect([...kind.archive(), ...hot]).toEqual(ops.map((op, seq) => ({ seq, op })))
    })

    it('never cuts at a snapshot that could not be saved', () => {
      const { ops } = history(10, 200)
      const kind = fresh()
      let saves = 0
      const savedAt: number[] = []
      const cutAt: number[] = []
      const expected: Array<number | undefined> = []
      const stores: OpLogStores = {
        open: (docName, algorithm) => {
          const log = kind.stores.open(docName, algorithm)
          return passOn(log, {
            saveSnapshot: (saved) => {
              // Every second save fails.
              if (saves++ % 2 === 1) throw new Error('disk full')
              log.saveSnapshot(saved)
              savedAt.push(saved.seq)
            },
            cutBelow: (base) => {
              cutAt.push(base.seq)
              expected.push(savedAt.at(-2))
              log.cutBelow(base)
            },
          })
        },
      }
      const { relay, push } = start(stores, { snapshotEvery: 8 })
      push(ops)
      relay.close()
      expect(saves).toBeGreaterThan(4)
      expect(saves).toBeGreaterThan(savedAt.length)
      expect(cutAt.length).toBeGreaterThan(0)
      // Each base was the snapshot saved before the newest one: never the newest, never one that was not saved.
      expect(cutAt).toEqual(expected)
      const { base, saved } = kind.look((log) => ({ base: log.loadBase(), saved: log.loadSnapshot() }))
      expect(base!.seq).toBe(cutAt.at(-1))
      expect(saved!.seq).toBeGreaterThan(base!.seq)
      expect(base).toEqual(snapshotOf(ops.slice(0, base!.seq)))
    })
  })
}

describe('the relay cutting a log on disk', () => {
  /** A relay that logged `ops` with a snapshot every 16 ops and was closed, in its own folder. */
  const closed = (ops: readonly Op[]) => {
    const kind = onDisk()
    const { relay, push } = start(kind.stores, { snapshotEvery: 16 })
    push(ops)
    relay.close()
    return { ...kind, file: (name: string): string => join(kind.dir, `notes.${name}`) }
  }

  it('serves the base as the snapshot when the snapshot file is lost, and does not cut there twice', () => {
    const { ops, reference } = history(21, 300)
    const half = Math.floor(ops.length / 2)
    const { dir, file, archive, look } = closed(ops.slice(0, half))
    const cut = archive().length
    rmSync(file('snapshot.json'))

    const errors: unknown[] = []
    const { relay, push, welcomeFor } = start(new FileStores(dir), { snapshotEvery: 16, onCutError: (_doc, error) => errors.push(error) })
    const empty = welcomeFor({})
    // The join caught the snapshot up, from the base. That newest one is what it got.
    expect(empty.ops).toEqual([])
    expect(built(empty).itemIds()).toEqual(snapshotAsDoc(ops.slice(0, half)).itemIds())
    // The snapshot before it was the base itself, so nothing was cut, and no cut was tried.
    expect(archive()).toHaveLength(cut)
    expect(errors).toEqual([])
    push(ops.slice(half))
    relay.close()
    expect(archive().length).toBeGreaterThan(cut)
    expect(built(start(new FileStores(dir)).welcomeFor({})).itemIds()).toEqual(reference.itemIds())
    const hot = look((log) => [...log.readFrom(log.base)])
    expect([...archive(), ...hot]).toEqual(ops.map((op, seq) => ({ seq, op })))
  })

  it('treats a snapshot from before the cut as absent', () => {
    const { ops, reference } = history(22)
    const { dir, file, archive } = closed(ops)
    const cut = archive().length
    // A snapshot file that covers less than the base, as a backup put back by hand might.
    writeFileSync(file('snapshot.json'), JSON.stringify({ format: 'dipper-snapshot', version: 1, doc: 'notes', ...snapshotOf(ops.slice(0, cut - 3)) }))
    const { welcomeFor } = start(new FileStores(dir))
    expect(built(welcomeFor({})).itemIds()).toEqual(reference.itemIds())
  })

  it('moves its base when the store put the new base in place and could not write the log again', () => {
    const { ops, reference } = history(23, 300)
    const half = Math.floor(ops.length / 2)
    const { dir, file, archive, look } = closed(ops.slice(0, half))
    const cut = archive().length
    // A directory where the temporary log has to go: every cut gets as far as the base and stops.
    mkdirSync(file('jsonl.tmp'))
    const errors: unknown[] = []
    const { relay, push, welcomeFor } = start(new FileStores(dir), { snapshotEvery: 16, onCutError: (_doc, error) => errors.push(error) })
    push(ops.slice(half))
    expect(errors.length).toBeGreaterThan(0)
    expect(built(welcomeFor({})).itemIds()).toEqual(reference.itemIds())
    // Read after that join: it may have brought the snapshot up to date, which cuts once more.
    const moved = archive().length
    expect(moved).toBeGreaterThan(cut)
    // The relay goes by where the store says the log begins now.
    expect(welcomeFor(versionAfter(ops.slice(0, moved - 1))).startOver).toBe(true)
    expect(welcomeFor(versionAfter(ops.slice(0, moved))).ops).toEqual(ops.slice(moved))
    relay.close()
    // The file still begins at the old place. A new relay opens it at the base.
    expect(JSON.parse(readFileSync(file('jsonl'), 'utf8').split('\n')[0]!)).toMatchObject({ base: cut })
    expect(look((log) => log.base)).toBe(moved)
    const after = start(new FileStores(dir), { snapshotEvery: 16 })
    expect(after.welcomeFor(versionAfter(ops.slice(0, moved))).ops).toEqual(ops.slice(moved))
    expect(built(after.welcomeFor({})).itemIds()).toEqual(reference.itemIds())
  })

  it('refuses to open a document whose base is not of its log', () => {
    const { ops } = history(24)
    const { dir, file, archive } = closed(ops)
    const cut = archive().length
    const good = readFileSync(file('base.json'))
    const base = (snapshot: SavedSnapshot['snapshot']): void =>
      writeFileSync(file('base.json'), JSON.stringify({ format: 'dipper-base', version: 1, doc: 'notes', seq: cut, snapshot }))
    const hello = (): void => new Relay(new FileStores(dir)).receive(new Conn(), frame({ t: 'hello', doc: 'notes', agent: 'late', version: {} }))

    // It says it covers `cut` ops and holds fewer.
    base(snapshotOf(ops.slice(0, cut - 2)).snapshot)
    expect(hello).toThrow(/the base of notes covers \d+ ops, not the \d+ it says/)
    // The right number of ops, of some other document: the log after it does not fit.
    const other = new Doc('zed')
    other.insert(0, 'x'.repeat(cut))
    base(other.snapshot())
    expect(hello).toThrow(/log of notes is not in causal order at sequence number \d+/)
    // An item its own version does not cover: the store already turns that away.
    const real = snapshotOf(ops.slice(0, cut)).snapshot
    base({ ...real, version: { ...real.version, ann: 0 } })
    expect(hello).toThrow(/corrupt base .*notes\.base\.json: malformed snapshot/)

    writeFileSync(file('base.json'), good)
    expect(hello).not.toThrow()
  })

  it('keeps the files read on open within 2 + 2k times the snapshot, with the rule by bytes (k = 2)', () => {
    const k = 2
    const { ops } = history(25, 4000)
    const { dir, stores } = onDisk()
    const size = (name: string): number => statSync(join(dir, `notes.${name}`), { throwIfNoEntry: false })?.size ?? 0
    let cuts = 0
    let worst = 0
    const { relay, writer } = start(
      {
        open: (docName, algorithm) => {
          const log = stores.open(docName, algorithm)
          return passOn(log, {
            cutBelow: (base) => {
              log.cutBelow(base)
              cuts++
            },
          })
        },
      },
      { snapshotEvery: 20, snapshotTailFactor: k },
    )
    const batch = 20
    let largestBatch = 0
    for (let i = 0; i < ops.length; i += batch) {
      const before = size('jsonl')
      relay.receive(writer, frame({ t: 'ops', ops: ops.slice(i, i + batch) }))
      if (cuts === 0) continue
      // What a relay reads to open the document: the base, the snapshot and the log. Checked after every batch, so after every cut too.
      const read = size('base.json') + size('snapshot.json') + size('jsonl')
      largestBatch = Math.max(largestBatch, size('jsonl') - before)
      const bound = (2 + 2 * k) * size('snapshot.json') + 2 * largestBatch
      expect(read, `after ${i + batch} ops`).toBeLessThanOrEqual(bound)
      worst = Math.max(worst, read / size('snapshot.json'))
    }
    relay.close()
    // Few cuts for this many ops: a typed batch is one short line, so the log is slow to outweigh a snapshot.
    expect(cuts).toBeGreaterThan(3)
    // The bound is not slack: the files come to more than half of it.
    expect(worst).toBeGreaterThan((2 + 2 * k) / 2)
    expect(ops.length).toBeGreaterThan(4000)
    expect(size('archive.jsonl')).toBeGreaterThan(0)
  })
})

describe('building a snapshot of a cut log', () => {
  /** A store whose log of `ops` was cut below the first `cut` of them. */
  const cutLog = (ops: readonly Op[], cut: number): OpLogStore => {
    const log = new MemoryStores().open('notes', 'fuguemax')
    log.append(ops)
    log.cutBelow(snapshotOf(ops.slice(0, cut)))
    return log
  }

  it('starts from the base when there is no snapshot to build on, or one that does not fit', () => {
    const { ops } = history(41)
    const log = cutLog(ops, 60)
    const whole = snapshotOf(ops)
    expect(buildSnapshot(log, null)).toEqual(whole)
    // From before the cut: the log no longer holds the ops after it.
    expect(buildSnapshot(log, snapshotOf(ops.slice(0, 40)))).toEqual(whole)
    // Of another document.
    const other = new Doc('zed')
    other.insert(0, 'x'.repeat(80))
    expect(buildSnapshot(log, { seq: 80, snapshot: other.snapshot() })).toEqual(whole)
    // One that fits is built on, as before.
    expect(buildSnapshot(log, snapshotOf(ops.slice(0, 90)))).toEqual(whole)
    const same = snapshotOf(ops)
    expect(buildSnapshot(log, same)).toBe(same)
    log.close()
  })

  it('reads no op from below the base', () => {
    const { ops } = history(42)
    const log = cutLog(ops, 50)
    const from: number[] = []
    const watching = passOn(log, {
      readFrom: (seq) => {
        from.push(seq)
        return log.readFrom(seq)
      },
      runsFrom: (seq) => {
        from.push(seq)
        return log.runsFrom(seq)
      },
    })
    expect(buildSnapshot(watching, null)).toEqual(snapshotOf(ops))
    expect(buildSnapshot(watching, snapshotOf(ops.slice(0, 70)))).toEqual(snapshotOf(ops))
    expect(from).toEqual([50, 70])
    log.close()
  })
})

/** The document that holds exactly `ops`. */
function snapshotAsDoc(ops: readonly Op[]): Doc {
  const doc = new Doc('whole')
  doc.applyAll(ops)
  return doc
}
