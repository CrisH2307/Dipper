import { idEquals, isValidAgent, nextSeq } from './id.ts'
import type { DeleteOp, Id, InsertOp, Op, Version } from './types.ts'

/**
 * Where a stretch of items begins: the first item's agent, seq and lamport,
 * and the right origin all its items share. A run of the tree store, a run of
 * a snapshot and an insert run of ops all have these four.
 */
export interface StretchStart {
  readonly agent: string
  readonly seq: number
  readonly lamport: number
  readonly originRight: Id | null
}

/**
 * The run rule for items. True when the item `(agent, seq, lamport,
 * originLeft, originRight)` directly continues a stretch of `len` items that
 * began at `start`: same agent, seq and lamport both one more than the last
 * item's, the last item as its left origin, and the same right origin.
 * Typing produces exactly this.
 *
 * The tree store, the snapshot and `packOps` all call this one function, so
 * what counts as "typed in one go" cannot differ between them
 * (docs/DESIGN.md, "Ops as runs", "The run rule").
 */
export const continuesStretch = (
  start: StretchStart,
  len: number,
  agent: string,
  seq: number,
  lamport: number,
  originLeft: Id | null,
  originRight: Id | null,
): boolean =>
  agent === start.agent &&
  seq === start.seq + len &&
  lamport === start.lamport + len &&
  originLeft !== null &&
  originLeft.agent === agent &&
  originLeft.seq === seq - 1 &&
  idEquals(start.originRight, originRight)

/** An ID inside a run: `[agent, seq]`, or the bare seq when the agent is the run's own. */
export type RunRef = number | readonly [agent: string, seq: number]

interface RunBase {
  /** Agent of every op in the run. */
  readonly a: string
  /** Seq of the first op. Op `k` has seq `s + k`. */
  readonly s: number
  /** Lamport timestamp of the first op. Op `k` has `l + k`. */
  readonly l: number
  /** `pos` of the first op. */
  readonly i: number
  /** Parents of the first op. Left out when they are the one op before it of the same agent. Every later op has the op before it as its only parent. */
  readonly p?: readonly RunRef[]
}

/** Typed text: one insert per code point of `t`, each right of the one before. */
export interface InsertRun extends RunBase {
  readonly t: string
  /** Left origin of the first op. Left out when it is the op before it of the same agent. */
  readonly ol?: RunRef | null
  /** Right origin of every op. Left out when it is null, the end of the document. */
  readonly or?: RunRef
}

/** Deletes of `n` characters of one agent, counting up (the Delete key, a selection) or down (Backspace). */
export interface DeleteRun extends RunBase {
  /** Target of the first op. */
  readonly d: RunRef
  /** How many ops. Left out when 1. */
  readonly n?: number
  /** True when each target's seq and each `pos` is one less than the one before. Left out when they count up and `pos` stays. */
  readonly back?: true
}

/**
 * One or more ops of one agent, written once. A single op is a run of one,
 * so there is one form. A run can be read without any other run, and each run
 * has exactly one way to be written (docs/DESIGN.md, "Ops as runs").
 */
export type OpRun = InsertRun | DeleteRun

/** Most ops in one run. The frame limit of 1 MiB allows an insert run no more, and a delete run gets the same bound. */
export const MAX_RUN_OPS = 1_048_576

export const isInsertRun = (run: OpRun): run is InsertRun => (run as InsertRun).t !== undefined

const toRef = (agent: string, id: Id): RunRef => (id.agent === agent ? id.seq : [id.agent, id.seq])
const toId = (agent: string, ref: RunRef): Id => (typeof ref === 'number' ? { agent, seq: ref } : { agent: ref[0], seq: ref[1] })
const isPrev = (id: Id | null, agent: string, seq: number): boolean => id !== null && id.agent === agent && id.seq === seq - 1

/** Number of code points in a string that holds no lone surrogate. */
const countCodePoints = (text: string): number => {
  let n = 0
  for (let at = 0; at < text.length; at++) {
    const unit = text.charCodeAt(at)
    if (unit >= 0xd800 && unit <= 0xdbff) at++
    n++
  }
  return n
}

