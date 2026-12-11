import { PresenceTable } from '@dipper/core'
import type { Doc, PresenceState } from '@dipper/core'

/** Another client's selection, as code point positions in the document this replica holds now. */
export interface Caret {
  readonly agent: string
  readonly color: string
  /** The end that moves: where the caret is drawn. */
  readonly head: number
  /** The other end. Equal to `head` when nothing is selected. */
  readonly anchor: number
}

/**
 * A color for an agent, the same on every client because it is computed from
 * the replica ID alone. Nothing has to be agreed or sent. Two agents can get
 * close hues: the name beside each caret tells them apart.
 */
export const colorOf = (agent: string): string => {
  // FNV-1a over the UTF-16 units. Any stable hash would do.
  let hash = 0x811c9dc5
  for (let i = 0; i < agent.length; i++) hash = Math.imul(hash ^ agent.charCodeAt(i), 0x01000193)
  return `hsl(${(hash >>> 0) % 360} 70% 45%)`
}

/** The short name shown beside a caret. */
export const shortName = (agent: string): string => (agent.length <= 6 ? agent : agent.slice(0, 6))

export interface CursorsOptions {
  /** The clock, injected so tests control time. Default `Date.now`. */
  readonly now?: () => number
  /** How long a caret lives without being repeated. Default `PRESENCE_TIMEOUT_MS`. */
  readonly timeoutMs?: number
}

/**
 * The carets of the other clients, as this page sees them. It turns the
 * anchors that travel on the wire (character IDs) into positions in the local
 * document each time it is asked, so a caret stays on its character while
 * text arrives around it. It holds no positions of its own.
 */
export class Cursors {
  private readonly doc: Doc
  private readonly table: PresenceTable
  private readonly now: () => number

  constructor(doc: Doc, options: CursorsOptions = {}) {
    this.doc = doc
    this.table = new PresenceTable(options.timeoutMs)
    this.now = options.now ?? Date.now
  }

  /** What another client announced, or null when it left. This page's own echo is ignored. */
  receive(agent: string, state: PresenceState | null): void {
    if (agent !== this.doc.agent) this.table.set(agent, state, this.now())
  }

  /** Drop every client not heard from for the timeout. Returns true when someone was dropped. */
  expire(): boolean {
    return this.table.expire(this.now()).length > 0
  }

  /** Forget everyone, for when the connection is gone and nothing known about the others can be trusted. */
  clear(): void {
    for (const [agent] of this.table.all()) this.table.set(agent, null, this.now())
  }

  /** How many other clients are known, whether or not their caret can be placed yet. */
  get size(): number {
    return this.table.size
  }

  /** The other clients that are known, ordered by agent. */
  agents(): string[] {
    return this.table.all().map(([agent]) => agent).sort()
  }

  /**
   * Every caret that can be placed, ordered by agent. A caret whose character
   * has not arrived at this replica yet is left out until it does.
   */
  carets(): Caret[] {
    const carets: Caret[] = []
    for (const [agent, state] of this.table.all()) {
      const head = this.doc.posOfAnchor(state.head)
      const anchor = this.doc.posOfAnchor(state.anchor)
      if (head === undefined || anchor === undefined) continue
      carets.push({ agent, color: colorOf(agent), head, anchor })
    }
    return carets.sort((a, b) => (a.agent < b.agent ? -1 : a.agent > b.agent ? 1 : 0))
  }

  /**
   * This page's selection in the form that is sent. Positions are clamped to
   * the document: an editor may report its selection a moment before its edit
   * has reached the document.
   */
  local(head: number, anchor: number): PresenceState {
    const clamp = (pos: number): number => Math.max(0, Math.min(Math.trunc(pos) || 0, this.doc.length))
    return { head: this.doc.anchorAt(clamp(head)), anchor: this.doc.anchorAt(clamp(anchor)) }
  }
}
