import { MAX_OPS_PER_FRAME, PROTOCOL_VERSION, ProtocolError, WELCOME_PART_BYTES, cleanTitle, decode, encode, mayDelete, mayEdit, nextSeq, runsNotIn, unpackRun, welcomeParts } from '@dipper/core'
import type { ErrorCode, HelloMessage, Id, Message, MetaMessage, Op, OpsMessage, PresenceMessage, PresenceState, Role, ServerMessage, SnapshotRun, Version } from '@dipper/core'
import { judge, loggedFromSnapshot, record, sameVersion, sizeOf, versionOf } from './logged.ts'
import type { Logged } from './logged.ts'
import { SNAPSHOT_EVERY, buildSnapshot, snapshotBytes, snapshotDue, snapshotDueByBytes, snapshotRetryWait } from './snapshot.ts'
import type { DocRecord, OpLogStore, OpLogStores, SavedSnapshot } from './store/types.ts'

/** One client as the relay sees it. The socket code implements this, tests fake it. */
export interface Connection {
  send(data: string): void
  /** Start closing. The relay sends nothing afterwards. */
  close(): void
  /** False as soon as the peer has started to close, even while the socket still exists. */
  isOpen(): boolean
}

/**
 * What the check of a hello says: the role its token gives, or why it is
 * refused. `missing`: no token. `expired`: a good token that ran out.
 * `invalid`: anything else, with no word on what exactly.
 */
export type AccessVerdict = { readonly role: Role } | { readonly refused: 'missing' | 'invalid' | 'expired' }

/**
 * Judges a hello: may this token open this document, and as what. The relay
 * holds no key and no clock for it. `auth.ts` makes one from a key
 * (`accessWith`), and tests hand in their own.
 */
export type Access = (doc: string, token: string | undefined) => AccessVerdict

/**
 * What the relay tells whoever keeps its log (`onEvent`). An event holds
 * the name of a document, a count, a role or an error code. It never holds
 * anything a client wrote: no text, no op, no title, no token.
 */
export type RelayEvent =
  /** A client opened `doc`, which now has `room` connections. `role`: what its link gave, or null on a relay with no key. */
  | { readonly kind: 'join'; readonly doc: string; readonly room: number; readonly role: Role | null }
  /** A client left `doc`, which has `room` connections left. */
  | { readonly kind: 'leave'; readonly doc: string; readonly room: number }
  /** A client was told `code` and closed. `doc`: the document it had open or asked for, or null when it named none. */
  | { readonly kind: 'refused'; readonly code: ErrorCode; readonly doc: string | null }
  /** `doc` was deleted, which closed `room` connections. No `leave` follows for those. */
  | { readonly kind: 'delete'; readonly doc: string; readonly room: number }

/** Tag on an error for a frame that could not be read, before any document is known. */
export const NO_ALGORITHM = 'unknown'

interface Session {
  readonly conn: Connection
  /** Set once the handshake is done. */
  room: Room | null
  /** The document its hello named, also when the hello was refused or the document went away since. Null before the hello. */
  doc: string | null
  agent: string
  /** The relay or the peer closed it. Frames that still arrive are dropped. */
  ended: boolean
  /** Where this client last said its caret is. Kept only to tell clients that join later. */
  presence: PresenceState | null
  /** What the token of its hello allows. Undefined on a relay that checks no links: everything. */
  role: Role | undefined
  /**
   * Set while the parts of a large snapshot are on their way to this client:
   * the parts still to send, and every other frame for it, held back in order
   * until the last part is out. Null at any other time.
   */
  joining: { readonly parts: SnapshotRun[][]; next: number; readonly held: string[] } | null
}

