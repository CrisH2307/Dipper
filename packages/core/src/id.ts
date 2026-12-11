import type { Id, Version } from './types.ts'

/** Stable string key for maps and sets. Agents may not contain the separator. */
export const idKey = (id: Id): string => `${id.agent}:${id.seq}`

export const idEquals = (a: Id | null, b: Id | null): boolean =>
  a === b || (a !== null && b !== null && a.agent === b.agent && a.seq === b.seq)

export const isValidAgent = (agent: unknown): agent is string =>
  typeof agent === 'string' && agent.length > 0 && !agent.includes(':')

/**
 * Next seq expected from `agent` according to `version`. A vector parsed from
 * JSON is a plain object, so only its own keys count: an agent may be named
 * `constructor`, and a plain lookup would then return an inherited function.
 */
export const nextSeq = (version: Version, agent: string): number => (Object.hasOwn(version, agent) ? (version[agent] ?? 0) : 0)
