import { PRESENCE_HEARTBEAT_MS, PROTOCOL_VERSION, ProtocolError, cleanTitle, decode, encode, idEquals, mayDelete, mayEdit, nextSeq } from '@dipper/core'
import type { ClientMessage, Doc, Id, Op, PresenceState, Role, ServerMessage, SnapshotLoad, Version, WelcomeMessage } from '@dipper/core'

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

/** How often a client asks the relay for a sign of life while its socket is open, in milliseconds. */
export const PING_MS = 15_000
/** How long nothing at all may arrive on an open socket before the link counts as dead, in milliseconds. */
export const SILENCE_MS = 30_000
/**
 * A timer that runs this much later than it was set for says the page was
 * not running: a laptop asleep, a tab slowed down, a main thread held by a
 * huge paste. Silence measured across such a gap says nothing about the link.
 */
const LATE_MS = 1_000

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
  /** The key of the link this page was opened from. Sent in every hello. Leave out when the link carries none. */
  readonly token?: string
  /**
   * Called after every handshake with what the relay lets this connection
   * do, or `undefined` when the relay names no role (it runs without a key).
   * Called before the status turns `live`.
   */
  readonly onRole?: (role: Role | undefined) => void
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
  /**
   * Called when the relay told this client to start over and the document
   * has done so (`Doc.startOver`), and when a document that came in parts
   * was taken over: its text may have changed all at once.
   * The document object is the same and nothing made here is lost.
   */
  readonly onStartOver?: () => void
  /**
   * Called while a large document arrives in parts: `done` of `of` parts are loaded. First with 0, last with
   * `done` equal to `of`, just before the document on screen takes the loaded one over (and `onStartOver` is
   * called, as the text changes all at once). The status stays `syncing` meanwhile.
   */
  readonly onLoading?: (done: number, of: number) => void
  /** How often this client repeats its presence while live, in milliseconds. Default `PRESENCE_HEARTBEAT_MS`. */
  readonly heartbeatMs?: number
  /**
   * Watch for a link that goes silent without closing: ping the relay every
   * `pingMs`, and give the socket up when nothing arrived for `silenceMs`.
   * Default true. False sends no ping and never gives up on a quiet link,
   * for a simulation that owns time and would never see its timers run dry.
   */
  readonly watchLink?: boolean
  /** Default `PING_MS`. */
  readonly pingMs?: number
  /** Default `SILENCE_MS`. */
  readonly silenceMs?: number
  /** The time in milliseconds, for measuring silence. Default `Date.now`. */
  readonly now?: () => number
  /**
   * Whether a person can see the page. A hidden page gets slow timers, so
   * silence is not judged there. Default: the document's visibility, and true
   * where there is no document.
   */
  readonly isVisible?: () => boolean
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

/** Shown while this client waits for a relay that lost ops which this document cannot send again. */
export const LOST_LOG = 'the relay lacks ops that this document was loaded without: waiting for another client to send them'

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
 * after it, in place of every op from the start. A document that holds
 * something, but was away so long that the relay cannot send the ops it
 * lacks, is told to start over from a snapshot. It keeps what it holds
 * beyond the snapshot, and the rest of the handshake is the same.
 */
export class SyncClient {
  private readonly options: SyncOptions
  private readonly doc: Doc
  private socket: SocketLike | null = null
  private state: SyncStatus = 'idle'
  private online = true
  private retryHandle: unknown = null
  private retryMs: number
  /** When the socket now being opened was made. Read by `resume` to tell a stale attempt from a fresh one. */
  private connectedAt = 0
  private stopListening: (() => void) | null = null
  /** Local ops made in the current tick, sent as one message. */
  private outbox: Op[] = []
  private flushQueued = false
  /** What the relay is known to hold: from its welcome, its acks, and the ops it sent. */
  private acked: Version = {}
  private lastPending = 0
  /** What the relay's last welcome said this connection may do. Kept across a drop, until the next welcome says it again. */
  private granted: Role | undefined = undefined
  /** Set while the parts of a large document are arriving: see `welcome-part` in `onMessage`. */
  private joining: { readonly welcome: WelcomeMessage; readonly fresh: Doc; readonly load: SnapshotLoad; next: number; readonly held: Op[] } | null = null
  /** Where this replica's caret is, as last set. Null: not shown to others. */
  private presence: PresenceState | null = null
  private presenceQueued = false
  private heartbeatHandle: unknown = null
  /** The next ping, and the next look at how long the link has been silent. Both null when no socket is open. */
  private pingHandle: unknown = null
  private silenceHandle: unknown = null
  /** When something last arrived on the socket, or when the watch last gave the link a fresh start. */
  private lastHeard = 0

