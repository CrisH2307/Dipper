import { nextSeq } from '@dipper/core'
import type { Id, Op, Snapshot, Version } from '@dipper/core'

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

/**
 * The flags of a log that holds exactly the ops a snapshot covers, without
 * reading those ops. The version says how many ops each agent has logged. An
 * insert leaves an item behind for good, deleted or not, so an op is an insert
 * if its ID is the ID of an item, and a delete otherwise.
 *
 * Throws when the snapshot cannot be of any log: an item its version does not
 * cover, or the same item twice.
 */
export const loggedFromSnapshot = (snapshot: Snapshot): Logged => {
  const logged: Logged = new Map()
  for (const [agent, next] of Object.entries(snapshot.version)) {
    // An agent at 0 has logged nothing, and a replay keeps no list for it either.
    if (next > 0) logged.set(agent, new Array<boolean>(next).fill(false))
  }
  for (const run of snapshot.runs) {
    const flags = logged.get(run.agent)
    // One item per code point, and a code point outside the basic plane is two units of a string.
    let seq = run.seq
    for (const _ of run.text) {
      if (flags === undefined || seq >= flags.length) throw new Error(`the snapshot holds item ${run.agent}:${seq}, which its version does not cover`)
      if (flags[seq] === true) throw new Error(`the snapshot holds item ${run.agent}:${seq} twice`)
      flags[seq] = true
      seq++
    }
  }
  return logged
}

/** How many ops `logged` stands for. */
export const sizeOf = (logged: ReadonlyMap<string, boolean[]>): number => {
  let size = 0
  for (const flags of logged.values()) size += flags.length
  return size
}
