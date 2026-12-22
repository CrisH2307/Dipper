import { PRESENCE_HEARTBEAT_MS, PROTOCOL_VERSION, cleanTitle, decode, encode, idEquals, nextSeq } from '@dipper/core'
import type { ClientMessage, Doc, Id, Op, PresenceState, ServerMessage, Version } from '@dipper/core'

/**
 * Where the connection stands.
 *   idle        not started, or stopped
 *   connecting  socket opening, or waiting to retry
 *   syncing     hello sent, waiting for the relay's welcome
 *   live        handshake done, edits flow both ways
 *   offline     switched off with `setOnline(false)`
 *   refused     the relay rejected this replica: retrying cannot help
 *   gone        the relay says the document was deleted: retrying cannot help
 */
export type SyncStatus = 'idle' | 'connecting' | 'syncing' | 'live' | 'offline' | 'refused' | 'gone'

export interface SocketHandlers {
  open(): void
  message(data: string): void
  close(): void
}

export interface SocketLike {
  send(data: string): void
  close(): void
}

/** Opens a socket and wires the handlers. Injected so tests need no network. */
export type SocketFactory = (url: string, handlers: SocketHandlers) => SocketLike

export interface SyncOptions {
  /** Relay address, for example `ws://localhost:8787`. */
  readonly url: string
  /** Document name on the relay. */
  readonly docName: string
  readonly doc: Doc
  /** Default: the platform `WebSocket` (browsers and Node 22). */
  readonly createSocket?: SocketFactory
  readonly onStatus?: (status: SyncStatus, detail?: string) => void
  /** Called when the number of ops here that the relay is not known to hold changes. */
  readonly onPending?: (count: number) => void
  /** Called with what the relay says it holds: its whole version on a welcome, the agents of a batch on an ack. */
  readonly onAcked?: (version: Version) => void
  /** Called when another client says where its caret is, or with null when it is gone. */
  readonly onPresence?: (agent: string, state: PresenceState | null) => void
  /**
   * Called with the document's title as the relay holds it, or null when it
   * has none: after every handshake, and after every rename by anyone, this
   * client included.
   */
  readonly onTitle?: (title: string | null) => void
  /** How often this client repeats its presence while live, in milliseconds. Default `PRESENCE_HEARTBEAT_MS`. */
  readonly heartbeatMs?: number
  /** First retry delay and its cap, in milliseconds. Default 250 and 5000. */
  readonly retry?: { readonly baseMs: number; readonly maxMs: number }
  /** Timer functions, injected so tests control time. Default `setTimeout` and `clearTimeout`. */
  readonly setTimer?: (fn: () => void, ms: number) => unknown
  readonly clearTimer?: (handle: unknown) => void
}

/**
 * Most ops in one message. The relay refuses frames above 1 MiB, and an op is
 * 170 to 270 bytes of JSON (measured, agent names of 3 to 36 characters), so
 * a full batch is about an eighth of the limit. Without a cap, the backlog
 * of a long offline session would be one frame that the relay refuses on
 * every reconnect.
 */
const MAX_BATCH = 500

/** The default socket: the platform `WebSocket` of a browser or of Node 22. */
export const platformSocket: SocketFactory = (url, handlers) => {
  const ws = new WebSocket(url)
  let closed = false
  const onClose = (): void => {
    if (closed) return
    closed = true
    handlers.close()
  }
  ws.onopen = () => handlers.open()
  ws.onmessage = (event) => handlers.message(String(event.data))
  ws.onclose = onClose
  // A browser follows every error with a close event. Node 22 sends only the
  // error when the connection never opened, and the client would then wait
  // forever instead of retrying.
  ws.onerror = onClose
  return { send: (data) => ws.send(data), close: () => ws.close() }
}

/**
 * Keeps one `Doc` in step with the relay.
 *
 * The client never tracks which ops it has sent. Every connection starts with
 * the same handshake: both sides exchange version vectors and send what the
 * other lacks. So first load, reconnect after a drop and reconnect after
 * offline edits are one code path, and an op sent twice is harmless because
 * the relay and every `Doc` ignore duplicates.
 *
 * A document that holds nothing may be answered with a snapshot and the ops
 * after it, in place of every op from the start.
 */
export class SyncClient {
  private readonly options: SyncOptions
  private readonly doc: Doc
  private socket: SocketLike | null = null
  private state: SyncStatus = 'idle'
  private online = true
  private retryHandle: unknown = null
  private retryMs: number
  private stopListening: (() => void) | null = null
  /** Local ops made in the current tick, sent as one message. */
  private outbox: Op[] = []
  private flushQueued = false
  /** What the relay is known to hold: from its welcome, its acks, and the ops it sent. */
  private acked: Version = {}
  private lastPending = 0
  /** Where this replica's caret is, as last set. Null: not shown to others. */
  private presence: PresenceState | null = null
  private presenceQueued = false
  private heartbeatHandle: unknown = null

  constructor(options: SyncOptions) {
    this.options = options
    this.doc = options.doc
    this.retryMs = options.retry?.baseMs ?? 250
  }