/** String index where code point `k` of `text` begins. */
const offsetOfCodePoint = (text: string, k: number): number => {
  let at = 0
  for (let n = 0; n < k; n++) {
    const unit = text.charCodeAt(at)
    at += unit >= 0xd800 && unit <= 0xdbff ? 2 : 1
  }
  return at
}

const isLoneSurrogate = (content: string): boolean => content.length === 1 && content.charCodeAt(0) >= 0xd800 && content.charCodeAt(0) <= 0xdfff

/** How many ops a run stands for. */
export const runLength = (run: OpRun): number => (isInsertRun(run) ? countCodePoints(run.t) : (run.n ?? 1))

/** The run of exactly one op. */
const runOfOp = (op: Op): OpRun => {
  const { agent, seq } = op.id
  const parents = op.parents.length === 1 && isPrev(op.parents[0]!, agent, seq) ? {} : { p: op.parents.map((p) => toRef(agent, p)) }
  const base = { a: agent, s: seq, l: op.lamport, i: op.pos, ...parents }
  if (op.kind === 'del') return { ...base, d: toRef(agent, op.target) }
  return {
    ...base,
    t: op.content,
    ...(isPrev(op.originLeft, agent, seq) ? {} : { ol: op.originLeft === null ? null : toRef(agent, op.originLeft) }),
    ...(op.originRight === null ? {} : { or: toRef(agent, op.originRight) }),
  }
}

/**
 * Runs that grow one op at a time. `push` joins an op to the last run when
 * the run rule holds, and starts a new run when it does not. A document keeps
 * its history this way, and `packOps` is a `RunList` filled in one go, so the
 * two can never pack the same ops differently.
 */
export class RunList {
  /** The runs no op can join any more. They are never changed. */
  private readonly closed: OpRun[] = []
  /** For each closed run, how many ops were pushed before its first. */
  private readonly starts: number[] = []
  // The run still open at the end: its first op, its last op, its count, and
  // for deletes the direction once it is known. `first` is null when there is none.
  private first: Op | null = null
  private last: Op | null = null
  private len = 0
  private step: 1 | -1 | 0 = 0
  // For an open insert run: where its stretch begins, and the content of each
  // op. The contents are joined once, when the run closes. Adding to a string
  // per op instead cost a short-lived object per op and left the text of a
  // closed run as a chain of small pieces (docs/BENCHMARKS.md).
  private start: StretchStart | null = null
  private parts: string[] = []
  private count = 0
  private readonly maxOps: number

  /**
   * `maxOps` is the most ops one run of this list holds. A reader that asks
   * for ops from the middle of the list pays for the run it lands in, so a
   * list that is read that way often keeps its runs short.
   */
  constructor(maxOps = MAX_RUN_OPS) {
    if (!Number.isInteger(maxOps) || maxOps < 1 || maxOps > MAX_RUN_OPS) throw new RangeError(`a run holds 1 to ${MAX_RUN_OPS} ops, not ${maxOps}`)
    this.maxOps = maxOps
  }

  /** How many ops the runs stand for. */
  get ops(): number {
    return this.count
  }

  /** How many runs the ops are packed into. */
  get runCount(): number {
    return this.closed.length + (this.first === null ? 0 : 1)
  }

  /** Add `op` after the ops so far. */
  push(op: Op): void {
    this.count++
    const first = this.first
    if (first !== null && this.len < this.maxOps && extendsRun(first, this.start, this.last!, this.len, this.step, op)) {
      if (op.kind === 'ins') this.parts.push(op.content)
      else if (this.len === 1) this.step = op.target.seq > (this.last as DeleteOp).target.seq ? 1 : -1
      this.last = op
      this.len++
      return
    }
    const open = this.open()
    if (open !== null) {
      this.closed.push(open)
      this.starts.push(this.count - 1 - this.len)
    }
    this.first = op
    this.last = op
    this.len = 1
    this.step = 0
    if (op.kind === 'ins') {
      this.start = { agent: op.id.agent, seq: op.id.seq, lamport: op.lamport, originRight: op.originRight }
      this.parts = [op.content]
    } else {
      this.start = null
      this.parts = []
    }
  }

