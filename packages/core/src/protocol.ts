import { isValidAgent } from './id.ts'
import { isPresenceState } from './presence.ts'
import type { PresenceState } from './presence.ts'
import { assertRunShape, packOps, runLength, unpackRun } from './run.ts'
import type { OpRun } from './run.ts'
import { assertSnapshotShape } from './snapshot.ts'
import type { Snapshot, SnapshotRun } from './snapshot.ts'
import type { Op, Version } from './types.ts'

/**
 * Wire protocol between a client and the relay. Messages are JSON text
 * frames. Every message carries the protocol version. `hello` and `welcome`
 * also carry the ordering algorithm, because replicas that order differently
 * would diverge silently. A connection is tied to one document and one
 * ordering by that handshake, so no later frame repeats it.
 *
 * Ops travel as runs (`run.ts`): `encode` packs the ops of a message, and
 * `decode` checks the runs and hands back the ops they stand for. The code
 * on both sides of the wire keeps working with one op per character.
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
 * 7 since ops are sent as runs, and only `hello` and `welcome` name the algorithm.
 * 8 since a large snapshot is sent in parts: a welcome may carry `parts`, and `welcome-part` exists.
 * 9 since a link can carry a key: a hello may carry `token`, a welcome may say `role`, and the error code `forbidden` exists.
 */
export const PROTOCOL_VERSION = 9

/**
 * What a client may do in a document, when the relay checks links.
 * `read`: see the text and the carets, and show its own caret.
 * `write`: also edit and rename.
 * `owner`: also delete the document.
 */
export const ROLES = ['read', 'write', 'owner'] as const
export type Role = (typeof ROLES)[number]

/** Whether `role` may send ops and rename. No role named means a relay with no check: everyone may. */
export const mayEdit = (role: Role | undefined): boolean => role !== 'read'
/** Whether `role` may delete the document. No role named means a relay with no check: everyone may. */
export const mayDelete = (role: Role | undefined): boolean => role === undefined || role === 'owner'

/**
 * Longest token a hello may carry, in characters. A real one is about 130
 * (`packages/server/src/auth.ts`). The bound only keeps a stranger from
 * making the relay hash megabytes.
 */
export const MAX_TOKEN_LENGTH = 1024

/**
 * Most ops the relay reads from one frame of a client. A run is short however
 * many ops it stands for, so a frame of a few bytes could otherwise ask for a
 * million objects. The sync client sends 500 ops per frame.
 */
export const MAX_OPS_PER_FRAME = 16_384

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
  | 'forbidden' // the relay checks links, and this client's token does not allow what it asked for

/** Every frame. `algorithm` is on the wire only in `hello` and `welcome`: `encode` leaves it out of every other frame, and `decode` never returns it there. */
interface Frame {
  readonly v: number
  readonly algorithm?: string
}

/** The two frames of the handshake name the ordering. */
interface Envelope extends Frame {
  readonly algorithm: string
}

export interface HelloMessage extends Envelope {
  readonly t: 'hello'
  readonly doc: string
  readonly agent: string
  /** What the client already has. */
  readonly version: Version
  /**
   * The key of the link this client was opened from, when it has one. Text
   * that only the relay can judge: the protocol checks its length and
   * nothing else. Sent here and not in the address of the socket, so it is
   * not written into the logs of a proxy.
   */
  readonly token?: string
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
   * What this client may do, as its token says. Only a relay that checks
   * links sends it. Without it the client may do everything, as on one
   * machine with no key. The page uses it to offer only what will be taken:
   * the relay refuses the rest whatever a page does.
   */
  readonly role?: Role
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
  /**
   * Set when the snapshot is too large for one frame. The `snapshot` of this
   * welcome then has no runs: they follow in this many `welcome-part`
   * messages, in document order. Until the last of them the relay sends this
   * client nothing else but a `pong` or an `error`, and the client is not
   * live. `ops` are, as always, the ops after the snapshot: the client applies
   * them after the last part. Never set without a snapshot.
   */
  readonly parts?: number
}

/**
 * Some runs of the snapshot of a `welcome` that named `parts`. `index` counts
 * from 0, and the parts arrive in order. `decode` checks only that `runs` is
 * a list that is not empty: the runs are checked where they are loaded
 * (`Doc.beginLoad`), against the snapshot they belong to.
 */
export interface WelcomePartMessage extends Frame {
  readonly t: 'welcome-part'
  readonly index: number
  readonly runs: readonly SnapshotRun[]
}

export interface OpsMessage extends Frame {
  readonly t: 'ops'
  readonly ops: readonly Op[]
}

export interface AckMessage extends Frame {
  readonly t: 'ack'
  /** For each agent in the acknowledged batch: every seq below this is in the log. */
  readonly version: Version
}

export interface ErrorMessage extends Frame {
  readonly t: 'error'
  readonly code: ErrorCode
  readonly message: string
}

/**
 * Where an agent's caret is, or null when it left. A client sends its own,
 * the relay passes it to the others in the document. Never logged.
 */
export interface PresenceMessage extends Frame {
  readonly t: 'presence'
  readonly agent: string
  readonly state: PresenceState | null
}

/**
 * A new title. A client sends the one a person typed. The relay trims it,
 * keeps it, and sends it to everyone in the document, the sender included.
 * The relay is the one authority: the last rename to reach it wins.
 */
export interface MetaMessage extends Frame {
  readonly t: 'meta'
  readonly title: string
}

/**
 * Delete the document this connection has open. It carries nothing: the
 * handshake already said which document. The relay marks the document as
 * deleted, answers everyone in it with the error `gone`, the sender included,
 * and closes them. It removes nothing from disk.
 */
export interface DeleteMessage extends Frame {
  readonly t: 'delete'
}

