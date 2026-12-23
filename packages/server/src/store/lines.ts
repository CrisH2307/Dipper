import { assertOpShape, assertRunShape, opsOfRun, packOps, runLength } from '@dipper/core'
import type { Op } from '@dipper/core'

/**
 * A line of a log or an archive holds one run: a stretch of ops written as
 * one object.
 *
 *   {"seq":12,"run":{"a":"ann","s":12,"l":13,"i":12,"t":"hello"}}
 *
 * `seq` is the sequence number of the run's first op, and a run of n ops
 * takes n sequence numbers. Before runs a line held one op, and such lines
 * are read for good:
 *
 *   {"seq":12,"op":{"kind":"ins",...}}
 */
export interface WrittenLine {
  /** The sequence number of the first op in the line. */
  readonly seq: number
  /** How many ops the line holds. */
  readonly ops: number
  /** The line as it goes to the file, with its newline. */
  readonly text: string
}

/** The lines that hold `ops`, one per run. The first op gets the sequence number `seq`. Throws on an op no run can hold. */
export const linesOf = (seq: number, ops: Iterable<Op>): WrittenLine[] => {
  const lines: WrittenLine[] = []
  let at = seq
  for (const run of packOps(ops)) {
    // Never write a line that could not be read back.
    assertRunShape(run)
    const count = runLength(run)
    lines.push({ seq: at, ops: count, text: `${JSON.stringify({ seq: at, run })}\n` })
    at += count
  }
  return lines
}

/** How many bytes `lines` take in a file, as UTF-8. */
export const bytesOf = (lines: readonly WrittenLine[]): number => lines.reduce((sum, line) => sum + Buffer.byteLength(line.text), 0)

/**
 * The ops of one parsed line, in either form. The caller checks `seq`. Throws
 * a `TypeError` that says which form the line was in and what is wrong.
 */
export const opsOfLine = (line: Record<string, unknown>): Op[] => {
  const hasOp = line.op !== undefined
  if (hasOp === (line.run !== undefined)) throw new TypeError('a line holds an op or a run, and not both')
  if (hasOp) {
    try {
      assertOpShape(line.op)
    } catch {
      throw new TypeError('malformed op')
    }
    return [line.op]
  }
  try {
    assertRunShape(line.run)
  } catch {
    throw new TypeError('malformed run')
  }
  return [...opsOfRun(line.run)]
}

/**
 * Where the lines of a log are in its file: for each line the sequence number
 * of its first op, and how many bytes the lines up to and including it take.
 * Two numbers per line, so a log of long runs costs little here.
 */
export class LineIndex {
  private seqs: number[] = []
  private ends: number[] = []

  /** Add a line of `bytes` bytes whose first op is `seq`, after the lines so far. */
  push(seq: number, bytes: number): void {
    this.seqs.push(seq)
    this.ends.push(this.bytes + bytes)
  }

  get count(): number {
    return this.seqs.length
  }

  /** How many bytes all the lines take. */
  get bytes(): number {
    return this.ends.at(-1) ?? 0
  }

  /** The sequence number of the first op of line `i`. */
  seqOf(i: number): number {
    return this.seqs[i]!
  }

  /** One past the last sequence number of line `i`, in a log of `size` ops. */
  nextOf(i: number, size: number): number {
    return i + 1 < this.seqs.length ? this.seqs[i + 1]! : size
  }

  /** The byte, counted from the first line, at which line `i` begins. `i` may be `count`: where the next line would go. */
  startOf(i: number): number {
    return i === 0 ? 0 : this.ends[i - 1]!
  }

  /** The index of the line that holds the op `seq`. `seq` must be at least the first line's and below the size of the log. */
  at(seq: number): number {
    let low = 0
    let high = this.seqs.length - 1
    while (low < high) {
      const mid = (low + high + 1) >> 1
      if (this.seqs[mid]! <= seq) low = mid
      else high = mid - 1
    }
    return low
  }

  /**
   * Forget the lines that end at or below `seq`, in a log of `size` ops, and
   * return how many bytes they took. A line that begins below `seq` and ends
   * above it stays.
   */
  dropBelow(seq: number, size: number): number {
    const keep = seq >= size ? this.seqs.length : this.at(seq)
    const gone = this.startOf(keep)
    this.seqs = this.seqs.slice(keep)
    this.ends = this.ends.slice(keep).map((end) => end - gone)
    return gone
  }
}

/**
 * How many bytes the ops from `seq` on take as lines. `seq` may fall inside a
 * line: the ops of that line from `seq` on then count as the line they would
 * be by themselves, which is the line a cut at `seq` writes. `opsIn(from, to)`
 * gives the ops with those sequence numbers.
 */
export const bytesFrom = (index: LineIndex, seq: number, size: number, opsIn: (from: number, to: number) => readonly Op[]): number => {
  if (seq >= size) return 0
  const i = index.at(seq)
  if (index.seqOf(i) === seq) return index.bytes - index.startOf(i)
  return index.bytes - index.startOf(i + 1) + bytesOf(linesOf(seq, opsIn(seq, index.nextOf(i, size))))
}
