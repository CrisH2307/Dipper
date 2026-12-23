import { Doc, mulberry32, randInt } from '../src/index.ts'
import type { Op } from '../src/index.ts'

const WORDS = ['a', 'hello', ' the quick fox', 'né', '😀', 'x😀y', '\n', 'zz']

/**
 * Three replicas that type words, press Backspace and Delete, delete
 * selections, and merge now and then. Returns the log of each, which is a
 * causal order.
 */
export const histories = (seed: number, steps = 60): Op[][] => {
  const rand = mulberry32(seed)
  const docs = ['ann', 'bob', 'cy'].map((agent) => new Doc(agent))
  for (let step = 0; step < steps; step++) {
    const doc = docs[randInt(rand, docs.length)]!
    const roll = randInt(rand, 10)
    if (roll < 4 || doc.length === 0) {
      doc.insert(randInt(rand, doc.length + 1), WORDS[randInt(rand, WORDS.length)]!)
    } else if (roll < 6) {
      // Backspace, a few times, each press its own call as an editor makes it.
      let caret = 1 + randInt(rand, doc.length)
      for (let n = 1 + randInt(rand, 4); n > 0 && caret > 0; n--) doc.delete(--caret)
    } else if (roll < 7) {
      // The Delete key, a few times.
      const at = randInt(rand, doc.length)
      for (let n = 1 + randInt(rand, 4); n > 0 && at < doc.length; n--) doc.delete(at)
    } else if (roll < 8) {
      const at = randInt(rand, doc.length)
      doc.delete(at, 1 + randInt(rand, Math.min(6, doc.length - at)))
    } else {
      doc.mergeFrom(docs[randInt(rand, docs.length)]!)
    }
  }
  return docs.map((doc) => [...doc.allOps()])
}