/**
 * "Are you there?" A client sends it while its socket is open, at any time,
 * also before `hello`. A link can go silent without closing, and a client
 * that hears nothing for too long gives it up and connects again.
 */
export interface PingMessage extends Frame {
  readonly t: 'ping'
}

/** The relay's answer to a `ping`, sent to the client that asked and to nobody else. */
export interface PongMessage extends Frame {
  readonly t: 'pong'
}

export type ClientMessage = HelloMessage | OpsMessage | PresenceMessage | MetaMessage | DeleteMessage | PingMessage
export type ServerMessage = WelcomeMessage | WelcomePartMessage | OpsMessage | AckMessage | ErrorMessage | PresenceMessage | MetaMessage | PongMessage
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

/** A list of runs that together stand for at most `maxOps` ops. */
const isRuns = (v: unknown, maxOps: number): v is OpRun[] => {
  if (!Array.isArray(v)) return false
  let ops = 0
  try {
    for (const run of v) {
      assertRunShape(run)
      ops += runLength(run)
      if (ops > maxOps) return false
    }
    return true
  } catch {
    return false
  }
}

const unpack = (runs: readonly OpRun[]): Op[] => {
  const ops: Op[] = []
  for (const run of runs) unpackRun(run, ops)
  return ops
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

/** A snapshot whose runs take more than about this many bytes as JSON is sent in parts of about this size. */
export const WELCOME_PART_BYTES = 256 * 1024

/** About how many bytes a run takes as JSON. A guess from its lengths: text that is not ASCII takes more. */
const runWeight = (run: SnapshotRun): number =>
  100 + run.agent.length + run.text.length + 3 * run.deleted.length + (run.originLeft === null ? 0 : 30 + run.originLeft.agent.length) + (run.originRight === null ? 0 : 30 + run.originRight.agent.length)

/**
 * Cut the runs of a snapshot into parts of about `maxBytes` each, in order,
 * for a `welcome` in parts. Null when all of them fit in one part: the
 * snapshot is then sent whole. A run is never cut, so a part can be larger
 * than `maxBytes` by one run.
 */
export const welcomeParts = (runs: readonly SnapshotRun[], maxBytes = WELCOME_PART_BYTES): SnapshotRun[][] | null => {
  if (!(maxBytes > 0)) throw new RangeError(`a part of ${maxBytes} bytes cannot hold a run`)
  const parts: SnapshotRun[][] = []
  let part: SnapshotRun[] = []
  let weight = 0
  for (const run of runs) {
    part.push(run)
    weight += runWeight(run)
    if (weight >= maxBytes) {
      parts.push(part)
      part = []
      weight = 0
    }
  }
  if (part.length > 0) parts.push(part)
  return parts.length > 1 ? parts : null
}

const isToken = (v: unknown): v is string => typeof v === 'string' && v.length >= 1 && v.length <= MAX_TOKEN_LENGTH

/** One frame as text. Ops are packed into runs, and only the handshake names the algorithm. */
export const encode = (message: Message): string => {
  if (message.t === 'hello') return JSON.stringify(message)
  if (message.t === 'welcome') return JSON.stringify({ ...message, ops: packOps(message.ops) })
  const { algorithm: _algorithm, ...frame } = message
  return JSON.stringify(frame.t === 'ops' ? { ...frame, ops: packOps(frame.ops) } : frame)
}

/**
 * Parse and check one frame. Nothing from the network is trusted: a message
 * that passes here is safe to hand to the rest of the code. The runs of an
 * `ops` or `welcome` frame come back as the ops they stand for, at most
 * `maxOps` of them: the relay passes `MAX_OPS_PER_FRAME`, a client trusts its
 * relay with any number.
 */
export const decode = (raw: string, maxOps = Number.POSITIVE_INFINITY): Message => {
  let m: Record<string, unknown>
  try {
    m = JSON.parse(raw) as Record<string, unknown>
  } catch {
    throw new ProtocolError('bad-message', 'not JSON')
  }
  if (typeof m !== 'object' || m === null || Array.isArray(m)) throw new ProtocolError('bad-message', 'not an object')
  if (m.v !== PROTOCOL_VERSION) throw new ProtocolError('unsupported-version', `expected protocol version ${PROTOCOL_VERSION}`)
  if (m.t === 'hello' || m.t === 'welcome') {
    if (typeof m.algorithm !== 'string' || m.algorithm === '') throw new ProtocolError('bad-message', 'missing algorithm')
  } else if (m.algorithm !== undefined) {
    throw new ProtocolError('bad-message', 'only hello and welcome name the algorithm')
  }
  const ok =
    m.t === 'hello'
      ? isValidDocName(m.doc) && isValidAgent(m.agent) && isVersion(m.version) && (m.token === undefined || isToken(m.token))
      : m.t === 'welcome'
        ? isValidDocName(m.doc) &&
          isVersion(m.version) &&
          isRuns(m.ops, maxOps) &&
          isMeta(m.meta) &&
          (m.role === undefined || ROLES.includes(m.role as Role)) &&
          (m.snapshot === undefined || isSnapshot(m.snapshot)) &&
          (m.startOver === undefined || (m.startOver === true && m.snapshot !== undefined)) &&
          (m.parts === undefined || (Number.isInteger(m.parts) && (m.parts as number) >= 1 && m.snapshot !== undefined && (m.snapshot as Snapshot).runs.length === 0))
        : m.t === 'welcome-part'
          ? Number.isInteger(m.index) && (m.index as number) >= 0 && Array.isArray(m.runs) && m.runs.length > 0
          : m.t === 'ops'
          ? isRuns(m.ops, maxOps)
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
  if (m.t === 'welcome' || m.t === 'ops') m.ops = unpack(m.ops as OpRun[])
  return m as unknown as Message
}