export interface RelayOptions {
  /** Take a snapshot once this many ops were logged after the last one. */
  readonly snapshotEvery?: number
  /**
   * Decide by bytes: take the next snapshot once the log after the last one
   * takes this many times its bytes, and at least `snapshotEvery` ops. Not
   * set by default, and the relay then decides by the number of ops.
   */
  readonly snapshotTailFactor?: number
  /** Told when a snapshot could not be built or saved. The relay carries on without it. */
  readonly onSnapshotError?: (docName: string, error: unknown) => void
  /**
   * The time, in milliseconds since 1970, for the record of a document. The
   * relay has no clock of its own: whoever starts it hands one in. Default:
   * always 0, for callers that never look at a record's times.
   */
  readonly now?: () => number
  /**
   * Open a document from its snapshot and the log after it, and not from the
   * whole log. Off by default: nothing is cut from a log yet, so the whole log
   * is there to read, and reading it checks every op of it.
   */
  readonly flagsFromSnapshot?: boolean
  /**
   * Cut the log each time a snapshot is saved: the snapshot before it becomes
   * the base, and the ops below it move from the log to the archive. On by
   * default. Off, the log keeps every op, as it did before logs were cut. A
   * log that was cut once stays cut either way. See docs/DESIGN.md, "The cut".
   */
  readonly cutLog?: boolean
  /** Told when a cut did not get all the way. Nothing is lost by it, and the next snapshot tries again. */
  readonly onCutError?: (docName: string, error: unknown) => void
  /**
   * A snapshot whose runs take more than about this many bytes goes to a
   * joining client in parts of about this size. Default `WELCOME_PART_BYTES`.
   * `Infinity` sends every snapshot whole. See docs/DESIGN.md, "A snapshot in parts".
   */
  readonly welcomePartBytes?: number
  /**
   * Check the token of every hello. Not set by default: the relay then
   * opens every document for everyone, which is right on one machine and
   * nowhere else. See docs/DESIGN.md, "Links that carry a key".
   */
  readonly access?: Access
  /**
   * Run `step` soon, after other work that is waiting. The relay sends the
   * parts of a large snapshot one per step, so that frames from other
   * clients are handled in between. Default `setImmediate`. Tests hand in
   * their own to take the steps one by one.
   */
  readonly defer?: (step: () => void) => void
  /** Told of joins, leaves, refusals and deletes, for a log. What it throws is dropped: a log must not stop the relay. */
  readonly onEvent?: (event: RelayEvent) => void
}

/** What the relay holds for one open document. All of it can be rebuilt from the log. */
interface Room {
  readonly name: string
  readonly log: OpLogStore
  /**
   * Per agent, one flag per logged op: true for an insert. The length is the
   * agent's next seq, so this is the version vector plus one bit per op.
   */
  readonly logged: Logged
  /** Live connections by agent. At most one per agent. */
  readonly sessions: Map<string, Session>
  /**
   * Newest saved snapshot that fits the log, sent to clients that join with
   * nothing. Never null for a log that was cut: without a newer one it is
   * the base itself.
   */
  snapshot: SavedSnapshot | null
  /**
   * Where the log begins: the version of its base. The ops below it are no
   * longer in the log one by one, so a client that is behind it for any
   * agent is told to start over. Null for a log that was never cut.
   */
  base: Version | null
  /** The size of `snapshot`, or null when there is none. Kept only when the relay decides by bytes. */
  snapshotBytes: number | null
  /** The record as the store holds it, or null for a document that has none yet. */
  record: DocRecord | null
  /** Snapshots that failed since the last one that worked. */
  snapshotFailures: number
  /**
   * After a failure: the log size from which a snapshot may be tried again.
   * 0 when nothing is being waited for. Kept in memory only, so a document
   * that is unloaded, or a relay that restarts, forgets the wait and tries at
   * once. That costs one more try, which is fine.
   */
  snapshotRetryAt: number
}

/**
 * The relay: checks messages, appends ops to the log, fans them out.
 *
 * For ops it never decides an order. The log stays in a causal order because an op is
 * appended only after everything it refers to, so any replica can apply the
 * log front to back. Between snapshots it holds no document: a snapshot is
 * built from the log with the code every client runs, saved, and the document
 * is dropped again (see `buildSnapshot`). A document's title is the one thing
 * the relay does decide: it keeps one record per document, and the last
 * rename to reach it wins. A delete marks that record and turns everyone
 * away from then on. No socket code lives here:
 * the caller hands in frames with `receive` and reports closed sockets with
 * `disconnect`.
 */
export class Relay {
  private readonly stores: OpLogStores
  private readonly sessions = new Map<Connection, Session>()
  private readonly rooms = new Map<string, Room>()
  private readonly snapshotEvery: number
  private readonly snapshotTailFactor: number | null
  private readonly onSnapshotError: (docName: string, error: unknown) => void
  private readonly now: () => number
  private readonly flagsFromSnapshot: boolean
  private readonly cutLog: boolean
  private readonly onCutError: (docName: string, error: unknown) => void
  private readonly welcomePartBytes: number
  private readonly defer: (step: () => void) => void
  private readonly access: Access | null
  private readonly onEvent: ((event: RelayEvent) => void) | null

