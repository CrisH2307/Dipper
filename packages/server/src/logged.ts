import { nextSeq } from '@dipper/core'
import type { Id, Op, Version } from '@dipper/core'

/**
 * What the relay keeps of the ops in a log, in place of the ops themselves:
 * per agent, one flag per logged op, true for an insert. The length of an
 * agent's list is its next seq, so this is the version vector plus one bit
 * per op. It is all the relay needs to say whether a new op may be appended.
 */
export type Logged = Map<string, boolean[]>

export type Verdict =
  | 'new' // next op of its agent, and everything it names is logged
  | 'duplicate' // already logged
  | 'gap' // names an op the log does not have yet, or skips a seq
  | 'invalid' // names an op that can never be what it has to be

export const versionOf = (logged: ReadonlyMap<string, boolean[]>): Version =>
  Object.fromEntries(Array.from(logged, ([agent, flags]) => [agent, flags.length]))

export const sameVersion = (a: Version, b: Version): boolean => {
  const agents = new Set([...Object.keys(a), ...Object.keys(b)])
  return [...agents].every((agent) => nextSeq(a, agent) === nextSeq(b, agent))
}

export const record = (logged: Logged, op: Op): void => {
  const flags = logged.get(op.id.agent)
  if (flags === undefined) logged.set(op.id.agent, [op.kind === 'ins'])
  else flags.push(op.kind === 'ins')
}

/** May `op` be appended to a log that holds exactly the ops in `logged`? */
export const judge = (logged: ReadonlyMap<string, boolean[]>, op: Op): Verdict => {
  const next = logged.get(op.id.agent)?.length ?? 0
  if (op.id.seq < next) return 'duplicate'
  if (op.id.seq > next) return 'gap'
  const has = (id: Id): boolean => id.seq < (logged.get(id.agent)?.length ?? 0)
  if (!op.parents.every(has)) return 'gap'
  // Origins and delete targets are characters, so they must name inserts. A
  // replica throws on anything else, and one such op would break every client.
  for (const ref of op.kind === 'ins' ? [op.originLeft, op.originRight] : [op.target]) {
    if (ref === null) continue
    if (!has(ref)) return 'gap'
    if (logged.get(ref.agent)?.[ref.seq] !== true) return 'invalid'
  }
  return 'new'
}