  get status(): SyncStatus {
    return this.state
  }

  /**
   * Ops in this document that the relay is not known to hold. These are the
   * edits made here and not acknowledged yet, and edits of an earlier page
   * load that were restored from the offline queue under their old replica ID.
   */
  get pending(): number {
    let count = 0
    for (const [agent, seq] of Object.entries(this.doc.version())) count += Math.max(0, seq - nextSeq(this.acked, agent))
    return count
  }

  /** Begin syncing. Safe to call once. */
  start(): void {
    if (this.stopListening !== null) return
    this.stopListening = this.doc.onChange((change) => {
      if (!change.local) return
      this.reportPending()
      if (this.state !== 'live') return
      this.outbox.push(change.op)
      if (this.flushQueued) return
      this.flushQueued = true
      queueMicrotask(() => this.flush())
    })
    // The document may already hold ops: restored from the offline queue, or typed before this call.
    this.reportPending()
    if (this.online) this.connect()
  }

  /** Stop for good: closes the socket and stops watching the document. */
  stop(): void {
    this.stopListening?.()
    this.stopListening = null
    this.drop()
    this.setStatus('idle')
  }

  /**
   * Say where this replica's caret is, or null to hide it. Sent while live,
   * once per tick, again after every handshake, and again every heartbeat so
   * the others can tell a quiet client from one that is gone.
   */
  setPresence(state: PresenceState | null): void {
    if (samePresence(this.presence, state)) return
    this.presence = state
    if (this.state !== 'live' || this.presenceQueued) return
    this.presenceQueued = true
    // After the ops of the same tick, so the others have the character a caret sits on.
    queueMicrotask(() => {
      this.presenceQueued = false
      if (this.state === 'live') this.sendPresence()
    })
  }

  /**
   * Ask the relay to rename the document. Sent only while live, and only a
   * title the relay will take. Returns whether it was sent. The new title
   * counts once the relay sends it back through `onTitle`: a rename is not
   * queued, so one made while the connection is down is not made at all.
   */
  rename(title: string): boolean {
    const clean = cleanTitle(title)
    if (clean === null || this.state !== 'live') return false
    this.send({ t: 'meta', title: clean })
    return true
  }

  /**
   * Ask the relay to delete the document, for everyone. Sent only while live.
   * Returns whether it was sent. The document counts as deleted once the
   * relay answers with the error `gone`, which sets the status `gone`. Like a
   * rename, a delete is not queued: one asked for while the connection is
   * down is not made at all.
   */
  deleteDocument(): boolean {
    if (this.state !== 'live') return false
    this.send({ t: 'delete' })
    return true
  }

  /**
   * Switch the network off or on. While offline the document still takes
   * local edits. Switching back on reruns the handshake, which merges them.
   */
  setOnline(online: boolean): void {
    if (this.online === online) return
    this.online = online
    if (this.stopListening === null) return
    if (online) {
      this.connect()
    } else {
      this.drop()
      this.setStatus('offline')
    }
  }

  private connect(): void {
    this.drop()
    this.setStatus('connecting')
    const create = this.options.createSocket ?? platformSocket
    // Handlers ignore events from a socket that has been replaced.
    const socket: SocketLike = create(this.options.url, {
      open: () => {
        if (this.socket === socket) this.onOpen()
      },
      message: (data) => {
        if (this.socket === socket) this.onMessage(data)
      },
      close: () => {
        if (this.socket === socket) this.onClose()
      },
    })
    this.socket = socket
  }

  /** Close the socket and cancel any retry, without changing the status. */
  private drop(): void {
    this.stopHeartbeat()
    if (this.retryHandle !== null) {
      ;(this.options.clearTimer ?? clearTimeout)(this.retryHandle as ReturnType<typeof setTimeout>)
      this.retryHandle = null
    }
    const socket = this.socket
    this.socket = null
    this.outbox = []
    socket?.close()
  }

  private onOpen(): void {
    this.setStatus('syncing')
    this.send({ t: 'hello', doc: this.options.docName, agent: this.doc.agent, version: this.doc.version() })
  }