  constructor(stores: OpLogStores, options: RelayOptions = {}) {
    this.stores = stores
    this.snapshotEvery = options.snapshotEvery ?? SNAPSHOT_EVERY
    if (!Number.isInteger(this.snapshotEvery) || this.snapshotEvery < 1) throw new RangeError(`snapshotEvery must be a whole number above 0, got ${this.snapshotEvery}`)
    this.snapshotTailFactor = options.snapshotTailFactor ?? null
    if (this.snapshotTailFactor !== null && !(this.snapshotTailFactor >= 0)) throw new RangeError(`snapshotTailFactor must be 0 or more, got ${this.snapshotTailFactor}`)
    this.onSnapshotError = options.onSnapshotError ?? (() => {})
    this.now = options.now ?? (() => 0)
    this.flagsFromSnapshot = options.flagsFromSnapshot ?? false
    this.cutLog = options.cutLog ?? true
    this.onCutError = options.onCutError ?? (() => {})
    this.welcomePartBytes = options.welcomePartBytes ?? WELCOME_PART_BYTES
    if (!(this.welcomePartBytes > 0)) throw new RangeError(`welcomePartBytes must be above 0, got ${this.welcomePartBytes}`)
    this.defer = options.defer ?? ((step) => void setImmediate(step))
    this.access = options.access ?? null
    this.onEvent = options.onEvent ?? null
  }

  /** The document `conn` opened or asked for, or null when it named none. For the log line of a failure. */
  docOf(conn: Connection): string | null {
    return this.sessions.get(conn)?.doc ?? null
  }

  private tell(event: RelayEvent): void {
    if (this.onEvent === null) return
    try {
      this.onEvent(event)
    } catch {
      // A log that fails must not end a session or lose an edit.
    }
  }

  /** Handle one frame. Throws only when the store fails: the caller should then drop the connection. */
  receive(conn: Connection, raw: string): void {
    let session = this.sessions.get(conn)
    if (session === undefined) {
      session = { conn, room: null, doc: null, agent: '', ended: false, presence: null, role: undefined, joining: null }
      this.sessions.set(conn, session)
    }
    if (session.ended) return

    let message: Message
    try {
      message = decode(raw, MAX_OPS_PER_FRAME)
    } catch (e) {
      if (!(e instanceof ProtocolError)) throw e
      this.fail(session, e.code, e.message, session.room?.log.algorithm ?? NO_ALGORITHM)
      return
    }
    const room = session.room
    if (message.t === 'ping') {
      // Answered at any time, also before the handshake, and to the sender alone. The relay only answers:
      // it keeps no time and decides nothing about the link. A pong names no algorithm, only the handshake does.
      // Not held back during a join in parts either: a pong carries nothing that has an order.
      this.sendNow(session, envelope({ t: 'pong' }, room?.log.algorithm ?? NO_ALGORITHM))
      return
    }
    if (message.t === 'hello') {
      if (room !== null) this.fail(session, 'bad-message', 'hello sent twice', room.log.algorithm)
      else this.onHello(session, message)
    } else if (message.t !== 'ops' && message.t !== 'presence' && message.t !== 'meta' && message.t !== 'delete') {
      this.fail(session, 'bad-message', `a client cannot send ${message.t}`, room?.log.algorithm ?? NO_ALGORITHM)
    } else if (room === null) {
      this.fail(session, 'not-ready', 'the first message must be hello', NO_ALGORITHM)
    } else if (message.t === 'presence') {
      // Every role may show where its caret is.
      this.onPresence(session, room, message)
    } else if (message.t === 'delete' ? !mayDelete(session.role) : !mayEdit(session.role)) {
      // Before anything is read or logged. The page of such a client never sends this, so it is no slip to forgive.
      this.fail(session, 'forbidden', forbiddenText[message.t], room.log.algorithm)
    } else if (message.t === 'ops') {
      this.onOps(session, room, message)
    } else if (message.t === 'meta') {
      this.onMeta(session, room, message)
    } else {
      this.onDelete(room)
    }
  }

