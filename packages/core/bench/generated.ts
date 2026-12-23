/**
 * A large document made by a script, for benchmarks that need more text than
 * any recorded trace has (NFR24: 1,000,000 characters with a history of about
 * 5,000,000 ops).
 *
 * One writer types bursts of 1 to 40 characters and deletes bursts of 1 to 33
 * characters, each at a random position, from a fixed seed, until the text
 * has the asked length. A little more is typed than deleted, so a text of n
 * characters has a history of about 5 n ops and about 2 n deleted characters.
 */
import { Doc, mulberry32, randInt } from '../src/index.ts'

const LETTERS = 'etaoinshrdlucmfwypvbgkqjxz'

const burst = (rand: () => number, length: number): string => {
  let out = ''
  for (let i = 0; i < length; i++) {
    const r = rand()
    out += r < 0.15 ? ' ' : r < 0.17 ? '\n' : LETTERS[randInt(rand, LETTERS.length)]!
  }
  return out
}

/** A document whose text has `chars` characters, and the number of ops that made it. */
export const generatedDoc = (chars: number, seed = 1, agent = 'writer'): { doc: Doc; ops: number } => {
  const rand = mulberry32(seed)
  const doc = new Doc(agent)
  let ops = 0
  while (doc.length < chars) {
    if (doc.length < 100 || rand() < 0.55) {
      const text = burst(rand, Math.min(1 + randInt(rand, 40), chars - doc.length))
      ops += doc.insert(randInt(rand, doc.length + 1), text).length
    } else {
      const count = 1 + randInt(rand, 33)
      const at = randInt(rand, doc.length - count + 1)
      ops += doc.delete(at, count).length
    }
  }
  return { doc, ops }
}