  constructor(options: SyncOptions) {
    this.options = options
    this.doc = options.doc
    this.retryMs = options.retry?.baseMs ?? 250
  }

  get status(): SyncStatus {
    return this.state
  }

  /** What the relay lets this connection do, from its last welcome. `undefined`: the relay named no role. */
  get role(): Role | undefined {
    return this.granted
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

  /**
   * Begin syncing. Safe to call once. `held` is what the relay is known to
   * hold already: the version of a copy that an earlier visit left here.
   */
  start(held: Version = {}): void {
    if (this.stopListening !== null) return
    this.acked = { ...held }
    this.stopListening = this.doc.onChange((change) => {
      if (!change.local) return
      this.reportPending()
      // A reader sends no ops: the relay would end the connection. The op stays in the document and counts as pending.
      if (this.state !== 'live' || !mayEdit(this.granted)) return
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
    if (clean === null || this.state !== 'live' || !mayEdit(this.granted)) return false
    this.send({ t: 'meta', title: clean })
    return true
  }

  /**
   * For the moment a page is shown again, comes back from the back forward
   * cache, or the browser says it is online. Safe to call any number of times
   * in a row.
   *
   * A link that is down and waiting to retry connects now, and the retry is
   * cancelled. A link that is open gets one ping, and the full silence limit to
   * answer: its timers ran slowly while the page was away, so the next regular
   * ping may be far off. A socket that is still opening is left alone, so two
   * calls never open two sockets, unless it has been opening for a full silence
   * limit: then nothing will say whether it failed, and it gets one new attempt.
   *
   * Does nothing while offline (`setOnline(false)`), refused, gone, stopped or
   * not started: a page the person switched off stays off.
   */
  resume(): void {
    if (!this.online || this.stopListening === null || this.state === 'refused' || this.state === 'gone') return
    if (this.socket === null) {
      this.connectNow()
      return
    }
    if (this.state === 'connecting') {
      const limit = this.options.silenceMs ?? SILENCE_MS
      if (((this.options.now ?? Date.now)() - this.connectedAt) >= limit) this.connectNow()
      return
    }
    if (this.pingHandle === null) return
    this.send({ t: 'ping' })
    this.freshStart()
  }

  /**
   * Ask the relay to delete the document, for everyone. Sent only while live.
   * Returns whether it was sent. The document counts as deleted once the
   * relay answers with the error `gone`, which sets the status `gone`. Like a
   * rename, a delete is not queued: one asked for while the connection is
   * down is not made at all.
   */
  deleteDocument(): boolean {
    if (this.state !== 'live' || !mayDelete(this.granted)) return false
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

  /**
   * Connect now and start the retry delays from the first one. A page that is
   * shown again is a fresh reason to try, so a failure after it waits as it
   * would after a first failure.
   */
  private connectNow(): void {
    this.retryMs = this.options.retry?.baseMs ?? 250
    this.connect()
  }

  private connect(): void {
    this.drop()
    this.connectedAt = (this.options.now ?? Date.now)()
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
    this.stopWatch()
    if (this.retryHandle !== null) {
      ;(this.options.clearTimer ?? clearTimeout)(this.retryHandle as ReturnType<typeof setTimeout>)
      this.retryHandle = null
    }
    const socket = this.socket
    this.socket = null
    this.outbox = []
    // A load in parts that was under way is thrown away with its document. The next handshake begins it anew.
    this.joining = null
    socket?.close()
  }

  private onOpen(): void {
    // From here on the relay answers pings, also during the handshake, so a link that dies before the welcome is noticed too.
    this.startWatch()
    this.setStatus('syncing')
    const { token } = this.options
    this.send({ t: 'hello', doc: this.options.docName, agent: this.doc.agent, version: this.doc.version(), ...(token === undefined ? {} : { token }) })
  }

  private onMessage(data: string): void {
    // Anything that arrives is a sign of life, not only a pong: a long welcome or a busy relay must not look like a dead link.
    this.lastHeard = (this.options.now ?? Date.now)()
    let message: ServerMessage
    try {
      message = decode(data) as ServerMessage
    } catch (e) {
      if (e instanceof ProtocolError && e.code === 'unsupported-version') {
        // The relay speaks another protocol version, so this page cannot read even its error. A new
        // handshake would get the same answer: stop, and let the page say what to do.
        this.refuse(`unsupported-version: the relay does not speak protocol version ${PROTOCOL_VERSION}`)
        return
      }
      // Any other frame this client cannot read. Start over with a fresh handshake.
      this.onClose()
      return
    }
    // Only the handshake names the algorithm, so the welcome is where a client
    // learns that the relay orders this document by another rule.
    if (message.t === 'welcome' && message.algorithm !== this.doc.algorithm) {
      this.refuse(`the relay orders with ${message.algorithm}, this document with ${this.doc.algorithm}`)
      return
    }
    switch (message.t) {
      case 'welcome': {
        if (this.joining !== null) {
          // A second welcome before the parts of the first were all in. Start over with a fresh handshake.
          this.onClose()
          return
        }
        if (message.parts !== undefined && message.snapshot !== undefined) {
          // A large document: the snapshot's runs follow in parts. They go into a document of their own, and
          // the one on screen takes it over after the last part. Until then this client is not live.
          const fresh = this.doc.blank()
          try {
            this.joining = { welcome: message, fresh, load: fresh.beginLoad(message.snapshot), next: 0, held: [] }
          } catch {
            this.onClose()
            return
          }
          this.options.onLoading?.(0, message.parts)
          break
        }
        if (message.startOver === true && message.snapshot !== undefined) {
          if (!this.doc.startOver(message.snapshot, message.ops)) {
            // This document began as a snapshot and holds ops below it that the relay has lost. It cannot
            // carry them over, and starting over without them would lose text. Wait, as below.
            this.onClose(LOST_LOG)
            return
          }
          this.options.onStartOver?.()
        } else if (message.snapshot !== undefined) {
          // The relay answers a hello that claimed nothing with a snapshot. If
          // an edit was made since that hello, the document is no longer empty
          // and cannot load it: ask again, saying what it holds now.
          if (Object.keys(this.doc.version()).length > 0) {
            this.onClose()
            return
          }
          this.doc.loadSnapshot(message.snapshot)
          this.doc.applyAll(message.ops)
        } else {
          this.doc.applyAll(message.ops)
        }
        this.welcomed(message)
        break
      }
      case 'welcome-part': {
        const joining = this.joining
        if (joining === null || message.index !== joining.next) {
          // A part that nothing asked for, or out of order. Start over with a fresh handshake.
          this.onClose()
          return
        }
        const parts = joining.welcome.parts ?? 0
        try {
          joining.load.add(message.runs)
          joining.next++
          if (joining.next === parts) {
            joining.load.finish()
            joining.fresh.applyAll(joining.welcome.ops)
            joining.fresh.applyAll(joining.held)
          }
        } catch {
          // A part that is malformed. Nothing of it reached the document on screen.
          this.onClose()
          return
        }
        this.options.onLoading?.(joining.next, parts)
        if (joining.next < parts) break
        this.joining = null
        // The document on screen takes over what was loaded, and keeps what was typed here in the meantime.
        if (!this.doc.startOverFrom(joining.fresh)) {
          this.onClose(LOST_LOG)
          return
        }
        this.options.onStartOver?.()
        this.welcomed(joining.welcome, joining.held)
        break
      }
      case 'ops':
        // The relay sends only what it has logged. Noted first, so these ops never count as pending.
        for (const op of message.ops) this.noteHeld(op.id.agent, op.id.seq + 1)
        if (this.joining !== null) {
          // Ops that come while a large document is still loading are applied after its last part.
          for (const op of message.ops) this.joining.held.push(op)
          break
        }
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
      case 'pong':
        // Its arrival was the news, and that is already noted.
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

  /** The end of a handshake: the document holds what the welcome brought. Send what the relay lacks and go live. */
  private welcomed(message: WelcomeMessage, held: readonly Op[] = []): void {
    // The relay holds what its welcome names, and every op it sent while the parts came.
    let version = message.version
    for (const { id } of held) if (id.seq + 1 > nextSeq(version, id.agent)) version = { ...version, [id.agent]: id.seq + 1 }
    this.granted = message.role
    this.options.onRole?.(message.role)
    let missing: Op[]
    try {
      // A reader may send nothing, so what the relay lacks from here stays here. It is counted as pending. A
      // reader is asked too: text that the relay lost must not go on showing as part of a live document.
      const lacking = this.doc.opsSince(version)
      missing = mayEdit(message.role) ? lacking : []
    } catch {
      // This document began as a snapshot, so it cannot resend the ops
      // that came before it. A relay that asks for them has lost its log.
      // A client that holds the whole history can fill the log in again,
      // so this is a wait and not a refusal: ask again later.
      this.onClose(LOST_LOG)
      return
    }
    this.acked = { ...version }
    this.options.onAcked?.(version)
    this.sendOps(missing)
    this.retryMs = this.options.retry?.baseMs ?? 250
    this.options.onTitle?.(message.meta.title)
    this.setStatus('live')
    this.reportPending()
    if (this.presence !== null) this.sendPresence()
  }

  private onClose(detail?: string): void {
    this.stopHeartbeat()
    this.stopWatch()
    const socket = this.socket
    this.socket = null
    this.outbox = []
    // A load in parts that was under way is thrown away with its document. The next handshake begins it anew.
    this.joining = null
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

  /** Begin pinging and watching for silence on the socket that just opened. */
  private startWatch(): void {
    this.stopWatch()
    if (this.options.watchLink === false) return
    this.schedulePing()
    this.freshStart()
  }

  private stopWatch(): void {
    const clear = this.options.clearTimer ?? clearTimeout
    if (this.pingHandle !== null) clear(this.pingHandle as ReturnType<typeof setTimeout>)
    if (this.silenceHandle !== null) clear(this.silenceHandle as ReturnType<typeof setTimeout>)
    this.pingHandle = null
    this.silenceHandle = null
  }

  private schedulePing(): void {
    this.pingHandle = (this.options.setTimer ?? setTimeout)(() => {
      this.send({ t: 'ping' })
      this.schedulePing()
    }, this.options.pingMs ?? PING_MS)
  }

  /** Count the silence from now, and look again one full limit later. */
  private freshStart(): void {
    this.lastHeard = (this.options.now ?? Date.now)()
    this.watchSilence(this.options.silenceMs ?? SILENCE_MS)
  }

  /**
   * Look at the silence in `ms`. A message does not move this timer, it only
   * notes the time (`lastHeard`): when the timer runs and something was heard
   * in between, it sets itself for the rest of the limit. So a busy link costs
   * one clock read per message, and a dead one is still given up exactly one
   * limit after the last thing heard.
   */
  private watchSilence(ms: number): void {
    const clear = this.options.clearTimer ?? clearTimeout
    if (this.silenceHandle !== null) clear(this.silenceHandle as ReturnType<typeof setTimeout>)
    const now = this.options.now ?? Date.now
    const dueAt = now() + ms
    this.silenceHandle = (this.options.setTimer ?? setTimeout)(() => {
      this.silenceHandle = null
      const limit = this.options.silenceMs ?? SILENCE_MS
      const at = now()
      const visible = (this.options.isVisible ?? pageVisible)()
      if (!visible || at - dueAt > LATE_MS) {
        // The page was hidden or was not running, so this silence proves nothing. Ask, and judge a full limit from now.
        this.send({ t: 'ping' })
        this.freshStart()
        return
      }
      const quiet = at - this.lastHeard
      if (quiet < limit) {
        this.watchSilence(limit - quiet)
        return
      }
      // Sends were accepted and nothing came back. Close it: the usual retry connects again.
      this.onClose(`nothing arrived from the relay for ${Math.round(limit / 1000)} seconds: connecting again`)
    }, ms)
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

/** Whether the page is shown. True outside a browser, where nothing slows timers down. */
const pageVisible = (): boolean => {
  // Read through `globalThis`: this file also runs in Node, for the tests and the load test, where there is no document.
  const page = (globalThis as { document?: { visibilityState?: string } }).document
  return page === undefined || page.visibilityState !== 'hidden'
}

const sameEnd = (a: Id | null, b: Id | null): boolean => (a === null || b === null ? a === b : idEquals(a, b))

const samePresence = (a: PresenceState | null, b: PresenceState | null): boolean =>
  a === null || b === null ? a === b : sameEnd(a.head, b.head) && sameEnd(a.anchor, b.anchor)

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never
