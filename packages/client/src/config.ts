import { MAX_TOKEN_LENGTH, isValidDocName } from '@dipper/core'
import type { EditorKind } from './editor.ts'
import { defaultOrdering, orderings } from './orderings.ts'
import type { Ordering } from './orderings.ts'

/** What the editor page reads from its address. */
export interface PageConfig {
  readonly docName: string
  readonly ordering: Ordering
  readonly relayUrl: string
  readonly editor: EditorKind
  /** The key of the link the page was opened from, or null when its address carries none. */
  readonly token: string | null
}

/** What `readConfig` needs to know of the page's address besides its query. `location` fits. */
export interface PageAddress {
  readonly protocol: string
  readonly hostname: string
  readonly host?: string
  readonly hash?: string
}

export type ConfigResult =
  | { readonly ok: true; readonly config: PageConfig }
  | { readonly ok: false; readonly problems: readonly string[] }

export const RELAY_PORT = 8787

/**
 * Where the relay is when the address names none. A port number: next to the
 * page, on a port of its own, as under `npm run dev`. `OWN_ORIGIN`: on the
 * page's own address at `/ws`, because the relay served the page.
 */
export const OWN_ORIGIN = 'own-origin'
export type DefaultRelay = number | typeof OWN_ORIGIN

/** The path of the WebSocket on a relay that also serves the page. The relay's `WS_PATH` is the same text. */
export const RELAY_PATH = '/ws'

/**
 * An address with no `?doc=` names no document: the page then shows the start
 * page, the list of documents opened on this device, and not an editor.
 */
export const isStartPage = (search: string): boolean => !new URLSearchParams(search).has('doc')

/** The address of the start page that goes with `href`: the same page with no document named. */
export const startAddress = (href: string): string => {
  const start = new URL(href)
  start.search = ''
  start.hash = ''
  return start.href
}

/**
 * The key a link carries, from the part of the address after `#`: `#t=...`.
 * Null when there is none. The fragment and not the query, because a browser
 * never sends the fragment to a server: the key stays out of the logs of the
 * relay and of every proxy in front of it, and out of the `Referer` header.
 */
export const tokenOf = (hash: string): string | null => new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash).get('t')

/**
 * Read `?doc=`, `?algorithm=`, `?relay=`, `?editor=` and the key in `#t=`. A value that is
 * present but wrong is reported, not replaced by the default: opening the
 * wrong document or the wrong ordering without noticing is worse than an
 * error message.
 *
 * `defaultRelay` is where the relay is when the address names none. Under
 * `npm run dev` it is a port next to the pages, and another one than 8787
 * when that was taken. The built page gets `OWN_ORIGIN`: the relay that
 * served it also takes its socket, so a deployed Dipper is one address with
 * nothing to set.
 *
 * `allowed` is the orderings this page may run. The product build passes the
 * default alone: a second ordering is there to study, not to ship.
 */
export const readConfig = (
  search: string,
  page: PageAddress,
  defaultRelay: DefaultRelay = RELAY_PORT,
  allowed: readonly Ordering[] = orderings,
): ConfigResult => {
  const params = new URLSearchParams(search)
  const problems: string[] = []

  // No default name: an address without `?doc=` is the start page (`isStartPage`), and the editor never guesses.
  const docName = params.get('doc') ?? ''
  if (!isValidDocName(docName)) problems.push(`"${docName}" is not a document name. Use 1 to 64 letters, digits, "_" or "-".`)

  const algorithm = params.get('algorithm')
  const ordering = algorithm === null ? defaultOrdering : allowed.find((o) => o.id === algorithm)
  if (ordering === undefined) problems.push(`"${algorithm}" is not an ordering. Use ${allowed.map((o) => `"${o.id}"`).join(' or ')}.`)

  const editorParam = params.get('editor') ?? 'codemirror'
  if (editorParam !== 'codemirror' && editorParam !== 'textarea') problems.push(`"${editorParam}" is not an editor. Use "codemirror" or "textarea".`)

  let relayUrl = defaultRelayUrl(page, defaultRelay)
  const relay = params.get('relay')
  if (relay !== null) {
    if (isWebSocketUrl(relay)) relayUrl = relay
    else problems.push(`"${relay}" is not a relay address. Use one like "${relayUrl}".`)
  }

  const token = tokenOf(page.hash ?? '')
  // The relay would refuse such a hello as malformed, which tells the reader nothing. The key itself is not repeated.
  if (token !== null && (token.length === 0 || token.length > MAX_TOKEN_LENGTH))
    problems.push('The key in this link (the part after "#t=") is empty or too long. Check that the whole link was copied.')

  if (problems.length > 0 || ordering === undefined) return { ok: false, problems }
  return { ok: true, config: { docName, ordering, relayUrl, editor: editorParam as EditorKind, token } }
}

const defaultRelayUrl = (page: PageAddress, defaultRelay: DefaultRelay): string => {
  // A secure page may only open secure sockets.
  const scheme = page.protocol === 'https:' ? 'wss' : 'ws'
  // `host` is the name with the port: the page and the socket are one server. A page opened as a file has none.
  if (defaultRelay === OWN_ORIGIN && page.host !== undefined && page.host !== '') return `${scheme}://${page.host}${RELAY_PATH}`
  // The relay runs next to the dev server, so the page's host name is the best guess.
  return `${scheme}://${page.hostname || 'localhost'}:${defaultRelay === OWN_ORIGIN ? RELAY_PORT : defaultRelay}`
}

const isWebSocketUrl = (value: string): boolean => {
  try {
    const { protocol } = new URL(value)
    return protocol === 'ws:' || protocol === 'wss:'
  } catch {
    return false
  }
}

/**
 * A fresh replica ID: 48 random bits as 12 hex digits. Every page load gets
 * a new one. Two tabs that shared an ID would both mint `(agent, seq)` pairs
 * from 0, and the same ID would then name two different ops. An ID kept in
 * `sessionStorage` would not prevent that: a page opened from another page
 * starts with a copy of the opener's `sessionStorage` (MDN, "Window:
 * sessionStorage property").
 *
 * `crypto.getRandomValues` and not `crypto.randomUUID`: MDN lists the second
 * as available only in secure contexts (HTTPS), and the demo may be opened
 * over plain HTTP from another machine on the network.
 */
export const newReplicaId = (fill: (bytes: Uint8Array) => void = (bytes) => crypto.getRandomValues(bytes)): string => {
  const bytes = new Uint8Array(6)
  fill(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}