  /** The run still open at the end, as it stands now, or null. A new object each time, so a caller may keep it. */
  private open(): OpRun | null {
    if (this.first === null) return null
    const run = runOfOp(this.first)
    if (this.len === 1) return run
    if (this.first.kind === 'ins') return { ...(run as InsertRun), t: this.parts.join('') }
    return { ...(run as DeleteRun), n: this.len, ...(this.step === -1 ? { back: true as const } : {}) }
  }

  /** The runs in order. None of them changes later: the last one is a copy of the run that is still open. */
  [Symbol.iterator](): Generator<OpRun> {
    return this.from(0)
  }

  /**
   * The runs that stand for the ops from number `n` on, in order, where 0 is
   * the first op pushed. A run that `n` falls inside is cut, and only its
   * rest is given. Found without walking the runs before it. The answer is
   * the list as it is at the call: ops pushed later are not in it.
   */
  from(n: number): Generator<OpRun> {
    if (!Number.isInteger(n) || n < 0 || n > this.count) throw new RangeError(`no op number ${n}: there are ${this.count} ops`)
    return this.walk(n, this.closed.length, this.open(), this.count - this.len)
  }

  /** The walk of `from`, over the first `closed` closed runs and then `open`, the run that was open at the call, which began at op number `openStart`. */
  private *walk(n: number, closed: number, open: OpRun | null, openStart: number): Generator<OpRun> {
    // The last closed run that begins at or before `n`.
    let low = 0
    let high = closed - 1
    while (low < high) {
      const mid = (low + high + 1) >> 1
      if (this.starts[mid]! <= n) low = mid
      else high = mid - 1
    }
    for (let i = low; i < closed; i++) {
      const skip = n - this.starts[i]!
      const length = (i + 1 < closed ? this.starts[i + 1]! : openStart) - this.starts[i]!
      if (skip <= 0) yield this.closed[i]!
      else if (skip < length) yield splitRun(this.closed[i]!, skip)[1]
    }
    if (open === null) return
    const skip = n - openStart
    if (skip <= 0) yield open
    else if (skip < runLength(open)) yield splitRun(open, skip)[1]
  }
}

/**
 * Pack ops into runs. The ops keep their order, and `opsOfRun` over the
 * result gives them back field by field. Two ops next to each other share a
 * run only under the run rule, so packing never changes what an op says.
 */
export const packOps = (ops: Iterable<Op>): OpRun[] => {
  const list = new RunList()
  for (const op of ops) list.push(op)
  return [...list]
}

/**
 * The run rule for ops: may `op` be the next op of the run that began at
 * `first`, ends at `last` and holds `len` ops? `start` is where the stretch
 * of an insert run begins, and null for a delete run.
 */
const extendsRun = (first: Op, start: StretchStart | null, last: Op, len: number, step: 1 | -1 | 0, op: Op): boolean => {
  const { agent, seq } = op.id
  if (op.kind !== first.kind || op.parents.length !== 1 || !isPrev(op.parents[0]!, agent, seq)) return false
  if (op.kind === 'ins') {
    // Half of a character pair stays an op by itself: next to its other half it would read back as one character.
    if (start === null || isLoneSurrogate(op.content) || isLoneSurrogate((last as InsertOp).content)) return false
    return op.pos === last.pos + 1 && continuesStretch(start, len, agent, seq, op.lamport, op.originLeft, op.originRight)
  }
  const before = (last as DeleteOp).target
  if (agent !== first.id.agent || seq !== first.id.seq + len || op.lamport !== first.lamport + len || op.target.agent !== before.agent) return false
  const up = op.target.seq === before.seq + 1 && op.pos === last.pos
  const down = op.target.seq === before.seq - 1 && op.pos === last.pos - 1
  return step === 0 ? up || down : step === 1 ? up : down
}

