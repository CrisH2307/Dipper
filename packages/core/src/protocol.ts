import { assertOpShape } from './doc.ts'
import { isValidAgent } from './id.ts'
import { isPresenceState } from './presence.ts'
import type { PresenceState } from './presence.ts'
import { assertSnapshotShape } from './snapshot.ts'
import type { Snapshot } from './snapshot.ts'
import type { Op, Version } from './types.ts'

/**
 * Wire protocol between a client and the relay. Messages are JSON text
 * frames. Every message carries the protocol version and the ordering
 * algorithm, because replicas that order differently would diverge silently.
 *
 * Handshake, the same for first load and reconnect:
 *   1. client -> hello    its version vector
 *   2. relay  -> welcome  the ops the client lacks, and the relay's vector
 *   3. client -> ops      the ops the relay lacks
 * A client that says it has nothing may get a snapshot in the welcome, with
 * only the ops after it. So does a client that holds something but lacks ops
 * the relay can no longer send one by one: its welcome says `startOver`.
 * After that both sides send `ops` as edits happen. The relay answers a
 * client's `ops` with `ack` once they are in its log.
 */
/**
 * 2 since M6: a welcome may carry a snapshot, and `presence` exists.
 * 3 since documents have titles: a welcome carries `meta`, and `meta` exists. An older peer can read neither.
 * 4 since a document can be deleted: `delete` exists, and so does the error code `gone`.
 * 5 since a client can ask for a sign of life: `ping` and `pong` exist.
 * 6 since a client that was away too long is told to start over: a welcome may carry `startOver`.
 */
export const PROTOCOL_VERSION = 6

/** Longest title, in characters (code points), counted after trimming. */
export const MAX_TITLE_LENGTH = 200

/** A line break of any kind. A title is one line. */
const LINE_BREAK = /[\n\r\u000B\u000C\u0085\u2028\u2029]/

/**
 * The title a person typed, ready to keep: trimmed, 1 to 200 characters, one
 * line, in any language. Null when it cannot be a title. Characters are
 * counted as code points, so a title of 200 emoji is as long as one of 200
 * letters.
 */
export const cleanTitle = (raw: unknown): string | null => {
  if (typeof raw !== 'string') return null
  const title = raw.trim()
  // Each character is one or two UTF-16 units. The cheap bound first, so a huge string is never spread.
  if (title.length === 0 || title.length > 2 * MAX_TITLE_LENGTH || LINE_BREAK.test(title)) return null
  return [...title].length <= MAX_TITLE_LENGTH ? title : null
}

/** What the relay keeps about a document besides its text. `title` is null until someone names it. */
export interface DocMeta {
  readonly title: string | null
}

export type ErrorCode =
  | 'bad-message' // not JSON, or the wrong shape
  | 'unsupported-version' // protocol version differs
  | 'algorithm-mismatch' // the document uses another ordering
  | 'agent-in-use' // another connection already edits as this agent
  | 'not-ready' // ops sent before the handshake finished
  | 'gap' // ops whose earlier ops or parents the relay never received
  | 'gone' // the document was deleted: nobody can open it, and asking again cannot help

interface Envelope {
  readonly v: number
  readonly algorithm: string
}

export interface HelloMessage extends Envelope {
  readonly t: 'hello'
  readonly doc: string
  readonly agent: string
  /** What the client already has. */
  readonly version: Version
}

export interface WelcomeMessage extends Envelope {
  readonly t: 'welcome'
  readonly doc: string
  /** What the relay has, so the client can send the rest. */
  readonly version: Version
  /** Everything the client lacks, in a causal order. With a snapshot: everything after the snapshot. */
  readonly ops: readonly Op[]
  /** The document's title as the relay holds it now. */
  readonly meta: DocMeta
  /**
   * Sent to a client that said it has nothing, when the relay holds a
   * snapshot: the document up to some point, in place of the ops before it.
   * Also sent with `startOver`.
   */
  readonly snapshot?: Snapshot
  /**
   * Set for a client that holds something, but is behind the point where the
   * relay's log begins. The relay cannot send it the ops it lacks, so it
   * sends the snapshot and every op after it, whatever the client said it
   * has. The client starts over from those and keeps what it holds beyond
   * them (`Doc.startOver`). Never set without a snapshot.
   */
  readonly startOver?: true
}

export interface OpsMessage extends Envelope {
  readonly t: 'ops'
  readonly ops: readonly Op[]
}

export interface AckMessage extends Envelope {
  readonly t: 'ack'
  /** For each agent in the acknowledged batch: every seq below this is in the log. */
  readonly version: Version
}

export interface ErrorMessage extends Envelope {
  readonly t: 'error'
  readonly code: ErrorCode
  readonly message: string
}

/**
 * Where an agent's caret is, or null when it left. A client sends its own,
 * the relay passes it to the others in the document. Never logged.
 */