  /** The socket of `conn` is gone. Safe to call more than once. */
  disconnect(conn: Connection): void {
    const session = this.sessions.get(conn)
    if (session === undefined) return
    this.sessions.delete(conn)
    if (session.ended) return
    session.ended = true
    this.leave(session)
  }

  /** Close every connection and every log. */
  close(): void {
    for (const session of this.sessions.values()) {
      if (session.ended) continue
      session.ended = true
      const room = session.room
      // Told here, because the socket's own end comes after this and then finds nothing to leave. Nobody else is
      // told and no snapshot is taken: every other session ends in this same loop. A session that has not ended
      // and has a room is the one its room holds for its agent: a session is taken out only as it ends.
      if (room !== null) {
        room.sessions.delete(session.agent)
        this.tell({ kind: 'leave', doc: room.name, room: room.sessions.size })
      }
      session.conn.close()
    }
    this.sessions.clear()
    for (const room of this.rooms.values()) room.log.close()
    this.rooms.clear()
  }

  private onHello(session: Session, hello: HelloMessage): void {
    // `decode` has checked that this is a document name, so it is safe in a log line whatever happens next.
    session.doc = hello.doc
    // First of all, before the document is looked up or read from disk: a stranger learns nothing about a
    // document, not even that it was deleted, and costs the relay no work.
    if (this.access !== null) {
      const verdict = this.access(hello.doc, hello.token)
      if ('refused' in verdict) {
        this.fail(session, 'forbidden', refusedText[verdict.refused], NO_ALGORITHM)
        return
      }
      session.role = verdict.role
    }
    const room = this.rooms.get(hello.doc) ?? this.load(hello.doc, hello.algorithm)
    const algorithm = room.log.algorithm
    // Checked first: a deleted document is gone whatever else the hello got wrong.
    if (room.record !== null && room.record.deletedAt !== null) {
      // A deleted document is never kept loaded, so this room was loaded for this hello alone.
      this.rooms.delete(room.name)
      room.log.close()
      this.fail(session, 'gone', goneText(room.name), algorithm)
      return
    }
    if (algorithm !== hello.algorithm) {
      this.unloadIfEmpty(room)
      this.fail(session, 'algorithm-mismatch', `document ${room.name} uses ${algorithm}, not ${hello.algorithm}`, algorithm)
      return
    }
    const holder = room.sessions.get(hello.agent)
    if (holder !== undefined) {
      if (holder.conn.isOpen()) {
        this.fail(session, 'agent-in-use', `agent ${hello.agent} is already connected to ${room.name}`, algorithm)
        return
      }
      // The holder is already closing, so this is its own reconnect. Do not
      // make a client wait for its old socket to finish dying.
      holder.ended = true
      room.sessions.delete(hello.agent)
      this.tell({ kind: 'leave', doc: room.name, room: room.sessions.size })
    }
    session.room = room
    session.agent = hello.agent
    room.sessions.set(hello.agent, session)
    this.tell({ kind: 'join', doc: room.name, room: room.sessions.size, role: session.role ?? null })
    // A client with nothing gets the snapshot and only the ops after it. A
    // client that holds something gets the ops it lacks, as long as the log
    // still has them all.
    const empty = Object.keys(hello.version).length === 0
    // Behind the point where the log begins: the ops this client lacks cannot all be sent, so it starts over.
    // A snapshot taken below can only move that point forward, so a client that is behind stays behind.
    const behind = !empty && room.base !== null && isBehind(hello.version, room.base)
    // During a long run the snapshot may be far behind. Catch it up first, so a
    // welcome never carries `snapshotEvery` loose ops or more.
    if ((empty || behind) && room.log.size - (room.snapshot?.seq ?? 0) >= this.snapshotEvery) this.takeSnapshot(room)
    // The snapshot of a log that was cut holds every op below the base, so it serves a client that is behind too.
    const saved = empty || behind ? room.snapshot : null
    const after = room.log.runsFrom(saved?.seq ?? room.log.base)
    // With a snapshot the client builds on it, so it needs every op after it, also those it already holds.
    // Without one it gets what it lacks, picked run by run: a client that holds nearly all costs nearly nothing.
    const ops: Op[] = []
    for (const run of saved !== null ? after : runsNotIn(after, hello.version)) unpackRun(run, ops)
    const meta = { title: room.record?.title ?? null }
    const welcome: Body = { t: 'welcome', doc: room.name, version: versionOf(room.logged), ops, meta, ...(session.role === undefined ? {} : { role: session.role }) }
    const parts = saved === null ? null : welcomeParts(saved.snapshot.runs, this.welcomePartBytes)
    if (saved === null) {
      this.send(session, welcome, algorithm)
    } else if (parts === null) {
      this.send(session, behind ? { ...welcome, snapshot: saved.snapshot, startOver: true } : { ...welcome, snapshot: saved.snapshot }, algorithm)
    } else {
      // The welcome says how many parts follow and carries everything but the runs. From here until the last
      // part is out, every other frame for this client waits, so the client gets: welcome, parts, then the rest.
      const head = { ...saved.snapshot, runs: [] }
      this.send(session, behind ? { ...welcome, snapshot: head, startOver: true, parts: parts.length } : { ...welcome, snapshot: head, parts: parts.length }, algorithm)
      session.joining = { parts, next: 0, held: [] }
      this.sendPart(session, algorithm)
    }
    for (const other of [...room.sessions.values()]) {
      if (other !== session && other.presence !== null) this.send(session, { t: 'presence', agent: other.agent, state: other.presence }, algorithm)
    }
  }

