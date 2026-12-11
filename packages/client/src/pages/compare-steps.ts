import { Doc, fugueMaxIntegrate, rgaIntegrate, scenarios } from '@dipper/core'
import type { Integrate, Scenario } from '@dipper/core'

/** One visible character and who typed it: a replica number, or -1 for the shared base text. */
export interface Char {
  readonly ch: string
  readonly author: number
}

export interface CompareStep {
  readonly kind: 'start' | 'edit' | 'merge'
  /** The replica that acts in an `edit` step, else null. */
  readonly replica: number | null
  readonly label: string
}

export interface Column {
  readonly id: string
  readonly label: string
  /** `frames[step][replica]`: that replica's text after the step. */
  readonly frames: readonly (readonly (readonly Char[])[])[]
}

export interface Comparison {
  readonly scenario: Scenario
  readonly agents: readonly string[]
  readonly steps: readonly CompareStep[]
  /** RGA first, then FugueMax: the page reads left to right as before and after. */
  readonly columns: readonly Column[]
}

const COLUMNS: ReadonlyArray<{ id: string; label: string; integrate: Integrate }> = [
  { id: 'rga', label: 'RGA', integrate: rgaIntegrate },
  { id: 'fuguemax', label: 'FugueMax', integrate: fugueMaxIntegrate },
]

export const scenarioKeys = Object.keys(scenarios) as Array<keyof typeof scenarios>
export const DEFAULT_SCENARIO: keyof typeof scenarios = 'a18'

export const displayName = (agent: string): string => agent.charAt(0).toUpperCase() + agent.slice(1)

export const textOf = (chars: readonly Char[]): string => chars.map((c) => c.ch).join('')

/**
 * Play a scenario one edit at a time under both orderings and record every
 * replica's text after each step. The order of work is the one `playScenario`
 * in core uses (replicas by name, base text from the first, each replica's
 * edits, then a full merge), and a test holds the final texts equal to it.
 */
export const compare = (scenario: Scenario): Comparison => {
  const agents = Object.keys(scenario.edits).sort()
  const baseLength = [...scenario.base].length
  const steps: CompareStep[] = [
    { kind: 'start', replica: null, label: scenario.base === '' ? 'Start: every replica is empty.' : `Start: every replica holds "${scenario.base}".` },
  ]
  agents.forEach((agent, replica) => {
    for (const e of scenario.edits[agent]!) {
      const what = e.t === 'ins' ? `inserts "${e.text}" at index ${e.pos}` : `deletes ${e.count} at index ${e.pos}`
      steps.push({ kind: 'edit', replica, label: `${displayName(agent)} ${what}, without seeing the others.` })
    }
  })
  steps.push({ kind: 'merge', replica: null, label: 'Merge: every replica receives the edits of the others.' })

  const columns = COLUMNS.map(({ id, label, integrate }) => {
    const docs = agents.map((agent) => new Doc(agent, { integrate }))
    const snapshot = (): Char[][] =>
      docs.map((d) => {
        const ids = d.visibleIds()
        // One item per code point, so the code points of the text line up with the IDs.
        return [...d.text()].map((ch, i) => {
          const id = ids[i]!
          return { ch, author: id.agent === agents[0] && id.seq < baseLength ? -1 : agents.indexOf(id.agent) }
        })
      })
    if (scenario.base !== '') {
      docs[0]!.insert(0, scenario.base)
      for (const d of docs.slice(1)) d.mergeFrom(docs[0]!)
    }
    const frames = [snapshot()]
    for (const d of docs) {
      for (const e of scenario.edits[d.agent]!) {
        if (e.t === 'ins') d.insert(e.pos, e.text)
        else d.delete(e.pos, e.count)
        frames.push(snapshot())
      }
    }
    for (const a of docs) for (const b of docs) if (a !== b) a.mergeFrom(b)
    frames.push(snapshot())
    return { id, label, frames }
  })
  return { scenario, agents, steps, columns }
}

/** The merged text of a column: what its first replica holds after the last step. */
export const finalChars = (column: Column): readonly Char[] => column.frames[column.frames.length - 1]![0]!

/**
 * True when one person's characters are split up by another's. That is
 * interleaving only when everyone typed at one spot, which holds for every
 * scenario in core today.
 */
export const isMixed = (chars: readonly Char[]): boolean => {
  const closed = new Set<number>()
  let previous: number | null = null
  for (const { author } of chars) {
    if (author === previous) continue
    if (closed.has(author)) return true
    if (previous !== null) closed.add(previous)
    previous = author
  }
  return false
}

/** One line under a column once the merge has happened. */
export const verdictOf = (column: Column): { readonly mixed: boolean; readonly text: string } => {
  const chars = finalChars(column)
  const mixed = isMixed(chars)
  return {
    mixed,
    text: `All replicas hold "${textOf(chars)}". ${mixed ? 'Letters typed by different people are mixed.' : 'What each person typed stays together.'}`,
  }
}

/** Two plain sentences on what the page shows for this scenario. */
export const explain = (comparison: Comparison): string => {
  const names = comparison.agents.map(displayName)
  const who = names.length === 2 ? `${names[0]} and ${names[1]}` : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
  const first = `${who} edit the same spot without seeing each other, then merge, and under each ordering all replicas end with the same text.`
  const [rga, fugue] = comparison.columns.map((column) => ({ label: column.label, text: textOf(finalChars(column)), mixed: isMixed(finalChars(column)) }))
  if (rga === undefined || fugue === undefined) return first
  let second: string
  if (rga.mixed && !fugue.mixed) {
    second = `${rga.label} ends with "${rga.text}", where letters from different people are mixed, while ${fugue.label} ends with "${fugue.text}", where what each person typed stays together.`
  } else if (rga.text === fugue.text) {
    second = `Here both end with "${rga.text}".`
  } else if (!rga.mixed && !fugue.mixed) {
    second = `Here neither mixes the two: ${rga.label} ends with "${rga.text}" and ${fugue.label} with "${fugue.text}", which differ only in who comes first.`
  } else {
    second = `${rga.label} ends with "${rga.text}" and ${fugue.label} with "${fugue.text}".`
  }
  return `${first} ${second}`
}
