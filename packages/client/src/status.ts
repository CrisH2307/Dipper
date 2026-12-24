import type { Role } from '@dipper/core'
import type { SyncStatus } from './sync.ts'

/** The words shown for each connection state. */
export const STATUS_TEXT: Readonly<Record<SyncStatus, string>> = {
  idle: 'Not connected',
  connecting: 'Connecting',
  syncing: 'Syncing',
  live: 'Live',
  offline: 'Offline',
  refused: 'Refused',
  gone: 'Deleted',
}

/** The status while a large document arrives in parts. */
export const loadingText = (done: number, of: number): string => `${STATUS_TEXT.syncing}, loading ${done} of ${of}`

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
  // The relay runs with a key, and this page's link has none, an old one or a wrong one. The relay's three
  // wordings are told apart by their words, so a reworded answer falls back to the relay's own text below.
  if (detail?.startsWith('forbidden: ')) {
    const said = detail.slice('forbidden: '.length)
    if (said.includes('only with a link')) return 'This document opens only from a link that carries a key. Ask the person who shared it for a link.'
    if (said.includes('ran out')) return 'This link ran out. Ask the person who shared it for a new one.'
    if (said.includes('not valid')) return 'The key in this link is not valid for this document. Check that the whole link was copied, or ask for a new one.'
    return `The relay refused: ${said}.`
  }
  // A page left open across an update of Dipper. It must not retry forever: the answer would not change.
  if (detail?.startsWith('unsupported-version')) return `${why} This page and the relay are from different versions of Dipper. Reload the page to get the current one.`
  return why
}

/**
 * What to tell a person about the role their link gives. Only a reader is
 * told: someone who can do what the page offers needs no notice. `kept` is
 * the number of edits made here earlier that a reader's link may not send.
 */
export const roleText = (role: Role | undefined, kept = 0): string | null => {
  if (role !== 'read') return null
  const what = 'Your link can read this document. It cannot change it.'
  if (kept === 0) return what
  return `${what} ${kept} ${kept === 1 ? 'edit' : 'edits'} made here earlier ${kept === 1 ? 'was' : 'were'} not sent and ${kept === 1 ? 'stays' : 'stay'} in this browser.`
}

/**
 * Shown in a tab whose document was deleted, by this tab or by anyone else.
 * `pending` is the number of edits made here that never reached the relay.
 */
export const goneText = (pending: number): string => {
  const what = 'This document was deleted. Nobody can open it now.'
  if (pending === 0) return what
  return `${what} ${pending} ${pending === 1 ? 'edit' : 'edits'} made here had not reached the relay. ${pending === 1 ? 'It is' : 'They are'} kept in this browser, and ${pending === 1 ? 'is' : 'are'} sent if the document is restored.`
}

/**
 * The question asked before a delete. It names the title and the ID, so a
 * person does not delete the wrong document: many can be called "Untitled".
 */
export const deleteConfirmText = (title: string | null, id: string): string =>
  `Delete "${title ?? 'Untitled'}" (${id}) for everyone?\n\nNobody will be able to open it after this, on any device. It cannot be brought back from this page.`

/** Shown when Delete was pressed but the connection was down by the time the question was answered. */
export const deleteNotSentText = 'Not deleted: this page is not connected to the relay right now. Try again when the status says Live.'

export const slowConnectText = (relayUrl: string): string =>
  `No answer from the relay at ${relayUrl} yet. Still trying. "npm run dev" starts the relay and this page together.`

/** The line above the editor that says who else has this document open. */
export const peopleText = (count: number): string =>
  count === 0 ? 'Nobody else has this document open.' : count === 1 ? '1 other tab has this document open:' : `${count} other tabs have this document open:`

/** Shown when edits from an earlier visit were found in the browser's storage. */
export const restoredText = (count: number): string =>
  `${count} ${count === 1 ? 'edit' : 'edits'} from an earlier visit had not reached the relay. ${count === 1 ? 'It is' : 'They are'} being sent now.`

/** Shown with no answer from the relay, while the text on the page is the copy that an earlier visit left. */
export const copyText = (mayWrite: boolean): string =>
  `No connection yet. This is the text from your last visit${mayWrite ? '. You can go on writing: your edits are kept in this browser and sent when the connection is back.' : ', and it may have changed since.'}`

/** Shown when the browser did not promise to keep this site's storage. */
export const storageText = 'This browser may clear what Dipper keeps here, such as edits that were not sent yet. What the relay has is safe.'

/** The empty list in an app on an iPhone's Home Screen, which does not share Safari's list. */
export const homeScreenEmptyText =
  'No documents opened in this app yet. It does not share the list in Safari. To add a document, open its link in Safari, tap Share, then Add to Home Screen.'

/** Shown when the relay came back without text that it had before, so this page cannot send or receive. */
export const lostText =
  'The relay lacks text that this page shows, so nothing is sent or received. Copy what you want to keep before you close or reload this page: after that it opens what the relay has.'
