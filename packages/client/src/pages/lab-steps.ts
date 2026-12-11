import { check, generate, idKey, replay } from '@dipper/core'
import type { FuzzRun, Op, Replay, ReplayFrame, Verdict } from '@dipper/core'
import type { Ordering } from '../orderings.ts'

/** One fuzz run, ready to step through. */
export interface LabRun {
  readonly seed: number
  readonly ordering: Ordering
  readonly run: FuzzRun
  readonly replay: Replay
  /** What the fuzzer's own checker says about this run. */
  readonly verdict: Verdict
}

/**
 * Build the run for a seed exactly as `npm run fuzz -- --seed N` does: the
 * same generator with the same ordering, then the same checker. The frames
 * come from `replay`, which makes the calls `check` makes.
 */
export const loadRun = (seed: number, ordering: Ordering): LabRun => {
  const options = { integrate: ordering.integrate }
  const run = generate(seed, options)
  return { seed, ordering, run, replay: replay(run.replicas, run.events, options), verdict: check(run.replicas, run.events, options) }
}

/** A seed is a whole number from 0 to 4294967295: the generator keeps only 32 bits. */
export const parseSeed = (input: string): number | null => {
  const text = input.trim()
  if (!/^\d{1,10}$/.test(text)) return null
  const seed = Number(text)
  return seed <= 0xffffffff ? seed : null
}

/** The command that replays the same run in a terminal. */
export const fuzzCommand = (lab: LabRun): string => `npm run fuzz -- --seed ${lab.seed} --algorithm ${lab.ordering.id}`

export const formatOp = (op: Op): string => (op.kind === 'ins' ? `${idKey(op.id)} +${JSON.stringify(op.content)}` : `${idKey(op.id)} del ${idKey(op.target)}`)

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`

const list = (names: readonly string[]): string =>
  names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`

/** Replicas and the link a frame's event touches, for highlighting. */
export const touched = (frame: ReplayFrame): { readonly replicas: readonly number[]; readonly link: readonly [number, number] | null } => {
  const e = frame.event
  if (e === null) return { replicas: [], link: null }
  switch (e.t) {
    case 'ins':
    case 'del':
      return { replicas: [e.r], link: null }
    case 'deliver':
    case 'dup':
      return { replicas: [e.to], link: [e.from, e.to] }
    case 'cut':
    case 'heal':
      return { replicas: [], link: [e.a, e.b] }
  }
}

/** The op key the next step will deliver on the link `from` to `to`, if any. */
export const nextDelivery = (lab: LabRun, index: number, from: number, to: number): string | null => {
  const e = lab.replay.frames[index + 1]?.event
  return e != null && (e.t === 'deliver' || e.t === 'dup') && e.from === from && e.to === to ? e.op : null
}

/**
 * What happened at a step, in words: `title` is the step itself, `detail`
 * what it did, read off the frames before and after.
 */
export const describeStep = (lab: LabRun, index: number): { readonly title: string; readonly detail: string } => {
  const { agents, frames } = lab.replay
  const frame = frames[index]!
  const before = frames[index - 1]
  const name = (replica: number): string => agents[replica] ?? `replica ${replica}`

  if (frame.kind === 'start' || before === undefined) {
    return {
      title: `Start: ${plural(agents.length, 'replica')}, all empty, every link up.`,
      detail: `${plural(lab.run.events.length, 'step')} follow, then the settle. Each replica edits its own copy. An edit reaches the others only when a step delivers it.`,
    }
  }
  if (frame.kind === 'settle') {
    return {
      title: 'Settle: heal every link, run the handshake on every pair, deliver everything.',
      detail: 'This is how every fuzz run ends. After it, all replicas must hold the same text.',
    }
  }
  const e = frame.event!
  if (frame.skipped) return { title: JSON.stringify(e), detail: 'This step no longer makes sense here, so the network skipped it.' }

  switch (e.t) {
    case 'ins':
    case 'del': {
      const made = frame.applied[e.r]! - before.applied[e.r]!
      const others = agents.map((_, i) => i).filter((i) => i !== e.r)
      const reached = others.filter((i) => frame.up[e.r]![i]).map(name)
      const lost = others.filter((i) => !frame.up[e.r]![i]).map(name)
      const title =
        e.t === 'ins'
          ? `${name(e.r)} inserts ${JSON.stringify(e.text)} at index ${e.pos}.`
          : `${name(e.r)} deletes ${plural(made, 'character')} at index ${e.pos}.`
      const sent = reached.length > 0 ? `queued for ${list(reached)}` : 'queued for nobody'
      const dropped = lost.length > 0 ? `, and lost on the cut ${lost.length === 1 ? 'link' : 'links'} to ${list(lost)} until a heal resends` : ''
      return { title, detail: `${plural(made, 'op')}, one per character, ${sent}${dropped}.` }
    }
    case 'deliver':
    case 'dup': {
      const applied = frame.applied[e.to]! - before.applied[e.to]!
      const buffered = frame.buffered[e.to]! - before.buffered[e.to]!
      const title =
        e.t === 'deliver'
          ? `Deliver ${e.op} from ${name(e.from)} to ${name(e.to)}.`
          : `Deliver a copy of ${e.op} from ${name(e.from)} to ${name(e.to)}. The original stays queued.`
      let detail: string
      if (applied > 0) {
        detail = `${name(e.to)} applies it${applied > 1 ? `, and ${plural(applied - 1, 'op')} from its buffer that waited for it` : ''}.`
      } else if (buffered > 0) {
        detail = `${name(e.to)} cannot apply it yet: an op it depends on has not arrived. It waits in the buffer.`
      } else {
        detail = `${name(e.to)} has this op already and ignores the copy.`
      }
      return { title, detail }
    }
    case 'cut':
      return {
        title: `Cut the link between ${name(e.a)} and ${name(e.b)}.`,
        detail: 'Edits made from now on are not sent over it. Messages already queued on it can still arrive.',
      }
    case 'heal': {
      const toB = frame.queues[e.a]![e.b]!.length - before.queues[e.a]![e.b]!.length
      const toA = frame.queues[e.b]![e.a]!.length - before.queues[e.b]![e.a]!.length
      return {
        title: `Heal the link between ${name(e.a)} and ${name(e.b)}.`,
        detail: `Handshake: each side compares version vectors and queues what the other lacks. ${plural(toB, 'op')} for ${name(e.b)}, ${plural(toA, 'op')} for ${name(e.a)}.`,
      }
    }
  }
}

/** The closing line, shown on the last frame. */
export const describeVerdict = (lab: LabRun): string =>
  lab.verdict.ok
    ? `Converged: all ${lab.replay.agents.length} replicas hold the same text and the same item order, tombstones included, and no buffer holds an op.`
    : `Did not converge: ${lab.verdict.reason ?? 'no reason given'}.`
