import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { Doc } from '../src/doc.ts'
import type { ItemStore } from '../src/store/types.ts'
import type { Op } from '../src/types.ts'

// Loader and replay for the editing traces in ./traces (format and licence:
// traces/ATTRIBUTION.md and the README of josephg/editing-traces).

/** One edit: at code point `pos`, delete `del` characters, then insert `ins`. */
export type Patch = readonly [pos: number, del: number, ins: string]

/** A trace whose patches apply one after another to an empty document. */
export interface SequentialTrace {
  readonly startContent: string
  readonly endContent: string
  readonly txns: ReadonlyArray<{ readonly patches: readonly Patch[] }>
}

/**
 * A trace of several agents. The positions of a transaction refer to the
 * document made by merging its `parents` (indexes of earlier transactions).
 */
export interface ConcurrentTrace {
  readonly kind: 'concurrent'
  readonly endContent: string
  readonly numAgents: number
  readonly txns: ReadonlyArray<{ readonly parents: readonly number[]; readonly agent: number; readonly patches: readonly Patch[] }>
}

const load = (name: string): unknown =>
  JSON.parse(gunzipSync(readFileSync(new URL(`./traces/${name}.json.gz`, import.meta.url))).toString('utf8'))

export const loadSequentialTrace = (name: string): SequentialTrace => {
  const trace = load(name) as SequentialTrace
  if (trace.startContent !== '' || !Array.isArray(trace.txns)) throw new Error(`${name} is not a sequential trace`)
  return trace
}

export const loadConcurrentTrace = (name: string): ConcurrentTrace => {
  const trace = load(name) as ConcurrentTrace
  if (trace.kind !== 'concurrent' || !Array.isArray(trace.txns)) throw new Error(`${name} is not a concurrent trace`)
  return trace
}

/** Apply patches to a document as local edits: the delete first, then the insert, as `Array.splice` does. Returns the ops made. */
export const applyPatches = (doc: Doc, patches: readonly Patch[]): Op[] => {
  const made: Op[] = []
  for (const [pos, del, ins] of patches) {
    if (del > 0) made.push(...doc.delete(pos, del))
    if (ins !== '') made.push(...doc.insert(pos, ins))
  }
  return made
}

/**
 * Replay the first `txns` transactions of a sequential trace as local edits.
 * The ops made are in `doc.allOps()`.
 */
export const replayLocal = (doc: Doc, trace: SequentialTrace, txns = trace.txns.length): void => {
  for (let i = 0; i < txns; i++) applyPatches(doc, trace.txns[i]!.patches)
}

/**
 * Replay a concurrent trace with one document per agent. Before an agent's
 * transaction, its document receives exactly the other agents' transactions
 * that the transaction's parents have seen. That is sound when every agent's
 * own transactions are in order and its view of the others only grows, which
 * is checked here for every transaction.
 */
export const replayConcurrent = (trace: ConcurrentTrace, store: () => ItemStore): Doc => {
  const agents = Array.from({ length: trace.numAgents }, (_, a) => a)
  const docs = agents.map((a) => new Doc(`agent${a}`, { store }))
  // made[a][k]: ops of the k-th transaction of agent a. seen[a][b]: how many
  // transactions of b the document of a holds.
  const made: Op[][][] = agents.map(() => [])
  const seen = agents.map(() => agents.map(() => 0))
  const sync = (a: number, upTo: readonly number[], why: string): void => {
    for (const b of agents) {
      if (b === a) {
        if (upTo[b] !== made[a]!.length) throw new Error(`${why}: agent ${a} did not see all of its own edits`)
        continue
      }
      if (upTo[b]! < seen[a]![b]!) throw new Error(`${why}: agent ${a} would have to forget edits of agent ${b}`)
      for (let k = seen[a]![b]!; k < upTo[b]!; k++) docs[a]!.applyAll(made[b]![k]!)
      seen[a]![b] = upTo[b]!
    }
  }
  // versions[i][b]: how many transactions of b are in the history of transaction i, itself included.
  const versions: number[][] = []
  trace.txns.forEach((txn, i) => {
    const version = agents.map((b) => Math.max(0, ...txn.parents.map((p) => versions[p]![b]!)))
    const a = txn.agent
    sync(a, version, `transaction ${i}`)
    const doc = docs[a]!
    made[a]!.push(applyPatches(doc, txn.patches))
    version[a] = made[a]!.length
    versions.push(version)
  })
  const all = agents.map((b) => made[b]!.length)
  for (const a of agents) sync(a, all, 'final merge')
  for (const doc of docs) if (doc.text() !== trace.endContent) throw new Error(`${doc.agent} does not end with the trace's endContent`)
  return docs[0]!
}
