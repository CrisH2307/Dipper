/**
 * mulberry32: a tiny seeded 32-bit generator. Deterministic, so a failing
 * fuzz run replays exactly from its seed. Not for anything security related.
 */
export const mulberry32 = (seed: number): (() => number) => {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Integer in [0, n). */
export const randInt = (rand: () => number, n: number): number => Math.floor(rand() * n)

export const pick = <T>(rand: () => number, list: readonly T[]): T => {
  if (list.length === 0) throw new RangeError('pick from empty list')
  return list[randInt(rand, list.length)]!
}
