/**
 * How long a replica takes to apply ops that arrive in the wrong order.
 *
 * Ops normally arrive in causal order and never touch the buffer. A relay
 * that batches, a reconnect, or two peers that sync through a third can
 * deliver them early, and then the buffer does the work. This measures that
 * path against the in-order path on the same ops.
 *
 *   node packages/core/bench/out-of-order.ts [--sizes 5000,20000,80000]
 */
import { Doc } from '../src/index.ts'
import type { Op } from '../src/index.ts'

const arg = process.argv.indexOf('--sizes')
const sizes = (arg > 0 ? process.argv[arg + 1]! : '5000,20000,80000').split(',').map(Number)

/** Small seeded generator, so every run shuffles the same way. */
const random = (seed: number) => (): number => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const shuffled = (ops: readonly Op[]): Op[] => {
  const out = [...ops]
  const rand = random(1)
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[out[i], out[j]] = [out[j]!, out[i]!]
  }
  return out
}

/** Two agents typing in turns of 50 characters, so ops have parents from both. */
const makeOps = (count: number): { ops: readonly Op[]; text: string } => {
  const a = new Doc('ann')
  const b = new Doc('bob')
  for (let made = 0; made < count; made += 100) {
    a.insert(a.length, 'a'.repeat(50))
    b.mergeFrom(a)
    b.insert(0, 'b'.repeat(50))
    a.mergeFrom(b)
  }
  return { ops: a.allOps(), text: a.text() }
}

const time = (ops: readonly Op[], text: string): number => {
  const doc = new Doc('reader')
  const start = performance.now()
  doc.applyAll(ops)
  const ms = performance.now() - start
  if (doc.text() !== text || doc.pendingCount !== 0) throw new Error('the replica did not converge')
  return ms
}

/** Median of five runs. */
const median = (run: () => number): string => {
  const times = Array.from({ length: 5 }, run).sort((x, y) => x - y)
  return times[2]!.toFixed(0).padStart(7)
}

console.log('ops      in order  reversed  shuffled   (ms, median of 5)')
for (const size of sizes) {
  const { ops, text } = makeOps(size)
  const reversed = [...ops].reverse()
  const mixed = shuffled(ops)
  time(ops, text)
  console.log(`${String(ops.length).padEnd(8)} ${median(() => time(ops, text))}   ${median(() => time(reversed, text))}   ${median(() => time(mixed, text))}`)
}
