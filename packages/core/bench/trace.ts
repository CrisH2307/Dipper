import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import type { Doc } from '../src/doc.ts'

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

/** Apply patches to a document as local edits: the delete first, then the insert, as `Array.splice` does. */
export const applyPatches = (doc: Doc, patches: readonly Patch[]): void => {
  for (const [pos, del, ins] of patches) {
    if (del > 0) doc.delete(pos, del)
    if (ins !== '') doc.insert(pos, ins)
  }
}

/**
 * Replay the first `txns` transactions of a sequential trace as local edits.
 * The ops made are in `doc.allOps()`.
 */
export const replayLocal = (doc: Doc, trace: SequentialTrace, txns = trace.txns.length): void => {
  for (let i = 0; i < txns; i++) applyPatches(doc, trace.txns[i]!.patches)
}
