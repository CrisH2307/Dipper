import { describe, expect, it } from 'vitest'
import { Doc, packOps, runLength, unpackRun } from '@dipper/core'
import type { Op } from '@dipper/core'
import { HELD_RUN_OPS } from '../src/store/held.ts'
import type { DocRecord, LogEntry, OpLogStores, SavedSnapshot } from '../src/store/types.ts'

/**
 * How many bytes a batch of `ops` takes in a log when its first op gets the
 * sequence number `seq`: one line per run, each a line of JSON with the
 * sequence number of its first op. Worked out here by hand, apart from the
 * code under test.
 */
export const batchBytes = (seq: number, ops: readonly Op[]): number => {
  let at = seq
  let bytes = 0
  for (const run of packOps(ops)) {
    bytes += Buffer.byteLength(`${JSON.stringify({ seq: at, run })}\n`)
    at += runLength(run)
  }
  return bytes
}

/** Reads the archive of a document past the store, which has no call for it: the relay never reads an archive. */
export type ReadArchive = (docName: string) => LogEntry[]

/** What the relay relies on from any store. Run against each implementation. */
export const storeContract = (name: string, withStores: (run: (stores: OpLogStores, archived: ReadArchive) => void) => void): void => {
  describe(`${name}: store contract`, () => {
    it('numbers appended ops from 0 with no gaps and reads them back in order', () => {
      withStores((stores) => {
        const ops = new Doc('ann').insert(0, 'abcde')
        const log = stores.open('notes', 'fuguemax')
        expect(log.size).toBe(0)
        expect(log.append(ops.slice(0, 2))).toEqual([0, 1])
        expect(log.append([])).toEqual([])
        expect(log.append(ops.slice(2))).toEqual([2, 3, 4])
        expect(log.size).toBe(5)
        expect(log.readFrom(0)).toEqual(ops.map((op, seq) => ({ seq, op })))
        expect(log.readFrom(3)).toEqual(ops.slice(3).map((op, i) => ({ seq: 3 + i, op })))
        expect(log.readFrom(5)).toEqual([])
        expect(() => log.readFrom(-1)).toThrow(RangeError)
        log.close()
      })
    })

    it('packs the log at a cut: key presses that came one per batch take one line, and no line crosses the newest snapshot', () => {
      withStores((stores) => {
        const typedLog = (name: string) => {
          const doc = new Doc('ann')
          const ops: Op[] = []
          const log = stores.open(name, 'fuguemax')
          // Eight key presses, one of two bytes and one of four, so that bytes and characters differ.
          for (const ch of 'abcd\u00e9fg\u{1F600}') {
            const made = doc.insert(doc.length, ch)
            ops.push(...made)
            log.append(made)
          }
          const at = (seq: number): SavedSnapshot => {
            const upTo = new Doc('relay')
            upTo.applyAll(ops.slice(0, seq))
            return { seq, snapshot: upTo.snapshot() }
          }
          return { ops, log, at }
        }
        const perBatch = (ops: readonly Op[], from: number, to: number): number => ops.slice(from, to).reduce((sum, op, i) => sum + batchBytes(from + i, [op]), 0)

        // With a newest snapshot at 6: the log after a cut at 2 is the line 2 to 6 and the line 6 to 8.
        const { ops, log, at } = typedLog('notes')
        expect(log.bytesFrom(0)).toBe(perBatch(ops, 0, 8))
        log.saveSnapshot(at(6))
        log.cutBelow(at(2))
        expect(log.bytesFrom(2)).toBe(batchBytes(2, ops.slice(2, 6)) + batchBytes(6, ops.slice(6)))
        expect(log.bytesFrom(6)).toBe(batchBytes(6, ops.slice(6)))
        // Inside a line: the rest of that line as a line of its own, and the lines after it.
        expect(log.bytesFrom(4)).toBe(batchBytes(4, ops.slice(4, 6)) + batchBytes(6, ops.slice(6)))
        expect(log.bytesFrom(2)).toBeLessThan(perBatch(ops, 2, 8) / 2)
        expect(log.readFrom(2)).toEqual(ops.slice(2).map((op, i) => ({ seq: 2 + i, op })))
        // An append after the cut is a line of its own again.
        const more = new Doc('bob').insert(0, 'z')
        log.append(more)
        expect(log.bytesFrom(2)).toBe(batchBytes(2, ops.slice(2, 6)) + batchBytes(6, ops.slice(6)) + batchBytes(8, more))
        log.close()

        // With no snapshot known: one line from the base to the end.
        const other = typedLog('other')
        other.log.cutBelow(other.at(2))
        expect(other.log.bytesFrom(2)).toBe(batchBytes(2, other.ops.slice(2)))
        other.log.close()

        // A paste longer than a store holds in one run: the lines of the log are the runs as held, from the base.
        const long = new Doc('ann')
        const pasted = long.insert(0, 'x'.repeat(5_000))
        const big = stores.open('big', 'fuguemax')
        big.append(pasted)
        expect(big.bytesFrom(0)).toBe(batchBytes(0, pasted))
        const upTo = new Doc('relay')
        upTo.applyAll(pasted.slice(0, 100))
        big.cutBelow({ seq: 100, snapshot: upTo.snapshot() })
        expect(big.bytesFrom(100)).toBe(batchBytes(100, pasted.slice(100, 100 + HELD_RUN_OPS)) + batchBytes(100 + HELD_RUN_OPS, pasted.slice(100 + HELD_RUN_OPS)))
        expect(big.readFrom(4_990)).toEqual(pasted.slice(4_990).map((op, i) => ({ seq: 4_990 + i, op })))
        big.close()
        const reopened = stores.open('big', 'fuguemax')
        expect(reopened.bytesFrom(100)).toBe(batchBytes(100, pasted.slice(100, 100 + HELD_RUN_OPS)) + batchBytes(100 + HELD_RUN_OPS, pasted.slice(100 + HELD_RUN_OPS)))
        reopened.close()

        // A store knows the newest snapshot only once it has saved or read it since it was opened.
        const third = typedLog('third')
        third.log.saveSnapshot(third.at(6))
        third.log.close()
        const unread = stores.open('third', 'fuguemax')
        unread.cutBelow(third.at(2))
        expect(unread.bytesFrom(2)).toBe(batchBytes(2, third.ops.slice(2)))
        unread.close()

        const fourth = typedLog('fourth')
        fourth.log.saveSnapshot(fourth.at(6))
        fourth.log.close()
        const read = stores.open('fourth', 'fuguemax')
        expect(read.loadSnapshot()?.seq).toBe(6)
        read.cutBelow(fourth.at(2))
        expect(read.bytesFrom(2)).toBe(batchBytes(2, fourth.ops.slice(2, 6)) + batchBytes(6, fourth.ops.slice(6)))
        expect(read.bytesFrom(6)).toBe(batchBytes(6, fourth.ops.slice(6)))
        read.close()
      })
    })

    it('gives the same ops as runs, from any sequence number, in a log of typing, deletes and two writers', () => {
      withStores((stores) => {
        const ann = new Doc('ann')
        const bob = new Doc('bob')
        const log = stores.open('notes', 'fuguemax')
        const all: Op[] = []
        const add = (ops: Op[]): void => {
          all.push(...ops)
          log.append(ops)
        }
        // One key press per batch, a pasted word, Backspace, and the other writer in between.
        for (const ch of 'hello') add(ann.insert(ann.length, ch))
        add(bob.insert(0, 'x😀y'))
        for (let n = 0; n < 3; n++) add(ann.delete(ann.length - 1))
        add(ann.insert(2, ' world'))
        add(bob.delete(0, 2))
        for (let seq = 0; seq <= all.length; seq++) {
          const runs = log.runsFrom(seq)
          expect(runs.flatMap((run) => unpackRun(run)), `from ${seq}`).toEqual(all.slice(seq))
          expect(log.readFrom(seq).map((entry) => entry.op)).toEqual(all.slice(seq))
        }
        // Five key presses that came in five batches are held as one run.
        expect(log.runsFrom(0)[0]).toEqual({ a: 'ann', s: 0, l: 1, i: 0, p: [], t: 'hello', ol: null })
        expect(() => log.runsFrom(-1)).toThrow(RangeError)
        expect(() => log.runsFrom(0.5)).toThrow(RangeError)

        const upTo7 = new Doc('base')
        upTo7.applyAll(all.slice(0, 7))
        log.cutBelow({ seq: 7, snapshot: upTo7.snapshot() })
        expect(() => log.runsFrom(6)).toThrow(RangeError)
        for (let seq = 7; seq <= all.length; seq++) expect(log.runsFrom(seq).flatMap((run) => unpackRun(run)), `after the cut, from ${seq}`).toEqual(all.slice(seq))
        log.close()
        expect(() => log.runsFrom(7)).toThrow(/closed/)
      })
    })

    it('counts the bytes of the log from any entry on, the same after close and open', () => {
      withStores((stores) => {
        // The third character takes 2 bytes as UTF-8, and it must count as 2.
        const ops = new Doc('ann').insert(0, 'ab\u00e9de')
        let log = stores.open('notes', 'fuguemax')
        expect(log.bytesFrom(0)).toBe(0)
        log.append(ops.slice(0, 2))
        log.append(ops.slice(2))
        const from = (): number[] => [0, 1, 2, 3, 4, 5].map((seq) => log.bytesFrom(seq))
        const before = from()
        expect(before[5]).toBe(0)
        // Two batches, each a run, so two lines. From where a line begins, the bytes are those of the lines from there on.
        expect(before[2]).toBe(batchBytes(2, ops.slice(2)))
        expect(before[0]).toBe(batchBytes(0, ops.slice(0, 2)) + before[2]!)
        // The line with the character of 2 bytes is one byte longer than its text as JSON has characters.
        expect(before[2]).toBe(JSON.stringify({ seq: 2, run: packOps(ops.slice(2))[0] }).length + 1 + 1)
        // From inside a line, the ops of that line from there on count as the line they would be by themselves.
        expect(before[1]).toBe(batchBytes(1, ops.slice(1, 2)) + before[2]!)
        expect(before[3]).toBe(batchBytes(3, ops.slice(3)))
        expect(before[4]).toBe(batchBytes(4, ops.slice(4)))
        // A typed batch costs far less than one line per op would.
        expect(before[0]).toBeLessThan(Buffer.byteLength(JSON.stringify(ops)) / 2)
        for (const bad of [-1, 6, 1.5]) expect(() => log.bytesFrom(bad)).toThrow(RangeError)
        log.close()
        expect(() => log.bytesFrom(0)).toThrow(/closed/)
        log = stores.open('notes', 'fuguemax')
        expect(from()).toEqual(before)
        log.close()
      })
    })

    it('keeps the log and its algorithm across close and open', () => {
      withStores((stores) => {
        const ops = new Doc('ann').insert(0, 'abc')
        const first = stores.open('notes', 'rga')
        first.append(ops.slice(0, 2))
        first.close()
        const second = stores.open('notes', 'fuguemax')
        expect(second.algorithm).toBe('rga')
        expect(second.docName).toBe('notes')
        expect(second.readFrom(0).map((e) => e.op)).toEqual(ops.slice(0, 2))
        expect(second.append(ops.slice(2))).toEqual([2])
        second.close()
        const third = stores.open('notes', 'rga')
        expect(third.readFrom(0)).toEqual(ops.map((op, seq) => ({ seq, op })))
        third.close()
      })
    })

    it('forgets a log that was opened but never appended to', () => {
      withStores((stores) => {
        const first = stores.open('notes', 'rga')
        expect(first.algorithm).toBe('rga')
        first.close()
        const second = stores.open('notes', 'fuguemax')
        expect(second.algorithm).toBe('fuguemax')
        second.close()
      })
    })

    it('keeps documents apart', () => {
      withStores((stores) => {
        const a = stores.open('a', 'rga')
        const b = stores.open('b', 'fuguemax')
        a.append(new Doc('ann').insert(0, 'x'))
        expect(b.size).toBe(0)
        expect(b.algorithm).toBe('fuguemax')
        a.close()
        b.close()
      })
    })

    it('refuses a second open of one log, and any use after close', () => {
      withStores((stores) => {
        const log = stores.open('notes', 'rga')
        expect(() => stores.open('notes', 'rga')).toThrow(/already open/)
        log.close()
        expect(() => log.append(new Doc('ann').insert(0, 'x'))).toThrow(/closed/)
        expect(() => log.readFrom(0)).toThrow(/closed/)
        stores.open('notes', 'rga').close()
      })
    })

    it('keeps the newest snapshot across close and open', () => {
      withStores((stores) => {
        const doc = new Doc('ann')
        const log = stores.open('notes', 'fuguemax')
        expect(log.loadSnapshot()).toBeNull()
        log.append(doc.insert(0, 'abc'))
        log.saveSnapshot({ seq: 3, snapshot: doc.snapshot() })
        log.append(doc.insert(3, 'de'))
        log.append(doc.delete(0, 1))
        const saved = { seq: 6, snapshot: doc.snapshot() }
        log.saveSnapshot(saved)
        expect(log.loadSnapshot()).toEqual(saved)
        log.close()
        const again = stores.open('notes', 'fuguemax')
        expect(again.loadSnapshot()).toEqual(saved)
        const copy = new Doc('bob')
        copy.loadSnapshot(again.loadSnapshot()!.snapshot)
        expect(copy.text()).toBe('bcde')
        again.close()
      })
    })

    it('refuses a snapshot that does not fit the log', () => {
      withStores((stores) => {
        const doc = new Doc('ann')
        const log = stores.open('notes', 'fuguemax')
        expect(() => log.saveSnapshot({ seq: 0, snapshot: doc.snapshot() })).toThrow(RangeError)
        log.append(doc.insert(0, 'abc'))
        expect(() => log.saveSnapshot({ seq: 4, snapshot: doc.snapshot() })).toThrow(RangeError)
        expect(() => log.saveSnapshot({ seq: 3, snapshot: { ...doc.snapshot(), algorithm: 'rga' } })).toThrow(/does not fit/)
        expect(log.loadSnapshot()).toBeNull()
        log.close()
        expect(() => log.saveSnapshot({ seq: 3, snapshot: doc.snapshot() })).toThrow(/closed/)
        expect(() => log.loadSnapshot()).toThrow(/closed/)
      })
    })

    it('keeps the snapshots of two documents apart', () => {
      withStores((stores) => {
        const doc = new Doc('ann')
        const a = stores.open('a', 'fuguemax')
        const b = stores.open('b', 'fuguemax')
        a.append(doc.insert(0, 'x'))
        a.saveSnapshot({ seq: 1, snapshot: doc.snapshot() })
        expect(b.loadSnapshot()).toBeNull()
        a.close()
        b.close()
      })
    })

    /** Twelve ops of one writer, and a snapshot of exactly the first `seq` of them. */
    const typed = () => {
      const doc = new Doc('ann')
      const ops = [...doc.insert(0, 'abcdefgh'), ...doc.delete(2, 2), ...doc.insert(0, 'h\u00e9')]
      const baseAt = (seq: number): SavedSnapshot => {
        const upTo = new Doc('relay')
        upTo.applyAll(ops.slice(0, seq))
        return { seq, snapshot: upTo.snapshot() }
      }
      return { ops, baseAt }
    }

    it('cuts the log below a base: the rest reads the same, seqs stay, and the archive holds what was cut', () => {
      withStores((stores, archived) => {
        const { ops, baseAt } = typed()
        let log = stores.open('notes', 'fuguemax')
        log.append(ops.slice(0, 10))
        expect(log.base).toBe(0)
        expect(log.loadBase()).toBeNull()
        expect(archived('notes')).toEqual([])
        const whole = [...log.readFrom(0)]
        const bytesFrom5 = log.bytesFrom(5)

        const base = baseAt(5)
        log.cutBelow(base)
        expect(log.base).toBe(5)
        expect(log.size).toBe(10)
        expect(log.readFrom(5)).toEqual(whole.slice(5))
        expect(log.readFrom(8)).toEqual(whole.slice(8))
        expect(log.readFrom(10)).toEqual([])
        for (const below of [0, 4]) expect(() => log.readFrom(below), `readFrom ${below}`).toThrow(RangeError)
        expect(log.bytesFrom(5)).toBe(bytesFrom5)
        expect(log.bytesFrom(10)).toBe(0)
        for (const below of [0, 4]) expect(() => log.bytesFrom(below), `bytesFrom ${below}`).toThrow(RangeError)
        expect(log.loadBase()).toEqual(base)
        expect(archived('notes')).toEqual(whole.slice(0, 5))
        // Appends go on with the absolute sequence numbers.
        expect(log.append(ops.slice(10))).toEqual([10, 11])
        const all = [...whole, { seq: 10, op: ops[10] }, { seq: 11, op: ops[11] }]

        // The same after close and open.
        log.close()
        log = stores.open('notes', 'fuguemax')
        expect([log.base, log.size]).toEqual([5, 12])
        expect(log.readFrom(5)).toEqual(all.slice(5))
        expect(() => log.readFrom(4)).toThrow(RangeError)
        expect(log.loadBase()).toEqual(base)
        expect(log.bytesFrom(5)).toBe(bytesFrom5 + batchBytes(10, ops.slice(10)))

        // A second cut, further on. The archive followed by the log is the whole log, entry for entry.
        const later = baseAt(9)
        log.cutBelow(later)
        expect([log.base, log.size]).toEqual([9, 12])
        expect(log.loadBase()).toEqual(later)
        expect([...archived('notes'), ...log.readFrom(9)]).toEqual(all)
        expect(archived('notes')).toEqual(all.slice(0, 9))
        expect(log.append(new Doc('bob').insert(0, 'z'))).toEqual([12])
        log.close()
        log = stores.open('notes', 'fuguemax')
        expect([log.base, log.size]).toEqual([9, 13])
        expect([...archived('notes'), ...log.readFrom(9)].slice(0, 12)).toEqual(all)
        log.close()
      })
    })

    it('cuts at the very end of the log and goes on from there', () => {
      withStores((stores, archived) => {
        const { ops, baseAt } = typed()
        let log = stores.open('notes', 'fuguemax')
        log.append(ops)
        log.cutBelow(baseAt(12))
        expect([log.base, log.size]).toEqual([12, 12])
        expect(log.readFrom(12)).toEqual([])
        expect(log.bytesFrom(12)).toBe(0)
        log.close()
        log = stores.open('notes', 'fuguemax')
        expect([log.base, log.size, log.algorithm]).toEqual([12, 12, 'fuguemax'])
        const more = new Doc('bob').insert(0, 'z')
        expect(log.append(more)).toEqual([12])
        expect(log.readFrom(12)).toEqual([{ seq: 12, op: more[0] }])
        expect(archived('notes')).toHaveLength(12)
        log.close()
      })
    })

    it('refuses a cut that does not fit the log, and changes nothing', () => {
      withStores((stores, archived) => {
        const { ops, baseAt } = typed()
        const log = stores.open('notes', 'fuguemax')
        log.append(ops)
        expect(() => log.cutBelow(baseAt(0))).toThrow(RangeError)
        expect(() => log.cutBelow({ ...baseAt(12), seq: 13 })).toThrow(RangeError)
        expect(() => log.cutBelow({ seq: 5, snapshot: { ...baseAt(5).snapshot, algorithm: 'rga' } })).toThrow(/does not fit/)
        expect([log.base, archived('notes').length]).toEqual([0, 0])
        log.cutBelow(baseAt(6))
        // A base can only move forward.
        for (const seq of [6, 3]) expect(() => log.cutBelow(baseAt(seq)), `cut at ${seq}`).toThrow(RangeError)
        expect(log.base).toBe(6)
        expect(archived('notes')).toHaveLength(6)
        expect(log.readFrom(6)).toHaveLength(6)
        log.close()
        expect(() => log.cutBelow(baseAt(8))).toThrow(/closed/)
        expect(() => log.loadBase()).toThrow(/closed/)
      })
    })

    it('keeps only a snapshot that holds everything below the base', () => {
      withStores((stores) => {
        const { ops, baseAt } = typed()
        let log = stores.open('notes', 'fuguemax')
        log.append(ops)
        log.saveSnapshot(baseAt(4))
        log.cutBelow(baseAt(6))
        // The snapshot from before the cut covers less than the base: it is of no use any more.
        expect(log.loadSnapshot()).toBeNull()
        expect(() => log.saveSnapshot(baseAt(5))).toThrow(RangeError)
        log.saveSnapshot(baseAt(6))
        log.saveSnapshot(baseAt(10))
        log.close()
        log = stores.open('notes', 'fuguemax')
        expect(log.loadSnapshot()).toEqual(baseAt(10))
        log.close()
      })
    })

    it('keeps the base and the archive of two documents apart', () => {
      withStores((stores, archived) => {
        const { ops, baseAt } = typed()
        const a = stores.open('a', 'fuguemax')
        const b = stores.open('b', 'fuguemax')
        a.append(ops)
        b.append(ops)
        a.cutBelow(baseAt(7))
        expect([a.base, b.base]).toEqual([7, 0])
        expect(b.loadBase()).toBeNull()
        expect([archived('a').length, archived('b').length]).toEqual([7, 0])
        expect(b.readFrom(0)).toHaveLength(12)
        a.close()
        b.close()
      })
    })

    const record: DocRecord = { id: 'notes', title: 'Kế hoạch \u{1F600}', createdAt: 1000, updatedAt: 2000, deletedAt: null }

    it('has no record for a document that was never given one', () => {
      withStores((stores) => {
        const log = stores.open('notes', 'fuguemax')
        expect(log.loadRecord()).toBeNull()
        log.append(new Doc('ann').insert(0, 'abc'))
        expect(log.loadRecord()).toBeNull()
        log.close()
      })
    })

    it('reads a saved record back the same after a reopen, and the newest one wins', () => {
      withStores((stores) => {
        const log = stores.open('notes', 'fuguemax')
        log.saveRecord(record)
        expect(log.loadRecord()).toEqual(record)
        log.close()
        const again = stores.open('notes', 'fuguemax')
        expect(again.loadRecord()).toEqual(record)
        const renamed: DocRecord = { ...record, title: 'Second', updatedAt: 3000, deletedAt: 4000 }
        again.saveRecord(renamed)
        again.close()
        const third = stores.open('notes', 'fuguemax')
        expect(third.loadRecord()).toEqual(renamed)
        third.close()
      })
    })

    it('keeps the record of a document with no ops, without pinning its ordering', () => {
      withStores((stores) => {
        const first = stores.open('notes', 'rga')
        first.saveRecord({ ...record, title: null })
        first.close()
        const second = stores.open('notes', 'fuguemax')
        expect(second.algorithm).toBe('fuguemax')
        expect(second.size).toBe(0)
        expect(second.loadRecord()).toEqual({ ...record, title: null })
        second.close()
      })
    })

    it('keeps the records of two documents apart, and gives each caller its own copy', () => {
      withStores((stores) => {
        const a = stores.open('a', 'fuguemax')
        const b = stores.open('b', 'fuguemax')
        a.saveRecord({ ...record, id: 'a' })
        expect(b.loadRecord()).toBeNull()
        expect(a.loadRecord()).not.toBe(a.loadRecord())
        a.close()
        b.close()
      })
    })

    it('refuses a record of another document, a record that is not well formed, and any use after close', () => {
      withStores((stores) => {
        const log = stores.open('notes', 'fuguemax')
        const bad: unknown[] = [
          { ...record, id: 'other' },
          { ...record, title: '' },
          { ...record, title: ' padded ' },
          { ...record, title: 'two\nlines' },
          { ...record, title: 7 },
          { ...record, createdAt: -1 },
          { ...record, createdAt: 1.5 },
          { ...record, updatedAt: '2026' },
          { ...record, deletedAt: undefined },
          { ...record, deletedAt: 'never' },
        ]
        for (const b of bad) expect(() => log.saveRecord(b as DocRecord), JSON.stringify(b)).toThrow()
        expect(log.loadRecord()).toBeNull()
        log.close()
        expect(() => log.saveRecord(record)).toThrow(/closed/)
        expect(() => log.loadRecord()).toThrow(/closed/)
      })
    })
  })
}
