import { Doc, fugueMaxIntegrate, rgaIntegrate } from '@dipper/core'
import type { Integrate } from '@dipper/core'
import type { OpLogStore, SavedSnapshot } from './store/types.ts'

/** Take a new snapshot once this many ops were logged after the last one. See docs/DESIGN.md, section M6. */
export const SNAPSHOT_EVERY = 1000

/** The server replays logs and never edits, so its replica name only has to be a valid one. */
const REPLICA = 'relay'

const INTEGRATES: readonly Integrate[] = [rgaIntegrate, fugueMaxIntegrate]

/**
 * A snapshot of the whole log: `previous`, if given, plus the ops logged after
 * it. Returns `previous` itself when nothing was logged since, and null when
 * there is nothing to snapshot or the log uses an ordering rule this build
 * does not know. The relay can still pass such ops along, but it cannot
 * build their document.
 *
 * The document is built here with the same code a client runs, and dropped
 * again: between snapshots the relay holds no document.
 */
export const buildSnapshot = (log: OpLogStore, previous: SavedSnapshot | null): SavedSnapshot | null => {
  const size = log.size
  if (size === 0) return null
  if (previous !== null && previous.seq === size) return previous
  const integrate = INTEGRATES.find((candidate) => candidate.algorithm === log.algorithm)
  if (integrate === undefined) return null

  const replay = (from: SavedSnapshot | null): Doc | null => {
    const doc = new Doc(REPLICA, { integrate })
    if (from !== null) doc.loadSnapshot(from.snapshot)
    doc.applyAll(log.readFrom(from?.seq ?? 0).map((entry) => entry.op))
    // An op still waiting means `from` and the log do not belong together.
    return doc.pendingCount === 0 ? doc : null
  }
  let doc: Doc | null = null
  if (previous !== null) {
    try {
      doc = replay(previous)
    } catch {
      doc = null
    }
  }
  // The log is the truth: a snapshot that does not fit it is rebuilt from the start.
  doc ??= replay(null)
  if (doc === null) throw new Error(`log of ${log.docName} is not in causal order`)
  return { seq: size, snapshot: doc.snapshot() }
}
