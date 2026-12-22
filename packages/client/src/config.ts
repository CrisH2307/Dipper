import { isValidDocName } from '@dipper/core'
import type { EditorKind } from './editor.ts'
import { defaultOrdering, orderings } from './orderings.ts'
import type { Ordering } from './orderings.ts'

/** What the editor page reads from its address. */
export interface PageConfig {
  readonly docName: string
  readonly ordering: Ordering
  readonly relayUrl: string
  readonly editor: EditorKind
}

export type ConfigResult =
  | { readonly ok: true; readonly config: PageConfig }
  | { readonly ok: false; readonly problems: readonly string[] }

export const RELAY_PORT = 8787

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
 * Read `?doc=`, `?algorithm=`, `?relay=` and `?editor=`. A value that is
 * present but wrong is reported, not replaced by the default: opening the
 * wrong document or the wrong ordering without noticing is worse than an
 * error message.
 *
 * `relayPort` is the port of the relay next to the pages. `npm run dev`
 * names another one when 8787 was taken.
 *
 * `allowed` is the orderings this page may run. The product build passes the
 * default alone: a second ordering is there to study, not to ship.
 */
export const readConfig = (
  search: string,
  page: { readonly protocol: string; readonly hostname: string },
  relayPort: number = RELAY_PORT,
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

  // The relay runs next to the dev server, so the page host is the best guess. A secure page may only open secure sockets.
  let relayUrl = `${page.protocol === 'https:' ? 'wss' : 'ws'}://${page.hostname || 'localhost'}:${relayPort}`
  const relay = params.get('relay')
  if (relay !== null) {
    if (isWebSocketUrl(relay)) relayUrl = relay
    else problems.push(`"${relay}" is not a relay address. Use one like "ws://localhost:${relayPort}".`)
  }

  if (problems.length > 0 || ordering === undefined) return { ok: false, problems }
  return { ok: true, config: { docName, ordering, relayUrl, editor: editorParam as EditorKind } }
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