  private onOps(session: Session, room: Room, message: OpsMessage): void {
    const fresh: Op[] = []
    const covered = new Set<string>()
    let stopped: { code: ErrorCode; why: string } | null = null
    for (const op of message.ops) {
      const verdict = judge(room.logged, op)
      if (verdict === 'gap') {
        stopped = { code: 'gap', why: `op ${op.id.agent}:${op.id.seq} is ahead of the log` }
        break
      }
      if (verdict === 'invalid') {
        stopped = { code: 'bad-message', why: `op ${op.id.agent}:${op.id.seq} refers to an op that is not an insert` }
        break
      }
      covered.add(op.id.agent)
      if (verdict === 'duplicate') continue
      // Counted at once, so later ops in the batch may refer to this one.
      record(room.logged, op)
      fresh.push(op)
    }

    if (fresh.length > 0) {
      try {
        room.log.append(fresh)
      } catch (e) {
        // `logged` now runs ahead of the log. Drop the room: the next hello
        // rebuilds it from what the store really holds.
        this.abandon(room)
        throw e
      }
    }
    if (covered.size > 0) {
      const version: Version = Object.fromEntries([...covered].map((agent) => [agent, room.logged.get(agent)?.length ?? 0]))
      this.send(session, { t: 'ack', version }, room.log.algorithm)
    }
    if (fresh.length > 0) this.tellOthers(room, session, { t: 'ops', ops: fresh })
    if (stopped !== null) this.fail(session, stopped.code, stopped.why, room.log.algorithm)
    // Last, so nobody waits for a snapshot before seeing the ops that caused it.
    if (this.rooms.get(room.name) === room && this.snapshotIsDue(room)) this.takeSnapshot(room)
  }

  /**
   * A rename. Saved first, then sent to everyone in the document, the sender
   * included, so every tab shows what the relay holds and not what it typed.
   * Throws when the save fails: the old title is then still the one kept, here
   * and in the store, and nobody was told otherwise.
   */
  private onMeta(session: Session, room: Room, message: MetaMessage): void {
    const title = cleanTitle(message.title)
    // `decode` let the message through, so this cannot happen. Checked because a record must never hold a bad title.
    if (title === null) {
      this.fail(session, 'bad-message', 'not a title', room.log.algorithm)
      return
    }
    if (title !== room.record?.title) {
      const now = this.now()
      const record: DocRecord = { id: room.name, title, createdAt: room.record?.createdAt ?? now, updatedAt: now, deletedAt: room.record?.deletedAt ?? null }
      room.log.saveRecord(record)
      room.record = record
    }
    const frame = envelope({ t: 'meta', title }, room.log.algorithm)
    for (const each of [...room.sessions.values()]) this.sendFrame(each, frame)
  }

