import { describe, expect, it } from 'vitest'
import { Doc, packOps } from '@dipper/core'
import type { Op } from '@dipper/core'
import { LineIndex, bytesFrom, bytesOf, linesOf, opsOfLine } from '../src/store/lines.ts'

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
