import { sameIds } from '../doc.ts'
import type { Doc, DocOptions } from '../doc.ts'
import { idKey } from '../id.ts'
import { mulberry32, pick, randInt } from '../prng.ts'
import { SimNetwork } from './network.ts'
import type { SimEvent } from './network.ts'
import type { Id } from '../types.ts'

export interface FuzzConfig extends DocOptions {
  /** Fixed replica count. Default: 2 to 5, chosen per seed. */
  readonly replicas?: number
  /** Edits per run. Default 40 to 80, chosen per seed. */
  readonly minEdits?: number
  readonly maxEdits?: number
}

export interface CheckOptions extends DocOptions {
  /**
   * An independent reference: given a settled replica, the item order it
   * should have. Used to compare an ordering against a second implementation.
   */
  readonly oracle?: (doc: Doc) => Id[]
}

export interface FuzzRun {
  readonly seed: number
  readonly replicas: number
  readonly events: SimEvent[]
}

export interface Verdict {
  readonly ok: boolean
  readonly reason?: string
  readonly texts: string[]
}

// Small alphabet so concurrent inserts collide often. One emoji keeps
// code point handling honest.
const ALPHABET = ['a', 'b', 'c', 'x', 'y', 'z', 'é', '😀']

/**
 * Generate one seeded run: replicas edit, messages are delivered out of
 * order and duplicated, links are cut and healed. Weights per step: deliver
 * 45%, edit 35% (70% inserts), duplicate 8%, cut or heal 12%.
 */
export const generate = (seed: number, config: FuzzConfig = {}): FuzzRun => {
  const rand = mulberry32(seed)
  const replicas = config.replicas ?? 2 + randInt(rand, 4)
  const minEdits = config.minEdits ?? 40
  const maxEdits = config.maxEdits ?? 80
  const target = minEdits + randInt(rand, maxEdits - minEdits + 1)
  const net = new SimNetwork({ ...config, replicas })
  let edits = 0
  while (edits < target) {
    const roll = rand()
    if (roll < 0.35) {
      const r = randInt(rand, replicas)
      const doc = net.docs[r]!
      if (doc.length === 0 || rand() < 0.7) {
        let text = ''
        for (let n = 1 + randInt(rand, 3); n > 0; n--) text += pick(rand, ALPHABET)
        net.step({ t: 'ins', r, pos: randInt(rand, doc.length + 1), text })
      } else {
        net.step({ t: 'del', r, pos: randInt(rand, doc.length), len: 1 + randInt(rand, 2) })
      }
      edits++
    } else if (roll < 0.88) {
      const links: Array<[number, number]> = []
      for (let from = 0; from < replicas; from++) {
        for (let to = 0; to < replicas; to++) if (net.queue(from, to).length > 0) links.push([from, to])
      }
      if (links.length === 0) continue
      const [from, to] = pick(rand, links)
      const op = pick(rand, net.queue(from, to))
      net.step({ t: roll < 0.8 ? 'deliver' : 'dup', from, to, op: idKey(op.id) })
    } else if (replicas > 1) {
      const a = randInt(rand, replicas)
      const b = (a + 1 + randInt(rand, replicas - 1)) % replicas
      net.step({ t: net.isUp(a, b) ? 'cut' : 'heal', a, b })
    }
  }
  return { seed, replicas, events: net.log }
}

/** Replay a run, settle the network and check that every replica agrees. */
export const check = (replicas: number, events: readonly SimEvent[], config: CheckOptions = {}): Verdict => {
  let texts: string[] = []
  try {
    const net = new SimNetwork({ ...config, replicas })
    for (const e of events) net.step(e)
    net.settle()
    texts = net.docs.map((d) => d.text())
    const [first, ...rest] = net.docs
    for (const d of rest) {
      if (d.pendingCount > 0) return { ok: false, reason: `${d.agent} still has ${d.pendingCount} buffered ops`, texts }
      if (d.text() !== first!.text()) return { ok: false, reason: `${d.agent} text differs from ${first!.agent}`, texts }
      if (!sameIds(d.itemIds(), first!.itemIds())) return { ok: false, reason: `${d.agent} item order differs from ${first!.agent}`, texts }
    }
    if (config.oracle !== undefined) {
      for (const d of net.docs) {
        if (!sameIds(d.itemIds(), config.oracle(d))) return { ok: false, reason: `${d.agent} item order differs from the oracle`, texts }
      }
    }
    return { ok: true, texts }
  } catch (err) {
    return { ok: false, reason: `threw: ${(err as Error).message}`, texts }
  }
}

/**
 * Delta debugging: remove chunks of steps, halving the chunk size, as long
 * as the run still fails. Returns a run that fails and from which no single
 * step can be removed.
 */
export const shrink = (replicas: number, events: readonly SimEvent[], config: CheckOptions = {}): SimEvent[] => {
  let current = [...events]
  let chunk = Math.max(1, Math.floor(current.length / 2))
  while (chunk >= 1) {
    let removed = false
    for (let start = 0; start < current.length; ) {
      const candidate = [...current.slice(0, start), ...current.slice(start + chunk)]
      if (!check(replicas, candidate, config).ok) {
        current = candidate
        removed = true
      } else {
        start += chunk
      }
    }
    if (!removed) chunk = Math.floor(chunk / 2)
  }
  return current
}