  private onMessage(data: string): void {
    let message: ServerMessage
    try {
      message = decode(data) as ServerMessage
    } catch {
      // A frame this client cannot read. Start over with a fresh handshake.
      this.onClose()
      return
    }
    // An error is read whatever its tag: the relay tags one with the document's
    // algorithm, or with a placeholder when it could not read the frame at all.
    if (message.t !== 'error' && message.algorithm !== this.doc.algorithm) {
      this.refuse(`the relay orders with ${message.algorithm}, this document with ${this.doc.algorithm}`)
      return
    }
    switch (message.t) {
      case 'welcome': {
        if (message.snapshot !== undefined) {
          // The relay answers a hello that claimed nothing with a snapshot. If
          // an edit was made since that hello, the document is no longer empty
          // and cannot load it: ask again, saying what it holds now.
          if (Object.keys(this.doc.version()).length > 0) {
            this.onClose()
            return
          }
          this.doc.loadSnapshot(message.snapshot)
        }
        this.doc.applyAll(message.ops)
        let missing: Op[]
        try {
          missing = this.doc.opsSince(message.version)
        } catch {
          // This document began as a snapshot, so it cannot resend the ops
          // that came before it. A relay that asks for them has lost its log.
          // A client that holds the whole history can fill the log in again,
          // so this is a wait and not a refusal: ask again later.
          this.onClose('the relay lacks ops that this document was loaded without: waiting for another client to send them')
          return
        }
        this.acked = { ...message.version }
        this.options.onAcked?.(message.version)
        this.sendOps(missing)
        this.retryMs = this.options.retry?.baseMs ?? 250
        this.options.onTitle?.(message.meta.title)
        this.setStatus('live')
        this.reportPending()
        if (this.presence !== null) this.sendPresence()
        break
      }
      case 'ops':
        // The relay sends only what it has logged. Noted first, so these ops never count as pending.
        for (const op of message.ops) this.noteHeld(op.id.agent, op.id.seq + 1)
        this.doc.applyAll(message.ops)
        break
      case 'ack':
        for (const [agent, seq] of Object.entries(message.version)) this.noteHeld(agent, seq)
        this.options.onAcked?.(message.version)
        this.reportPending()
        break
      case 'presence':
        this.options.onPresence?.(message.agent, message.state)
        break
      case 'meta':
        this.options.onTitle?.(message.title)
        break
      case 'error':
        if (message.code === 'gap' || message.code === 'not-ready') {
          // The relay missed something. A new handshake sends it again.
          this.onClose()
        } else if (message.code === 'gone') {
          // The document was deleted. Asking again gets the same answer. The ops the relay never
          // acknowledged stay pending, so whoever keeps them (the offline queue) drops none.
          this.drop()
          this.setStatus('gone', message.message)
        } else {
          this.refuse(`${message.code}: ${message.message}`)
        }
        break
    }
  }

  private onClose(detail?: string): void {
    this.stopHeartbeat()
    const socket = this.socket
    this.socket = null
    this.outbox = []
    socket?.close()
    if (!this.online || this.stopListening === null || this.state === 'refused' || this.state === 'gone') return
    this.setStatus('connecting', detail)
    const delay = this.retryMs
    this.retryMs = Math.min(this.retryMs * 2, this.options.retry?.maxMs ?? 5000)
    this.retryHandle = (this.options.setTimer ?? setTimeout)(() => {
      this.retryHandle = null
      this.connect()
    }, delay)
  }

  private sendPresence(): void {
    this.send({ t: 'presence', agent: this.doc.agent, state: this.presence })
    this.stopHeartbeat()
    if (this.presence === null) return
    this.heartbeatHandle = (this.options.setTimer ?? setTimeout)(() => {
      this.heartbeatHandle = null
      if (this.state === 'live') this.sendPresence()
    }, this.options.heartbeatMs ?? PRESENCE_HEARTBEAT_MS)
  }

  private stopHeartbeat(): void {
    if (this.heartbeatHandle === null) return
    ;(this.options.clearTimer ?? clearTimeout)(this.heartbeatHandle as ReturnType<typeof setTimeout>)
    this.heartbeatHandle = null
  }

  /** The relay holds the ops of `agent` below `seq`. */
  private noteHeld(agent: string, seq: number): void {
    // Rebuilt by spreading, so an agent named `__proto__` stays an own key.
    if (seq > nextSeq(this.acked, agent)) this.acked = { ...this.acked, [agent]: seq }
  }

  private refuse(detail: string): void {
    this.drop()
    this.setStatus('refused', detail)
  }

  private flush(): void {
    this.flushQueued = false
    if (this.outbox.length === 0 || this.state !== 'live') return
    const ops = this.outbox
    this.outbox = []
    this.sendOps(ops)
  }

  /** Send ops in order, split into messages the relay will accept. */
  private sendOps(ops: readonly Op[]): void {
    for (let i = 0; i < ops.length; i += MAX_BATCH) this.send({ t: 'ops', ops: ops.slice(i, i + MAX_BATCH) })
  }

  private send(body: DistributiveOmit<ClientMessage, 'v' | 'algorithm'>): void {
    this.socket?.send(encode({ v: PROTOCOL_VERSION, algorithm: this.doc.algorithm, ...body } as ClientMessage))
  }

  private setStatus(status: SyncStatus, detail?: string): void {
    if (this.state === status) return
    this.state = status
    this.options.onStatus?.(status, detail)
  }

  private reportPending(): void {
    const count = this.pending
    if (count === this.lastPending) return
    this.lastPending = count
    this.options.onPending?.(count)
  }
}

const sameEnd = (a: Id | null, b: Id | null): boolean => (a === null || b === null ? a === b : idEquals(a, b))

const samePresence = (a: PresenceState | null, b: PresenceState | null): boolean =>
  a === null || b === null ? a === b : sameEnd(a.head, b.head) && sameEnd(a.anchor, b.anchor)

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never
