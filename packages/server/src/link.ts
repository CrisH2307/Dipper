import { randomBytes } from 'node:crypto'
import { ROLES, isValidDocName } from '@dipper/core'
import type { Role } from '@dipper/core'
import { makeToken } from './auth.ts'

/** How long a link is good for when the command names no number of days. */
export const DEFAULT_DAYS = 30
/** Ten years. A larger number is a typo, not a wish. */
const MAX_DAYS = 3650
const DAY_MS = 86_400_000
/** Where the relay serves the page when nobody said otherwise: this machine, the relay's default port. */
const DEFAULT_BASE = 'http://localhost:8787'

/**
 * A new document ID, of the same form the page makes for "New document":
 * 16 characters from `a` to `z` and `2` to `7`, which is 80 random bits.
 * 32 letters divide 256 evenly, so every letter is equally likely.
 */
export const newDocId = (): string => {
  const letters = 'abcdefghijklmnopqrstuvwxyz234567'
  let id = ''
  for (const byte of randomBytes(16)) id += letters[byte % letters.length]
  return id
}

export interface LinkRequest {
  readonly key: string
  /** The address the page is served at, for example `https://dipper.example.com`. */
  readonly base: string
  readonly doc: string
  readonly role: Role
  readonly days: number
  /** Milliseconds since 1970. */
  readonly now: number
}

export interface Link {
  readonly link: string
  readonly doc: string
  readonly role: Role
  /** When the link stops working, in milliseconds since 1970. */
  readonly expires: number
}

/**
 * The link that opens `doc` with `role` for `days` days.
 *
 * The document is named in the query, as every Dipper address names it. The
 * token goes in the fragment (`#t=`): a browser never sends the fragment to
 * a server, so the token reaches the relay only inside the hello and is in
 * no log of a proxy. It does stay in the history of the browser that opened
 * the link.
 */
export const linkFor = (request: LinkRequest): Link => {
  let url: URL
  try {
    url = new URL(request.base)
  } catch {
    throw new RangeError(`"${request.base}" is not the address of a page. Use one like https://dipper.example.com`)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new RangeError(`"${request.base}" is not the address of a page. Use one like https://dipper.example.com`)
  if (!Number.isInteger(request.days) || request.days < 1 || request.days > MAX_DAYS) throw new RangeError(`days must be a whole number from 1 to ${MAX_DAYS}`)
  const expires = request.now + request.days * DAY_MS
  // `makeToken` checks the key, the name and the role.
  const token = makeToken(request.key, { doc: request.doc, role: request.role, exp: Math.floor(expires / 1000) })
  url.search = `?doc=${request.doc}`
  url.hash = `#t=${token}`
  return { link: url.href, doc: request.doc, role: request.role, expires }
}

export type LinkArgs = { readonly ok: true; readonly doc: string; readonly role: Role; readonly days: number; readonly base: string } | { readonly ok: false; readonly problem: string }

/**
 * Read the arguments of `scripts/make-link.mjs`. The key is not among them:
 * an argument shows in the list of running programs and stays in the shell's
 * history, so the key comes from the environment alone.
 */
export const readLinkArgs = (argv: readonly string[], env: { readonly DIPPER_BASE?: string | undefined }): LinkArgs => {
  const docs: string[] = []
  let role: string = 'write'
  let days: string = String(DEFAULT_DAYS)
  let base = env.DIPPER_BASE || DEFAULT_BASE
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--new') {
      docs.push(newDocId())
    } else if (arg === '--role' || arg === '--days' || arg === '--base') {
      const value = argv[++i]
      if (value === undefined) return { ok: false, problem: `${arg} needs a value after it` }
      if (arg === '--role') role = value
      else if (arg === '--days') days = value
      else base = value
    } else if (arg.startsWith('--')) {
      return { ok: false, problem: arg === '--key' ? '--key is not taken: put the key in DIPPER_KEY, so it stays out of the history of the shell' : `${arg} is not an option` }
    } else {
      docs.push(arg)
    }
  }
  if (docs.length !== 1) return { ok: false, problem: docs.length === 0 ? 'name the document, or say --new for a new one' : 'name one document, or say --new, not both and not two' }
  const doc = docs[0]!
  if (!isValidDocName(doc)) return { ok: false, problem: `"${doc}" is not a document name. Use 1 to 64 letters, digits, "_" or "-"` }
  if (!ROLES.includes(role as Role)) return { ok: false, problem: `"${role}" is not a role. Use ${ROLES.join(', ')}` }
  const count = Number(days)
  if (!/^\d+$/.test(days) || count < 1 || count > MAX_DAYS) return { ok: false, problem: `days must be a whole number from 1 to ${MAX_DAYS}, got "${days}"` }
  return { ok: true, doc, role: role as Role, days: count, base }
}
