import { describe, expect, it } from 'vitest'
import { Doc, RunList, packOps } from '@dipper/core'
import type { Op, OpRun } from '@dipper/core'
import { LineIndex, bytesFrom, bytesOf, linesOf, opsOfLine, packedLines } from '../src/store/lines.ts'

describe('lines of a log', () => {
  const typist = new Doc('ann')
  // A word, two deletes, a letter with an accent and an emoji: three runs, seven ops.
  const ops: Op[] = [...typist.insert(0, 'hey'), ...typist.delete(0, 2), ...typist.insert(0, '\u00e9\u{1F600}')]

  it('writes one line per run, each with the sequence number of its first op', () => {
    const lines = linesOf(40, ops)
    expect(lines.map((line) => [line.seq, line.ops])).toEqual([
      [40, 3],
      [43, 2],
      [45, 2],
    ])
    const runs = packOps(ops)
    expect(lines.map((line) => line.text)).toEqual(runs.map((run, i) => `${JSON.stringify({ seq: [40, 43, 45][i], run })}\n`))
    expect(linesOf(0, [])).toEqual([])
    // Bytes, not characters: the last line holds a character of 2 bytes and one of 4.
    expect(bytesOf(lines)).toBe(lines.reduce((sum, line) => sum + line.text.length, 0) + 1 + 2)
  })

  it('reads back what it wrote, op for op', () => {
    const read = linesOf(0, ops).flatMap((line) => opsOfLine(JSON.parse(line.text) as Record<string, unknown>))
    expect(read).toEqual(ops)
  })

  it('reads a line from before runs as its one op, and refuses a line that is neither form or both', () => {
    expect(opsOfLine({ seq: 0, op: ops[0] })).toEqual([ops[0]])
    expect(() => opsOfLine({ seq: 0, op: { kind: 'ins' } })).toThrow(new TypeError('malformed op'))
    expect(() => opsOfLine({ seq: 0, run: { a: 'ann' } })).toThrow(new TypeError('malformed run'))
    expect(() => opsOfLine({ seq: 0 })).toThrow(/an op or a run, and not both/)
    expect(() => opsOfLine({ seq: 0, op: ops[0], run: packOps([ops[0]!])[0] })).toThrow(/an op or a run, and not both/)
  })

  it('refuses to write an op that no run can hold, before any line is made', () => {
    // A position below 0: an op of this shape passes the check for ops, and no document makes one.
    const odd = { ...ops[0]!, pos: -1 }
    expect(() => linesOf(0, [odd])).toThrow(/malformed run/)
  })

  describe('the lines a cut writes', () => {
    // Twelve key presses, then four presses of Backspace: 16 ops, pushed one at a time as a store takes them, held as two runs.
    const doc = new Doc('ann')
    const typed: Op[] = []
    for (const ch of 'hello, world') typed.push(...doc.insert(doc.length, ch))
    for (let n = 0; n < 4; n++) typed.push(...doc.delete(doc.length - 1))
    const BASE = 100
    const held = new RunList()
    for (const op of typed) held.push(op)
    /** The held ops from the sequence number `seq` on, as the runs they are held in. */
    const runsFrom = (seq: number): Iterable<OpRun> => held.from(seq - BASE)
    const text = (lines: readonly { text: string }[]): string => lines.map((line) => line.text).join('')
    const opsIn = (lines: readonly { text: string }[]): Op[] => lines.flatMap((line) => opsOfLine(JSON.parse(line.text) as Record<string, unknown>))

    it('writes one line for each run that is held, whatever batches the ops came in', () => {
      expect(held.runCount).toBe(2)
      const lines = packedLines(runsFrom, BASE, BASE + 16, null)
      expect(lines).toEqual(linesOf(BASE, typed))
      expect(lines.map((line) => [line.seq, line.ops])).toEqual([
        [BASE, 12],
        [BASE + 12, 4],
      ])
      expect(opsIn(lines)).toEqual(typed)
    })

    it('writes the runs as they are held, and joins none of them', () => {
      // Held in runs of at most three ops, the 16 ops are six runs, and six lines.
      const short = new RunList(3)
      for (const op of typed) short.push(op)
      const lines = packedLines((seq) => short.from(seq - BASE), BASE + 1, BASE + 14, null)
      expect(lines.map((line) => [line.seq, line.ops])).toEqual([
        [BASE + 1, 2],
        [BASE + 3, 3],
        [BASE + 6, 3],
        [BASE + 9, 3],
        [BASE + 12, 2],
      ])
      expect(opsIn(lines)).toEqual(typed.slice(1, 14))
    })

    it('packs any part of what is held, from inside a run to inside a run', () => {
      for (let from = 0; from <= 16; from++) {
        for (let to = from; to <= 16; to++) {
          expect(text(packedLines(runsFrom, BASE + from, BASE + to, null)), `${from} to ${to}`).toBe(text(linesOf(BASE + from, typed.slice(from, to))))
        }
      }
    })

    it('lets no line cross the mark, and takes no notice of a mark outside the range', () => {
      for (let mark = 0; mark <= 16; mark++) {
        const lines = packedLines(runsFrom, BASE + 2, BASE + 15, BASE + mark)
        const want = mark > 2 && mark < 15 ? [...linesOf(BASE + 2, typed.slice(2, mark)), ...linesOf(BASE + mark, typed.slice(mark, 15))] : linesOf(BASE + 2, typed.slice(2, 15))
        expect(lines, `mark ${mark}`).toEqual(want)
        // Every line ends at or before the mark, or begins at or after it.
        for (const line of lines) expect(line.seq + line.ops <= BASE + mark || line.seq >= BASE + mark).toBe(true)
      }
      // A mark in the middle of the typed word makes two lines of it.
      expect(packedLines(runsFrom, BASE, BASE + 12, BASE + 5).map((line) => (JSON.parse(line.text) as { run: { t: string } }).run.t)).toEqual(['hello', ', world'])
    })

    it('refuses to write fewer ops than it was asked for', () => {
      expect(() => packedLines(runsFrom, BASE, BASE + 17, null)).toThrow(/not all held/)
      expect(() => packedLines(() => [], BASE, BASE + 1, null)).toThrow(/not all held/)
      expect(packedLines(() => [], BASE, BASE, null)).toEqual([])
    })
  })

  describe('the index of lines', () => {
    /** Lines that begin at 10, 13 and 15, of 30, 20 and 50 bytes, in a log of 17 ops. */
    const index = (): LineIndex => {
      const lines = new LineIndex()
      lines.push(10, 30)
      lines.push(13, 20)
      lines.push(15, 50)
      return lines
    }
    const SIZE = 17

    it('finds the line that holds an op, where it begins and where the next begins', () => {
      const lines = index()
      expect([lines.count, lines.bytes]).toEqual([3, 100])
      expect([10, 11, 12, 13, 14, 15, 16].map((seq) => lines.at(seq))).toEqual([0, 0, 0, 1, 1, 2, 2])
      expect([0, 1, 2, 3].map((i) => lines.startOf(i))).toEqual([0, 30, 50, 100])
      expect([0, 1, 2].map((i) => [lines.seqOf(i), lines.nextOf(i, SIZE)])).toEqual([
        [10, 13],
        [13, 15],
        [15, 17],
      ])
      expect(new LineIndex().bytes).toBe(0)
    })

    it('forgets the lines that end at or below a sequence number, and keeps a line that reaches above it', () => {
      const cases: Array<[seq: number, gone: number, left: number[], bytes: number]> = [
        [10, 0, [10, 13, 15], 100],
        [12, 0, [10, 13, 15], 100],
        [13, 30, [13, 15], 70],
        [14, 30, [13, 15], 70],
        [15, 50, [15], 50],
        [16, 50, [15], 50],
        [17, 100, [], 0],
      ]
      for (const [seq, gone, left, bytes] of cases) {
        const lines = index()
        expect(lines.dropBelow(seq, SIZE), `below ${seq}`).toBe(gone)
        expect(Array.from({ length: lines.count }, (_, i) => lines.seqOf(i)), `below ${seq}`).toEqual(left)
        expect(lines.bytes, `below ${seq}`).toBe(bytes)
        // What is left counts from 0 again.
        if (lines.count > 0) expect(lines.startOf(0)).toBe(0)
      }
    })

    it('counts the bytes from an op on: whole lines from where a line begins, and the rest of a line as its own line from inside it', () => {
      const lines = new LineIndex()
      const written = linesOf(0, ops)
      for (const line of written) lines.push(line.seq, Buffer.byteLength(line.text))
      const opsIn = (from: number, to: number): Op[] => ops.slice(from, to)
      const sizes = written.map((line) => Buffer.byteLength(line.text))
      expect(bytesFrom(lines, 0, 7, opsIn)).toBe(sizes[0]! + sizes[1]! + sizes[2]!)
      expect(bytesFrom(lines, 3, 7, opsIn)).toBe(sizes[1]! + sizes[2]!)
      expect(bytesFrom(lines, 5, 7, opsIn)).toBe(sizes[2]!)
      expect(bytesFrom(lines, 7, 7, opsIn)).toBe(0)
      // Inside the word, inside the deletes, inside the two letters.
      expect(bytesFrom(lines, 1, 7, opsIn)).toBe(bytesOf(linesOf(1, ops.slice(1, 3))) + sizes[1]! + sizes[2]!)
      expect(bytesFrom(lines, 4, 7, opsIn)).toBe(bytesOf(linesOf(4, ops.slice(4, 5))) + sizes[2]!)
      expect(bytesFrom(lines, 6, 7, opsIn)).toBe(bytesOf(linesOf(6, ops.slice(6))))
      // It never grows as the op moves on.
      const all = [0, 1, 2, 3, 4, 5, 6, 7].map((seq) => bytesFrom(lines, seq, 7, opsIn))
      expect([...all].sort((a, b) => b - a)).toEqual(all)
    })
  })
})