  /**
   * Delete the document. The record is marked and saved first. Then everyone
   * in the document gets the error `gone`, the sender included, and is closed,
   * and the document is unloaded. Nothing is removed from the store: the log,
   * the snapshot and the record stay, so clearing `deletedAt` brings the
   * document back as it was. Throws when the save fails: the document is then
   * still open, here and in the store, and nobody was told otherwise.
   */
  private onDelete(room: Room): void {
    const now = this.now()
    const record: DocRecord = { id: room.name, title: room.record?.title ?? null, createdAt: room.record?.createdAt ?? now, updatedAt: now, deletedAt: now }
    room.log.saveRecord(record)
    room.record = record
    // Out of the map before anyone is closed, so nothing that follows can reach this room again.
    this.rooms.delete(room.name)
    this.tell({ kind: 'delete', doc: room.name, room: room.sessions.size })
    const frame = envelope({ t: 'error', code: 'gone', message: goneText(room.name) }, room.log.algorithm)
    for (const each of [...room.sessions.values()]) {
      this.sendFrame(each, frame)
      // Detached first: nobody needs to hear that the others left a document that is gone.
      each.room = null
      this.end(each)
    }
    room.sessions.clear()
    room.log.close()
  }

  /** Presence is passed on and never logged: it describes a connection, not the document. */
  private onPresence(session: Session, room: Room, message: PresenceMessage): void {
    if (message.agent !== session.agent) {
      this.fail(session, 'bad-message', `agent ${session.agent} cannot report the presence of ${message.agent}`, room.log.algorithm)
      return
    }
    session.presence = message.state
    this.tellOthers(room, session, { t: 'presence', agent: session.agent, state: message.state })
  }

  /** Send one message to every client in the room except `session`. It is encoded once, not once per client. */
  private tellOthers(room: Room, session: Session, body: Body): void {
    const frame = envelope(body, room.log.algorithm)
    // A copy, because a send that fails ends that session and takes it out of the map.
    for (const other of [...room.sessions.values()]) {
      if (other !== session) this.sendFrame(other, frame)
    }
  }

  /**
   * Build and save a snapshot of the whole log. A failure costs a longer
   * join, nothing else.
   *
   * After a failure (a full disk, say) nothing is tried again until the log
   * has grown by a wait that doubles with each failure in a row. Without it,
   * every batch of ops would build the whole document again only to fail the
   * same way. Every caller comes through here, so the wait holds for all of
   * them: ops arriving, a join with nothing, and the last client leaving.
   */
  private snapshotIsDue(room: Room): boolean {
    const covered = room.snapshot?.seq ?? 0
    if (this.snapshotTailFactor === null) return snapshotDue(room.log.size, covered, this.snapshotEvery)
    const tail = { ops: room.log.size - covered, bytes: room.log.bytesFrom(covered) }
    return snapshotDueByBytes(tail, room.snapshotBytes, this.snapshotEvery, this.snapshotTailFactor)
  }

  /** The size of `saved` for the rule by bytes. Not worked out when the relay decides by ops: it costs one pass over the snapshot. */
  private weigh(saved: SavedSnapshot | null): number | null {
    return saved === null || this.snapshotTailFactor === null ? null : snapshotBytes(saved)
  }

  private takeSnapshot(room: Room): void {
    if (room.log.size < room.snapshotRetryAt) return
    const older = room.snapshot
    try {
      const saved = buildSnapshot(room.log, older)
      if (saved === null || saved === older) return
      room.log.saveSnapshot(saved)
      room.snapshot = saved
      room.snapshotBytes = this.weigh(saved)
      room.snapshotFailures = 0
      room.snapshotRetryAt = 0
    } catch (e) {
      room.snapshotFailures += 1
      room.snapshotRetryAt = room.log.size + snapshotRetryWait(room.snapshotFailures, this.snapshotEvery)
      this.onSnapshotError(room.name, e)
      return
    }
    if (older !== null) this.cut(room, older)
  }

  /**
   * Cut the log below `older`, the snapshot before the newest one. Two
   * snapshots are kept on purpose: the newest is a cache that may be lost,
   * and the log from the older one on can build it again.
   *
   * `older` was checked against the log when the document was loaded, or was
   * built from the log by this relay. A failure costs disk space, nothing
   * else: the next snapshot tries again.
   */
  private cut(room: Room, older: SavedSnapshot): void {
    if (!this.cutLog || older.seq <= room.log.base) return
    try {
      room.log.cutBelow(older)
    } catch (e) {
      this.onCutError(room.name, e)
    }
    // The store says where the log begins now, also after a cut that did not get all the way.
    if (room.log.base === older.seq) room.base = older.snapshot.version
  }

