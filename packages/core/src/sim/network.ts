import { Doc } from '../doc.ts'
import type { DocOptions } from '../doc.ts'
import { idKey } from '../id.ts'
import type { Op } from '../types.ts'

/**
 * One step of a simulated run. Steps name concrete things (replica numbers,
 * positions, op IDs), not random choices, so a run can be replayed exactly,
 * and a failing run can be shrunk by deleting steps: a step that no longer
 * makes sense (a message that was never sent, a position past the end) is
 * clamped or skipped instead of crashing the replay.
 */
export type SimEvent =
  | { readonly t: 'ins'; readonly r: number; readonly pos: number; readonly text: string }
  | { readonly t: 'del'; readonly r: number; readonly pos: number; readonly len: number }
  | { readonly t: 'deliver'; readonly from: number; readonly to: number; readonly op: string }
  | { readonly t: 'dup'; readonly from: number; readonly to: number; readonly op: string }
  | { readonly t: 'cut'; readonly a: number; readonly b: number }
  | { readonly t: 'heal'; readonly a: number; readonly b: number }

export interface SimOptions extends DocOptions {
  readonly replicas: number
}

const AGENTS = ['ann', 'bob', 'cat', 'dan', 'eve', 'fay', 'gus', 'hal']

/**
 * A deterministic, in-memory network of replicas. Links can be cut and
 * healed. Messages wait in per-link queues and can be delivered in any order
 * or more than once. A message sent over a cut link is lost; healing a link
 * runs the reconnect handshake (each side sends what the other lacks), which
 * is how lost messages are recovered.
 *
 * No randomness lives here: the caller picks each step. The same class drives
 * the fuzzer in Node and the fault lab in the browser.
 */
export class SimNetwork {
  readonly docs: Doc[]
  private readonly queues: Op[][][]
  private readonly up: boolean[][]
  readonly log: SimEvent[] = []

  constructor(options: SimOptions) {
    if (options.replicas < 1 || options.replicas > AGENTS.length) throw new RangeError('replicas out of range')
    this.docs = AGENTS.slice(0, options.replicas).map((a) => new Doc(a, options))
    const n = options.replicas
    this.queues = Array.from({ length: n }, () => Array.from({ length: n }, () => []))
    this.up = Array.from({ length: n }, () => Array.from({ length: n }, () => true))
  }

  get size(): number {
    return this.docs.length
  }

  /** Messages waiting from `from` to `to`. */
  queue(from: number, to: number): readonly Op[] {
    return this.queues[from]![to]!
  }

  isUp(a: number, b: number): boolean {
    return this.up[a]![b]!
  }

  /** Total number of messages waiting on all links. */
  inFlight(): number {
    let n = 0
    for (const row of this.queues) for (const q of row) n += q.length
    return n
  }

  /** Apply one step. Returns false when the step was skipped as meaningless. */
  step(e: SimEvent): boolean {
    const ok = this.run(e)
    if (ok) this.log.push(e)
    return ok
  }

  private run(e: SimEvent): boolean {
    switch (e.t) {
      case 'ins': {
        const doc = this.docs[e.r]
        if (doc === undefined || e.text.length === 0) return false
        this.send(e.r, doc.insert(Math.min(e.pos, doc.length), e.text))
        return true
      }
      case 'del': {
        const doc = this.docs[e.r]
        if (doc === undefined || doc.length === 0) return false
        const pos = Math.min(e.pos, doc.length - 1)
        this.send(e.r, doc.delete(pos, Math.max(1, Math.min(e.len, doc.length - pos))))
        return true
      }
      case 'deliver':
      case 'dup': {
        const q = this.queues[e.from]?.[e.to]
        const i = q === undefined ? -1 : q.findIndex((op) => idKey(op.id) === e.op)
        if (q === undefined || i === -1) return false
        const op = q[i]!
        if (e.t === 'deliver') q.splice(i, 1)
        this.docs[e.to]!.apply(op)
        return true
      }
      case 'cut':
      case 'heal': {
        if (!this.validPair(e.a, e.b)) return false
        const wasUp = this.up[e.a]![e.b]!
        if (e.t === 'cut' ? !wasUp : wasUp) return false
        this.up[e.a]![e.b] = this.up[e.b]![e.a] = e.t === 'heal'
        if (e.t === 'heal') this.handshake(e.a, e.b)
        return true
      }
    }
  }

  private validPair(a: number, b: number): boolean {
    return a !== b && a >= 0 && b >= 0 && a < this.size && b < this.size
  }

  /** Queue ops made on replica `from` to every replica it has a link to. `step` does this for the edits it makes. */
  send(from: number, ops: readonly Op[]): void {
    for (let to = 0; to < this.size; to++) {
      if (to === from || !this.up[from]![to]) continue
      this.queues[from]![to]!.push(...ops)
    }
  }

  /** Reconnect: each side queues the ops the other lacks, by version vector. */
  private handshake(a: number, b: number): void {
    const A = this.docs[a]!
    const B = this.docs[b]!
    this.queues[a]![b]!.push(...A.opsSince(B.version()))
    this.queues[b]![a]!.push(...B.opsSince(A.version()))
  }

  /** Heal every link and deliver everything until no message is left. Not logged. */
  settle(): void {
    for (let a = 0; a < this.size; a++) {
      for (let b = a + 1; b < this.size; b++) {
        if (!this.up[a]![b]) this.run({ t: 'heal', a, b })
      }
    }
    // Every pair runs the handshake once more, which also covers messages lost
    // before a heal. Then drain all queues in order.
    for (let a = 0; a < this.size; a++) for (let b = a + 1; b < this.size; b++) this.handshake(a, b)
    for (let from = 0; from < this.size; from++) {
      for (let to = 0; to < this.size; to++) {
        const q = this.queues[from]![to]!
        while (q.length > 0) this.docs[to]!.apply(q.shift()!)
      }
    }
  }
}
