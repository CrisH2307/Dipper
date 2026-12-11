import { Doc } from './doc.ts'
import type { Integrate } from './integrate/types.ts'

/** One local edit in a scenario. */
export type ScenarioEdit =
  | { readonly t: 'ins'; readonly pos: number; readonly text: string }
  | { readonly t: 'del'; readonly pos: number; readonly count: number }

/**
 * A scripted case of concurrent editing: every replica starts from the same
 * `base` text, makes its edits without seeing the others, then all merge.
 * The same scenarios drive the interleaving tests and the compare page, so
 * what the demo shows is what the tests assert.
 */
export interface Scenario {
  readonly name: string
  readonly about: string
  readonly base: string
  /** Edits per replica, keyed by agent name. */
  readonly edits: Readonly<Record<string, readonly ScenarioEdit[]>>
}

const ins = (pos: number, text: string): ScenarioEdit => ({ t: 'ins', pos, text })

export const scenarios = {
  /** Each user types a word left to right. Neither ordering interleaves this. */
  forward: {
    name: 'Typing forward',
    about: 'Ann types abc and Bob types xyz at the same spot, each letter after the previous one.',
    base: '',
    edits: { ann: [ins(0, 'a'), ins(1, 'b'), ins(2, 'c')], bob: [ins(0, 'x'), ins(1, 'y'), ins(2, 'z')] },
  },
  /** Each user builds a word right to left, every letter at index 0. RGA interleaves. */
  backward: {
    name: 'Typing backward',
    about: 'Ann inserts c, b, a and Bob inserts z, y, x, each letter in front of the previous one.',
    base: '',
    edits: { ann: [ins(0, 'c'), ins(0, 'b'), ins(0, 'a')], bob: [ins(0, 'z'), ins(0, 'y'), ins(0, 'x')] },
  },
  /** The smallest backward case, from Appendix A.1.8 of the Fugue paper. */
  a18: {
    name: 'A.1.8',
    about: 'Ann inserts b, then puts a in front of it. Bob inserts x at the same spot.',
    base: '',
    edits: { ann: [ins(0, 'b'), ins(0, 'a')], bob: [ins(0, 'x')] },
  },
} as const satisfies Record<string, Scenario>

/** Play a scenario under one ordering and return the replicas after a full merge. */
export const playScenario = (scenario: Scenario, integrate: Integrate): Doc[] => {
  const agents = Object.keys(scenario.edits).sort()
  const docs = agents.map((agent) => new Doc(agent, { integrate }))
  // The base text comes from the first replica so every replica shares its IDs.
  if (scenario.base !== '') {
    docs[0]!.insert(0, scenario.base)
    for (const d of docs.slice(1)) d.mergeFrom(docs[0]!)
  }
  for (const d of docs) {
    for (const e of scenario.edits[d.agent]!) {
      if (e.t === 'ins') d.insert(e.pos, e.text)
      else d.delete(e.pos, e.count)
    }
  }
  for (const a of docs) for (const b of docs) if (a !== b) a.mergeFrom(b)
  return docs
}

/** The merged text of a scenario under one ordering. Throws if replicas disagree. */
export const scenarioText = (scenario: Scenario, integrate: Integrate): string => {
  const texts = playScenario(scenario, integrate).map((d) => d.text())
  if (texts.some((t) => t !== texts[0])) throw new Error(`scenario ${scenario.name} did not converge: ${texts.join(' / ')}`)
  return texts[0]!
}