  /** Open the log of a document and rebuild the room from it. */
  private load(name: string, algorithm: string): Room {
    const log = this.stores.open(name, algorithm)
    let rebuilt: Rebuilt
    try {
      rebuilt = (this.flagsFromSnapshot ? fromSnapshot(log) : null) ?? (log.base > 0 ? fromBase(log) : fromWholeLog(log))
    } catch (e) {
      log.close()
      throw e
    }
    const { logged, snapshot, base } = rebuilt
    let kept: DocRecord | null
    try {
      kept = log.loadRecord()
    } catch (e) {
      log.close()
      throw e
    }
    const room: Room = { name, log, logged, sessions: new Map(), snapshot, base, snapshotBytes: this.weigh(snapshot), record: kept, snapshotFailures: 0, snapshotRetryAt: 0 }
    this.rooms.set(name, room)
    return room
  }

  private leave(session: Session): void {
    const room = session.room
    if (room === null) return
    session.room = null
    if (room.sessions.get(session.agent) === session) {
      room.sessions.delete(session.agent)
      this.tell({ kind: 'leave', doc: room.name, room: room.sessions.size })
      if (session.presence !== null) this.tellOthers(room, session, { t: 'presence', agent: session.agent, state: null })
    }
    session.presence = null
    this.unloadIfEmpty(room)
  }

  private unloadIfEmpty(room: Room): void {
    if (room.sessions.size > 0 || this.rooms.get(room.name) !== room) return
    // The last client left: save its work as a snapshot for whoever opens the document next.
    if (room.log.size > (room.snapshot?.seq ?? 0)) this.takeSnapshot(room)
    this.rooms.delete(room.name)
    room.log.close()
  }

  private abandon(room: Room): void {
    this.rooms.delete(room.name)
    for (const session of [...room.sessions.values()]) {
      session.room = null
      this.end(session)
    }
    room.sessions.clear()
    room.log.close()
  }

  /** Report an error, then close: after any error the only way on is a new handshake. */
  private fail(session: Session, code: ErrorCode, message: string, algorithm: string): void {
    // An error ends the session, so what was held back for a join in parts is of no use any more.
    session.joining = null
    // The code and the document, never `message`: some messages name what the client sent.
    this.tell({ kind: 'refused', code, doc: session.doc })
    this.send(session, { t: 'error', code, message }, algorithm)
    this.end(session)
  }

  private end(session: Session): void {
    if (session.ended) return
    session.ended = true
    this.leave(session)
    session.conn.close()
  }

  private send(session: Session, body: Body, algorithm: string): void {
    this.sendFrame(session, envelope(body, algorithm))
  }

  /**
   * Send the next part of a large snapshot, and the one after it in a later
   * step. After the last part, everything that was held back goes out in the
   * order it came, and the client is like any other from then on.
   */
  private sendPart(session: Session, algorithm: string): void {
    const joining = session.joining
    if (session.ended || joining === null) return
    const index = joining.next++
    this.sendNow(session, envelope({ t: 'welcome-part', index, runs: joining.parts[index]! }, algorithm))
    if (session.ended || session.joining !== joining) return
    if (joining.next < joining.parts.length) {
      this.defer(() => this.sendPart(session, algorithm))
      return
    }
    session.joining = null
    for (const frame of joining.held) this.sendNow(session, frame)
  }

  private sendFrame(session: Session, frame: string): void {
    if (session.joining !== null) {
      session.joining.held.push(frame)
      return
    }
    this.sendNow(session, frame)
  }

