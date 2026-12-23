import { RunList, unpackRun } from '@dipper/core'
import type { Op, OpRun } from '@dipper/core'
import type { LogEntry } from './types.ts'

/**
 * Most ops in one run held in memory. A read that starts inside a run, or at
 * the run still open at the end, costs time in step with that run. Without a
 * bound, a paste of 320,000 characters was one run, and every snapshot the
 * relay took read all of it again (docs/BENCHMARKS.md).
 */
export const HELD_RUN_OPS = 4096

/**
 * The ops of a log that a store holds in memory, kept as runs: a stretch one
 * person typed is one entry, however many batches it arrived in. Each op
 * still has its own sequence number, and the ops are made anew from the runs
 * each time they are read (docs/DESIGN.md, "Ops as runs").
 *
 * This is only what is in memory. How the ops lie in the file, line by line,
 * is the business of `LineIndex`.
 */
export class HeldOps {
  private list = new RunList(HELD_RUN_OPS)
  private begin: number

  /** `first` is the sequence number the first op pushed will have. */
  constructor(first = 0) {
    this.begin = first
  }

  /** The sequence number of the first op held. */
  get first(): number {
    return this.begin
  }

  /** One more than the sequence number of the last op held, which is the number the next op gets. */
  get size(): number {
    return this.begin + this.list.ops
  }

  /** How many runs the held ops are packed into. */
  get runCount(): number {
    return this.list.runCount
  }

  /** Add `op` under the next sequence number. */
  push(op: Op): void {
    this.list.push(op)
  }

  /** The ops with the sequence numbers `from` up to, not including, `to`. `from` must not be below `first`. */
  ops(from: number, to = this.size): Op[] {
    const ops: Op[] = []
    const count = Math.min(to, this.size) - from
    if (count <= 0) return ops
    for (const run of this.list.from(from - this.begin)) {
      unpackRun(run, ops, count - ops.length)
      if (ops.length === count) break
    }
    return ops
  }

  /** The ops with a sequence number of `from` or higher, as runs. `from` must not be below `first`. */
  runs(from: number): OpRun[] {
    return from >= this.size ? [] : [...this.list.from(from - this.begin)]
  }

  /** The op with the sequence number `seq`, or undefined when it is not held. */
  opAt(seq: number): Op | undefined {
    return seq < this.begin || seq >= this.size ? undefined : this.ops(seq, seq + 1)[0]
  }

  /** The entries with a sequence number of `from` or higher, in order. `from` must not be below `first`. */
  entries(from: number): LogEntry[] {
    return this.ops(from).map((op, i) => ({ seq: from + i, op }))
  }

  /** Forget the ops below `seq`, which must lie from `first` to `size`. The rest keep their sequence numbers. */
  beginAt(seq: number): void {
    const rest = new RunList(HELD_RUN_OPS)
    for (const op of this.ops(seq)) rest.push(op)
    this.list = rest
    this.begin = seq
  }
}