/**
 * Add the ops a run stands for to the end of `out`, in order, and return
 * `out`. With `max`, only the first `max` of them. A plain loop and not a
 * generator: the relay unpacks every op it reads back from its log, and the
 * loop takes about half the time of the generator (docs/BENCHMARKS.md).
 */
export const unpackRun = (run: OpRun, out: Op[] = [], max = Number.POSITIVE_INFINITY): Op[] => {
  const agent = run.a
  const firstParents = (): Id[] => (run.p === undefined ? [{ agent, seq: run.s - 1 }] : run.p.map((p) => toId(agent, p)))
  if (isInsertRun(run)) {
    const text = run.t
    const originRight = run.or === undefined ? null : toId(agent, run.or)
    let k = 0
    for (let at = 0; at < text.length && k < max; k++) {
      // One code point: two units when a high half is followed by its low half, as a walk over the string gives them.
      const unit = text.charCodeAt(at)
      const next = unit >= 0xd800 && unit <= 0xdbff && at + 1 < text.length ? text.charCodeAt(at + 1) : 0
      const size = next >= 0xdc00 && next <= 0xdfff ? 2 : 1
      const seq = run.s + k
      out.push({
        kind: 'ins',
        id: { agent, seq },
        parents: k === 0 ? firstParents() : [{ agent, seq: seq - 1 }],
        lamport: run.l + k,
        pos: run.i + k,
        content: size === 1 ? text[at]! : text.slice(at, at + 2),
        originLeft: k > 0 || run.ol === undefined ? { agent, seq: seq - 1 } : run.ol === null ? null : toId(agent, run.ol),
        originRight,
      })
      at += size
    }
    return out
  }
  const target = toId(agent, run.d)
  const back = run.back === true
  const n = Math.min(run.n ?? 1, max)
  for (let k = 0; k < n; k++) {
    const seq = run.s + k
    out.push({
      kind: 'del',
      id: { agent, seq },
      parents: k === 0 ? firstParents() : [{ agent, seq: seq - 1 }],
      lamport: run.l + k,
      pos: back ? run.i - k : run.i,
      // Not `target.seq + k * step` with a step of -1: for k = 0 that product is -0, which the engine keeps as a
      // boxed number, and every number it then meets in the same field becomes boxed too (docs/BENCHMARKS.md).
      target: { agent: target.agent, seq: back ? target.seq - k : target.seq + k },
    })
  }
  return out
}

/** The ops a run stands for, in order, one at a time. */
export function* opsOfRun(run: OpRun): Generator<Op> {
  yield* unpackRun(run)
}

/**
 * Of `runs`, what a replica at `version` has not seen, in the same order. A
 * run that replica holds the first part of is cut, and only the rest is
 * given. The same as taking the runs apart and keeping each op whose seq the
 * version does not cover, without making the ops.
 */
export const runsNotIn = (runs: Iterable<OpRun>, version: Version): OpRun[] => {
  const lacked: OpRun[] = []
  for (const run of runs) {
    const held = nextSeq(version, run.a) - run.s
    if (held <= 0) lacked.push(run)
    else if (held < runLength(run)) lacked.push(splitRun(run, held)[1])
  }
  return lacked
}

/**
 * Cut a run into its first `k` ops and the rest, `0 < k < runLength(run)`.
 * Both parts are runs in the one form, and together they stand for the same
 * ops as `run`.
 */
export const splitRun = (run: OpRun, k: number): [OpRun, OpRun] => {
  const n = runLength(run)
  if (!Number.isInteger(k) || k <= 0 || k >= n) throw new RangeError(`cannot split a run of ${n} at ${k}`)
  // The rest begins right after an op of its own agent, so its parents and its left origin are the defaults.
  const rest = { a: run.a, s: run.s + k, l: run.l + k }
  if (isInsertRun(run)) {
    const at = offsetOfCodePoint(run.t, k)
    const or = run.or === undefined ? {} : { or: run.or }
    return [
      { ...run, t: run.t.slice(0, at) },
      { ...rest, i: run.i + k, t: run.t.slice(at), ...or },
    ]
  }
  const back = run.back === true
  const target = toId(run.a, run.d)
  const count = (m: number): { n?: number; back?: true } => (m === 1 ? {} : { n: m, ...(back ? { back: true as const } : {}) })
  const { n: _n, back: _back, ...head } = run
  return [
    { ...head, ...count(k) },
    { ...rest, i: back ? run.i - k : run.i, d: toRef(run.a, { agent: target.agent, seq: target.seq + (back ? -k : k) }), ...count(n - k) },
  ]
}