  private sendNow(session: Session, frame: string): void {
    if (session.ended) return
    try {
      session.conn.send(frame)
    } catch {
      // One broken socket must not stop the others from getting their ops.
      this.end(session)
    }
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never
type Body = DistributiveOmit<ServerMessage, 'v' | 'algorithm'>

const envelope = (body: Body, algorithm: string): string => encode({ v: PROTOCOL_VERSION, algorithm, ...body } as ServerMessage)

const goneText = (name: string): string => `document ${name} was deleted`

/** Why a hello was refused. No text names the document: the client knows which one it asked for. */
const refusedText = {
  missing: 'this document opens only with a link that carries a key',
  invalid: 'the key in this link is not valid for this document',
  expired: 'this link ran out. Ask for a new one',
} as const

const forbiddenText = {
  ops: 'this link may read the document, not change it',
  meta: 'this link may read the document, not rename it',
  delete: 'only a link of the owner may delete the document',
} as const

/** True when `version` lacks an op that is below `base`, for any agent. */
const isBehind = (version: Version, base: Version): boolean => Object.entries(base).some(([agent, seq]) => nextSeq(version, agent) < seq)

/** What `load` rebuilds from a log: the flags, the saved snapshot if it fits the log, and the version of the base if the log was cut. */
interface Rebuilt {
  readonly logged: Logged
  readonly snapshot: SavedSnapshot | null
  readonly base: Version | null
}

/** Read every op of a log that was never cut. Throws when the log is not in causal order. */
const fromWholeLog = (log: OpLogStore): Rebuilt => ({ ...replayOnto(log, new Map(), 0), base: null })

/**
 * Read the base of a log that was cut, and every op still in the log. Throws
 * when the base is not of this log as far as can be seen without the ops it
 * covers, or when the log is not in causal order. Without a newer snapshot
 * that fits, the base is the snapshot.
 */
const fromBase = (log: OpLogStore): Rebuilt => {
  const base = log.loadBase()
  if (base === null || base.seq !== log.base) throw new Error(`the log of ${log.docName} begins at sequence number ${log.base}, but its base covers ${base?.seq ?? 'nothing'}`)
  const logged = loggedFromSnapshot(base.snapshot)
  // A log holds one op per seq of every agent, so the base must cover as many ops as it says.
  if (sizeOf(logged) !== base.seq) throw new Error(`the base of ${log.docName} covers ${sizeOf(logged)} ops, not the ${base.seq} it says`)
  const { snapshot } = replayOnto(log, logged, base.seq)
  return { logged, snapshot: snapshot ?? base, base: base.snapshot.version }
}

/**
 * Add the ops of the log from `from` on to `logged`, which holds the ops
 * below it. Returns the saved snapshot if it fits what was read.
 */
const replayOnto = (log: OpLogStore, logged: Logged, from: number): { logged: Logged; snapshot: SavedSnapshot | null } => {
  let snapshot = log.loadSnapshot()
  // A snapshot file may be left over from another log of the same name. It
  // is used only if it covers exactly the ops the log starts with.
  const check = (seq: number): void => {
    if (snapshot !== null && snapshot.seq === seq && !sameVersion(snapshot.snapshot.version, versionOf(logged))) snapshot = null
  }
  let seq = from
  // One run at a time, so that the ops of a long log are never all in memory at once.
  for (const run of log.runsFrom(from)) {
    for (const op of unpackRun(run)) {
      check(seq)
      if (judge(logged, op) !== 'new') throw new Error(`log of ${log.docName} is not in causal order at sequence number ${seq}`)
      record(logged, op)
      seq++
    }
  }
  check(log.size)
  return { logged, snapshot }
}

/**
 * Read the snapshot and only the ops logged after it. Null when there is no
 * snapshot, or when it does not fit the log as far as can be seen without the
 * ops it covers: the caller then reads the whole log. See docs/DESIGN.md,
 * "The relay's flags from a snapshot".
 */
const fromSnapshot = (log: OpLogStore): Rebuilt | null => {
  const snapshot = log.loadSnapshot()
  if (snapshot === null || snapshot.seq > log.size) return null
  let logged: Logged
  try {
    logged = loggedFromSnapshot(snapshot.snapshot)
  } catch {
    return null
  }
  // A log holds one op per seq of every agent, so the snapshot must cover as many ops as it says.
  if (sizeOf(logged) !== snapshot.seq) return null
  for (const run of log.runsFrom(snapshot.seq)) {
    for (const op of unpackRun(run)) {
      if (judge(logged, op) !== 'new') return null
      record(logged, op)
    }
  }
  // Only the version of the base is needed here: the snapshot holds every op below it.
  return { logged, snapshot, base: log.base > 0 ? (log.loadBase()?.snapshot.version ?? null) : null }
}
