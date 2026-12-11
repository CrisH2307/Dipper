import type { DocOptions } from '../doc.ts'
import type { Op } from '../types.ts'
import { SimNetwork } from './network.ts'
import type { SimEvent } from './network.ts'

/** The whole network at one moment of a replayed run. */
export interface ReplayFrame {
  /**
   * How the network got here: `start` before any step, `step` after one
   * event, `settle` after the closing heal and flush that `check` runs.
   */
  readonly kind: 'start' | 'step' | 'settle'
  /** The event of a `step` frame, else null. */
  readonly event: SimEvent | null
  /** True when the event no longer made sense and the network skipped it. */
  readonly skipped: boolean
  /** Text of each replica. */
  readonly texts: readonly string[]
  /** Per replica: how many ops it has applied so far, its own included. */
  readonly applied: readonly number[]
  /** Per replica: ops received but not applied yet, because earlier ops are missing. */
  readonly buffered: readonly number[]
  /** `queues[from][to]`: the messages waiting on that link, oldest first. */
  readonly queues: readonly (readonly (readonly Op[])[])[]
  /** `up[a][b]`: false while the link between a and b is cut. */
  readonly up: readonly (readonly boolean[])[]
}

export interface Replay {
  /** Replica names, by replica number. */
  readonly agents: readonly string[]
  /** One frame for the start, one per event, one for the settle. */
  readonly frames: readonly ReplayFrame[]
}

/**
 * Replay a run and keep a picture of the network after every step. It makes
 * the same calls as `check` (every event, then `settle`), so the last frame
 * holds the texts `check` reports. Stepping back and forth through a run is
 * then a walk over an array, which is what the fault lab does.
 */
export const replay = (replicas: number, events: readonly SimEvent[], options: DocOptions = {}): Replay => {
  const net = new SimNetwork({ ...options, replicas })
  const range = Array.from({ length: replicas }, (_, i) => i)
  const frame = (kind: ReplayFrame['kind'], event: SimEvent | null, skipped: boolean): ReplayFrame => ({
    kind,
    event,
    skipped,
    texts: net.docs.map((d) => d.text()),
    applied: net.docs.map((d) => d.allOps().length),
    buffered: net.docs.map((d) => d.pendingCount),
    queues: range.map((from) => range.map((to) => [...net.queue(from, to)])),
    up: range.map((a) => range.map((b) => net.isUp(a, b))),
  })
  const frames = [frame('start', null, false)]
  for (const e of events) frames.push(frame('step', e, !net.step(e)))
  net.settle()
  frames.push(frame('settle', null, false))
  return { agents: net.docs.map((d) => d.agent), frames }
}
