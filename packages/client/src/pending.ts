import type { Doc } from '@dipper/core'

export interface PendingWatch {
  /** Read the count now and show it if it changed. */
  refresh(): void
  stop(): void
}

/**
 * Keep the shown count of unacknowledged local ops right.
 *
 * The sync client counts from inside the document's change callback, and the
 * document calls its listeners before it has counted the op it reports. So
 * the number the client reports after a local edit is one short, and after
 * the first edit it reports nothing. Reading the count again once the edit
 * has finished gives the real number. Still correct if that order changes.
 */
export const watchPending = (
  doc: Doc,
  read: () => number,
  show: (count: number) => void,
  defer: (fn: () => void) => void = queueMicrotask,
): PendingWatch => {
  let shown: number | null = null
  let queued = false
  let stopped = false
  const refresh = (): void => {
    queued = false
    if (stopped) return
    const count = read()
    if (count === shown) return
    shown = count
    show(count)
  }
  const stopListening = doc.onChange((change) => {
    // One read per tick is enough: a paste is many ops in one call.
    if (!change.local || queued) return
    queued = true
    defer(refresh)
  })
  return {
    refresh,
    stop: () => {
      stopped = true
      stopListening()
    },
  }
}
