import { Doc, fugueMaxIntegrate, rgaIntegrate } from '@dipper/core'
import type { Integrate } from '@dipper/core'
import type { OpLogStore, SavedSnapshot } from './store/types.ts'

/** The shortest stretch of logged ops between two snapshots. See docs/DESIGN.md, section M6. */
export const SNAPSHOT_EVERY = 1000

/**
 * While ops keep arriving, the next snapshot waits until the log has grown by
 * this share of what the last one covers. A snapshot costs time in proportion
 * to the document, so a fixed interval makes a long run of ops cost the
 * square of its length. An interval that grows with the document keeps the
 * total in proportion to the log, the way a growing array doubles.
 */
export const SNAPSHOT_GROWTH = 0.5

/** True when `size` logged ops are enough for a new snapshot after one that covers `covered` of them. */
export const snapshotDue = (size: number, covered: number, every: number): boolean => size - covered >= Math.max(every, covered * SNAPSHOT_GROWTH)

/**
 * After a snapshot could not be built or saved, the next try waits for
 * `every` more logged ops, then twice that, then four times, and so on. This
 * is the highest factor: from the seventh failure in a row on, the wait stays
 * at 64 times `every`.
 */
export const SNAPSHOT_RETRY_CAP = 64

/**
 * How many more ops must be logged before the next try, after `failures`
 * failures in a row (1 or more). Counted in ops and not in seconds, because
 * the relay has no clock: a document nobody types in costs nothing to leave
 * without a snapshot, and one that many type in reaches the next try soon.
 */
export const snapshotRetryWait = (failures: number, every: number): number => every * Math.min(2 ** (failures - 1), SNAPSHOT_RETRY_CAP)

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
