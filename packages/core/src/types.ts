/**
 * Unique operation and character ID. `seq` counts the ops made by one agent,
 * starting at 0 with no gaps, so "is this the next op from this agent" is a
 * single comparison. Ordering data (the Lamport clock) is kept out of the ID
 * so that changing the ordering rule never changes IDs.
 */
export interface Id {
  readonly agent: string
  readonly seq: number
}

/**
 * Version vector: for each agent, how many of its ops have been applied.
 * Equivalently, the next seq expected from that agent.
 */
export type Version = Record<string, number>

/** One character in the sequence. Deleted characters stay as tombstones. */
export interface Item {
  readonly id: Id
  readonly content: string
  /** Item directly to the left when this one was inserted, or null for the start. */
  readonly originLeft: Id | null
  /** Item directly to the right when this one was inserted, or null for the end. */
  readonly originRight: Id | null
  /** Lamport timestamp of the insert. Read only by the RGA ordering. */
  readonly lamport: number
  deleted: boolean
}

interface OpBase {
  readonly id: Id
  /** Frontier of the sender's history when the op was made (causal parents). */
  readonly parents: readonly Id[]
  readonly lamport: number
  /** Index in the visible text at the sender when the op was made. */
  readonly pos: number
}

export interface InsertOp extends OpBase {
  readonly kind: 'ins'
  readonly content: string
  readonly originLeft: Id | null
  readonly originRight: Id | null
}

export interface DeleteOp extends OpBase {
  readonly kind: 'del'
  readonly target: Id
}

export type Op = InsertOp | DeleteOp
