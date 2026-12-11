import type { SyncStatus } from './sync.ts'

/** The words shown for each connection state. */
export const STATUS_TEXT: Readonly<Record<SyncStatus, string>> = {
  idle: 'Not connected',
  connecting: 'Connecting',
  syncing: 'Syncing',
  live: 'Live',
  offline: 'Offline',
  refused: 'Refused',
}

export const pendingText = (count: number): string =>
  count === 0 ? 'Every local op is acknowledged by the relay.' : `${count} local ${count === 1 ? 'op' : 'ops'} not acknowledged yet.`

/** Why the relay refused, with what to do about it when the reason is a known one. */
export const refusalText = (detail: string | undefined): string => {
  const why = `The relay refused this replica: ${detail ?? 'no reason given'}.`
  // Both wordings come from the sync client: the error code, or its own check of the algorithm tag.
  if (detail !== undefined && /algorithm-mismatch|orders with/.test(detail)) {
    return `${why} The document on the relay uses another ordering, and replicas that order differently would not converge. Open it with the same "algorithm" as the other tabs, or choose another "doc" name.`
  }
  if (detail?.startsWith('agent-in-use')) return `${why} Reload the page to get a new replica ID.`
  return why
}

export const slowConnectText = (relayUrl: string): string =>
  `No answer from the relay at ${relayUrl} yet. Still trying. "npm run dev" starts the relay and this page together.`

/** The line above the editor that says who else has this document open. */
export const peopleText = (count: number): string =>
  count === 0 ? 'Nobody else has this document open.' : count === 1 ? '1 other tab has this document open:' : `${count} other tabs have this document open:`

/** Shown when edits from an earlier visit were found in the browser's storage. */
export const restoredText = (count: number): string =>
  `${count} ${count === 1 ? 'edit' : 'edits'} from an earlier visit had not reached the relay. ${count === 1 ? 'It is' : 'They are'} being sent now.`