export interface PresenceMessage extends Envelope {
  readonly t: 'presence'
  readonly agent: string
  readonly state: PresenceState | null
}

/**
 * A new title. A client sends the one a person typed. The relay trims it,
 * keeps it, and sends it to everyone in the document, the sender included.
 * The relay is the one authority: the last rename to reach it wins.
 */
export interface MetaMessage extends Envelope {
  readonly t: 'meta'
  readonly title: string
}

/**
 * Delete the document this connection has open. It carries nothing: the
 * handshake already said which document. The relay marks the document as
 * deleted, answers everyone in it with the error `gone`, the sender included,
 * and closes them. It removes nothing from disk.
 */
export interface DeleteMessage extends Envelope {
  readonly t: 'delete'
}

/**
 * "Are you there?" A client sends it while its socket is open, at any time,
 * also before `hello`. A link can go silent without closing, and a client
 * that hears nothing for too long gives it up and connects again.
 */
export interface PingMessage extends Envelope {
  readonly t: 'ping'
}

/** The relay's answer to a `ping`, sent to the client that asked and to nobody else. */
export interface PongMessage extends Envelope {
  readonly t: 'pong'
}

export type ClientMessage = HelloMessage | OpsMessage | PresenceMessage | MetaMessage | DeleteMessage | PingMessage
export type ServerMessage = WelcomeMessage | OpsMessage | AckMessage | ErrorMessage | PresenceMessage | MetaMessage | PongMessage
export type Message = ClientMessage | ServerMessage

/** Thrown by `decode`. `code` is what the relay reports back before closing. */
export class ProtocolError extends Error {
  readonly code: ErrorCode
  constructor(code: ErrorCode, message: string) {
    super(message)
    this.name = 'ProtocolError'
    this.code = code
  }
}

export const isValidDocName = (name: unknown): name is string => typeof name === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(name)

const isVersion = (v: unknown): v is Version =>
  typeof v === 'object' &&
  v !== null &&
  !Array.isArray(v) &&
  Object.entries(v).every(([agent, seq]) => isValidAgent(agent) && Number.isInteger(seq) && (seq as number) >= 0)

const isOps = (v: unknown): v is Op[] => {
  if (!Array.isArray(v)) return false
  try {
    for (const op of v) assertOpShape(op)
    return true
  } catch {
    return false
  }
}

const isSnapshot = (v: unknown): v is Snapshot => {
  try {
    assertSnapshotShape(v)
    return true
  } catch {
    return false
  }
}

/** A welcome names a title exactly as the relay keeps it, or null. */
const isMeta = (v: unknown): v is DocMeta => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false
  const title = (v as { title?: unknown }).title
  return title === null || (typeof title === 'string' && cleanTitle(title) === title)
}

export const encode = (message: Message): string => JSON.stringify(message)

/**
 * Parse and check one frame. Nothing from the network is trusted: a message
 * that passes here is safe to hand to the rest of the code.
 */
export const decode = (raw: string): Message => {
  let m: Record<string, unknown>
  try {
    m = JSON.parse(raw) as Record<string, unknown>
  } catch {
    throw new ProtocolError('bad-message', 'not JSON')
  }
  if (typeof m !== 'object' || m === null || Array.isArray(m)) throw new ProtocolError('bad-message', 'not an object')
  if (m.v !== PROTOCOL_VERSION) throw new ProtocolError('unsupported-version', `expected protocol version ${PROTOCOL_VERSION}`)
  if (typeof m.algorithm !== 'string' || m.algorithm === '') throw new ProtocolError('bad-message', 'missing algorithm')
  const ok =
    m.t === 'hello'
      ? isValidDocName(m.doc) && isValidAgent(m.agent) && isVersion(m.version)
      : m.t === 'welcome'
        ? isValidDocName(m.doc) &&
          isVersion(m.version) &&
          isOps(m.ops) &&
          isMeta(m.meta) &&
          (m.snapshot === undefined || isSnapshot(m.snapshot)) &&
          (m.startOver === undefined || (m.startOver === true && m.snapshot !== undefined))
        : m.t === 'ops'
          ? isOps(m.ops)
          : m.t === 'ack'
            ? isVersion(m.version)
            : m.t === 'error'
              ? typeof m.code === 'string' && typeof m.message === 'string'
              : m.t === 'presence'
                ? isValidAgent(m.agent) && (m.state === null || isPresenceState(m.state))
                : m.t === 'meta'
                  ? cleanTitle(m.title) !== null
                  : m.t === 'delete' || m.t === 'ping' || m.t === 'pong'
  if (!ok) throw new ProtocolError('bad-message', `malformed ${typeof m.t === 'string' ? m.t : 'message'}`)
  return m as unknown as Message
}
