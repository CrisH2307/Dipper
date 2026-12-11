import type { Id } from './types.ts'

/** Stable string key for maps and sets. Agents may not contain the separator. */
export const idKey = (id: Id): string => `${id.agent}:${id.seq}`

export const idEquals = (a: Id | null, b: Id | null): boolean =>
  a === b || (a !== null && b !== null && a.agent === b.agent && a.seq === b.seq)

export const isValidAgent = (agent: unknown): agent is string =>
  typeof agent === 'string' && agent.length > 0 && !agent.includes(':')
