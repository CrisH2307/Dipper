import { createHmac, timingSafeEqual } from 'node:crypto'
import { MAX_TOKEN_LENGTH, ROLES, isValidDocName } from '@dipper/core'
import type { Role } from '@dipper/core'
import type { Access, AccessVerdict } from './relay.ts'

/**
 * Links that carry a key. A token says which document, which role and until
 * when, and is signed with a key only the relay's owner holds. The relay
 * keeps no list of tokens: it checks the signature, so there is no database.
 *
 *   token   = payload "." signature
 *   payload = base64url(JSON {doc, role, exp})    exp: seconds since 1970
 *   signature = base64url(HMAC-SHA256(key, payload))
 *
 * The signature is over the payload text as sent, so nothing has to be put
 * back into one exact form before it is checked. What this cannot do: take
 * back one link. Every link made with a key is good until it runs out or
 * the key is changed, and a new key ends all of them at once.
 */
export interface Claim {
  readonly doc: string
  readonly role: Role
  /** When the token runs out, in whole seconds since 1970. */
  readonly exp: number
}

/**
 * Shortest key taken, in characters. A key is guessed offline, against any
 * one link, so its length is the whole defence. 32 random characters from
 * `openssl rand -base64 32` hold far more than anyone can try.
 */
export const MIN_KEY_LENGTH = 32

/** Throws when `key` is too short. The text never holds the key. */
export const assertKey = (key: string): void => {
  if (typeof key !== 'string' || key.length < MIN_KEY_LENGTH) throw new RangeError(`the key must be at least ${MIN_KEY_LENGTH} characters long`)
}

const sign = (key: string, payload: string): Buffer => createHmac('sha256', key).update(payload).digest()

const BASE64URL = /^[A-Za-z0-9_-]+$/

/** Make a token. For the script that prints links, and for tests. */
export const makeToken = (key: string, claim: Claim): string => {
  assertKey(key)
  if (!isValidDocName(claim.doc)) throw new RangeError(`"${String(claim.doc)}" is not a document name`)
  if (!ROLES.includes(claim.role)) throw new RangeError(`"${String(claim.role)}" is not a role. Use ${ROLES.join(', ')}`)
  if (!Number.isInteger(claim.exp) || claim.exp < 0) throw new RangeError('the end of a token must be a whole number of seconds since 1970')
  const payload = Buffer.from(JSON.stringify({ doc: claim.doc, role: claim.role, exp: claim.exp }), 'utf8').toString('base64url')
  return `${payload}.${sign(key, payload).toString('base64url')}`
}

/**
 * Judge the token of a hello for `doc` at the time `nowMs`.
 *
 * The signature is checked first, and the payload is read only after it
 * passed: nothing a stranger wrote is parsed. `timingSafeEqual` compares in
 * the same time wherever the first wrong byte is, so the time an answer
 * takes tells nothing about the right signature.
 *
 * A token that ran out is reported as such. Its signature was right, so this
 * tells a stranger nothing, and it tells a friend to ask for a new link.
 */
export const checkToken = (key: string, token: string | undefined, doc: string, nowMs: number): AccessVerdict => {
  if (token === undefined) return { refused: 'missing' }
  if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) return { refused: 'invalid' }
  const parts = token.split('.')
  if (parts.length !== 2) return { refused: 'invalid' }
  const [payload, signature] = parts as [string, string]
  // Only the one form `makeToken` writes is taken. Node reads base64 loosely: it skips letters it does not know,
  // and two texts can stand for the same bytes. So the payload must be of the right letters, and the signature
  // must be exactly the text its own bytes are written as.
  if (!BASE64URL.test(payload)) return { refused: 'invalid' }
  const given = Buffer.from(signature, 'base64url')
  if (given.toString('base64url') !== signature) return { refused: 'invalid' }
  const right = sign(key, payload)
  // `timingSafeEqual` throws on unequal lengths. The length of the right one is no secret: it is always 32 bytes.
  if (given.length !== right.length || !timingSafeEqual(given, right)) return { refused: 'invalid' }
  let claim: Partial<Record<keyof Claim, unknown>> | null
  try {
    claim = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as typeof claim
  } catch {
    return { refused: 'invalid' }
  }
  // JSON for null is the one value that has no fields to ask for.
  if (claim === null) return { refused: 'invalid' }
  const { role, exp } = claim
  // `doc` is the name of the hello, which the protocol has checked. A claim for anything else, of any type, differs from it.
  if (claim.doc !== doc || !ROLES.includes(role as Role) || !Number.isInteger(exp) || (exp as number) < 0) return { refused: 'invalid' }
  if (nowMs >= (exp as number) * 1000) return { refused: 'expired' }
  return { role: role as Role }
}

/** The check a relay is given: `checkToken` with the key and a clock. The key is checked once, here. */
export const accessWith = (key: string, now: () => number): Access => {
  assertKey(key)
  return (doc, token) => checkToken(key, token, doc, now())
}
