import { isValidAgent } from './id.ts'
import type { Id } from './types.ts'

/** How often a client repeats its presence, in milliseconds. */
export const PRESENCE_HEARTBEAT_MS = 15_000
/** How long an entry lives without being repeated. Two heartbeats, so one lost message does not drop a cursor. */
export const PRESENCE_TIMEOUT_MS = 30_000

/**
 * Where someone's selection is. Each end is stored as the ID of the character
 * to its left (null at the start of the document), not as an index: an index
 * goes stale with the next remote edit, an ID does not. See `Doc.anchorAt`.
 */
export interface PresenceState {
  /** The end that moves when the selection is extended: the caret. */
  readonly head: Id | null
  /** The other end. Equal to `head` when nothing is selected. */
  readonly anchor: Id | null
}

const isAnchor = (v: unknown): v is Id | null =>
  v === null || (typeof v === 'object' && isValidAgent((v as Id).agent) && Number.isInteger((v as Id).seq) && (v as Id).seq >= 0)

export const isPresenceState = (v: unknown): v is PresenceState =>
  typeof v === 'object' && v !== null && isAnchor((v as PresenceState).head) && isAnchor((v as PresenceState).anchor)

/**
 * Who is here, as one replica sees it. Presence is not part of the document:
 * it is never logged and never merged, the last message from an agent simply
 * wins, and an agent that stops sending disappears after the timeout. Time is
 * passed in, so tests need no clock.
 */
export class PresenceTable {
  private readonly entries = new Map<string, { state: PresenceState; seenAt: number }>()
  private readonly timeoutMs: number

  constructor(timeoutMs: number = PRESENCE_TIMEOUT_MS) {
    this.timeoutMs = timeoutMs
  }

  /** Record what `agent` announced at time `now`. A null state means it left. */
  set(agent: string, state: PresenceState | null, now: number): void {
    if (state === null) this.entries.delete(agent)
    else this.entries.set(agent, { state, seenAt: now })
  }

  /** Remove every agent not heard from for the timeout or longer. Returns the agents removed. */
  expire(now: number): string[] {
    const gone: string[] = []
    for (const [agent, entry] of this.entries) {
      if (now - entry.seenAt >= this.timeoutMs) gone.push(agent)
    }
    for (const agent of gone) this.entries.delete(agent)
    return gone
  }

  get(agent: string): PresenceState | undefined {
    return this.entries.get(agent)?.state
  }

  /** Everyone present, in the order they first appeared. */
  all(): [agent: string, state: PresenceState][] {
    return Array.from(this.entries, ([agent, entry]) => [agent, entry.state])
  }

  get size(): number {
    return this.entries.size
  }
}