const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0

/** A ref in the one form: a bare seq, or `[agent, seq]` of another agent than the run's own. */
const isRef = (v: unknown, own: string): v is RunRef =>
  isCount(v) || (Array.isArray(v) && v.length === 2 && isValidAgent(v[0]) && v[0] !== own && isCount(v[1]))

const INSERT_KEYS = new Set(['a', 's', 'l', 'i', 'p', 't', 'ol', 'or'])
const DELETE_KEYS = new Set(['a', 's', 'l', 'i', 'p', 'd', 'n', 'back'])

/**
 * Reject a run that could corrupt state, or that is written in another way
 * than the one form. Runs come from the network and from disk, so check the
 * shape. It is stricter than `assertOpShape` in one point: a position is
 * never negative, which no `Doc` produces.
 */
export function assertRunShape(run: unknown): asserts run is OpRun {
  const fail = (why: string): never => {
    throw new TypeError(`malformed run: ${why}`)
  }
  const r = run as Record<string, unknown> | null
  if (typeof r !== 'object' || r === null || Array.isArray(r)) return fail('not an object')
  const insert = r.t !== undefined
  if (insert === (r.d !== undefined)) return fail('it needs text or a target, and not both')
  const keys = insert ? INSERT_KEYS : DELETE_KEYS
  for (const key of Object.keys(r)) if (!keys.has(key)) return fail(`unknown field ${JSON.stringify(key)}`)
  const own = r.a
  if (!isValidAgent(own)) return fail('bad agent')
  if (!isCount(r.s)) return fail('bad seq')
  if (!Number.isSafeInteger(r.l) || (r.l as number) <= 0) return fail('bad lamport')
  if (!isCount(r.i)) return fail('bad position')
  const s = r.s
  if (r.p === undefined) {
    if (s === 0) return fail('the first op of an agent must name its parents')
  } else {
    if (!Array.isArray(r.p) || !r.p.every((p) => isRef(p, own))) return fail('bad parents')
    if (r.p.length === 1 && r.p[0] === s - 1) return fail('parents that are the default are left out')
  }
  let n = 1
  if (insert) {
    // Half of a character pair is an op `assertOpShape` accepts, so it has a form: alone, as a run of one.
    if (typeof r.t !== 'string' || r.t === '' || (r.t.length > 1 && /\p{Surrogate}/u.test(r.t))) return fail('bad text')
    n = countCodePoints(r.t)
    if (r.ol === undefined) {
      if (s === 0) return fail('the first op of an agent must name its left origin')
    } else if (r.ol !== null) {
      if (!isRef(r.ol, own)) return fail('bad left origin')
      if (r.ol === s - 1) return fail('a left origin that is the default is left out')
    }
    if (r.or !== undefined && !isRef(r.or, own)) return fail('bad right origin')
  } else {
    if (!isRef(r.d, own)) return fail('bad target')
    if (r.n !== undefined) {
      if (!isCount(r.n) || r.n < 2) return fail('a count is 2 or more, and 1 is left out')
      n = r.n
    }
    if (r.back !== undefined) {
      if (r.back !== true || n === 1) return fail('back is true on a run of 2 or more, or left out')
      const first = typeof r.d === 'number' ? r.d : r.d[1]
      if (first - (n - 1) < 0 || (r.i as number) - (n - 1) < 0) return fail('it counts down below 0')
    }
  }
  if (n > MAX_RUN_OPS) return fail(`more than ${MAX_RUN_OPS} ops`)
  if (!Number.isSafeInteger(s + n) || !Number.isSafeInteger((r.l as number) + n)) return fail('it counts past the safe integers')
}
