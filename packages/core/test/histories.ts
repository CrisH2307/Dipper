import { Doc, mulberry32, randInt } from '../src/index.ts'
import type { Op } from '../src/index.ts'

const WORDS = ['a', 'hello', ' the quick fox', 'né', '😀', 'x😀y', '\n', 'zz']

/** A replica and every op it applied, in the order applied. */
export interface Replica {
  readonly doc: Doc
  readonly applied: Op[]
}

/**
 * Three replicas that type words, press Backspace and Delete, delete
 * selections, and merge now and then. `applied` holds the op objects as
 * `insert` and `delete` first returned them, also for ops that reached a
 * replica in a merge. So it does not come from a document's own history, and
 * a test can compare the two.
 */
export const replicas = (seed: number, steps = 60): Replica[] => {
  const rand = mulberry32(seed)
  const all: Replica[] = ['ann', 'bob', 'cy'].map((agent) => ({ doc: new Doc(agent), applied: [] }))
  const made = new Map<string, Op>()
  const local = (replica: Replica, ops: readonly Op[]): void => {
    for (const op of ops) made.set(`${op.id.agent} ${op.id.seq}`, op)
    replica.applied.push(...ops)
  }
  for (let step = 0; step < steps; step++) {
    const replica = all[randInt(rand, all.length)]!
    const doc = replica.doc
    const roll = randInt(rand, 10)
    if (roll < 4 || doc.length === 0) {
      local(replica, doc.insert(randInt(rand, doc.length + 1), WORDS[randInt(rand, WORDS.length)]!))
    } else if (roll < 6) {
      // Backspace, a few times, each press its own call as an editor makes it.
      let caret = 1 + randInt(rand, doc.length)
      for (let n = 1 + randInt(rand, 4); n > 0 && caret > 0; n--) local(replica, doc.delete(--caret))
    } else if (roll < 7) {
      // The Delete key, a few times.
      const at = randInt(rand, doc.length)
      for (let n = 1 + randInt(rand, 4); n > 0 && at < doc.length; n--) local(replica, doc.delete(at))
    } else if (roll < 8) {
      const at = randInt(rand, doc.length)
      local(replica, doc.delete(at, 1 + randInt(rand, Math.min(6, doc.length - at))))
    } else {
      // A merge, done by hand: what the other side says this one lacks, applied in that order.
      const ops = all[randInt(rand, all.length)]!.doc.opsSince(doc.version())
      if (doc.applyAll(ops) !== ops.length) throw new Error(`seed ${seed}: a merge did not apply every op`)
      replica.applied.push(...ops.map((op) => made.get(`${op.id.agent} ${op.id.seq}`)!))
    }
  }
  return all
}

/** The ops each of the three replicas applied, in the order applied, which is a causal order. */
export const histories = (seed: number, steps = 60): Op[][] => replicas(seed, steps).map((replica) => replica.applied)
