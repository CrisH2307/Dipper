import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { MAX_TOKEN_LENGTH } from '@dipper/core'
import { MIN_KEY_LENGTH, accessWith, assertKey, checkToken, makeToken } from '../src/auth.ts'

const KEY = 'k'.repeat(MIN_KEY_LENGTH)
const OTHER_KEY = 'x'.repeat(MIN_KEY_LENGTH)
/** A fixed "now", in milliseconds, and an end one hour after it, in seconds as a token carries it. */
const NOW = 1_800_000_000_000
const IN_AN_HOUR = NOW / 1000 + 3600

const b64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64url')
/** A token over any payload text, signed with the right key: what only the holder of the key can make. */
const signed = (payloadText: string, key = KEY): string => {
  const payload = b64(payloadText)
  return `${payload}.${createHmac('sha256', key).update(payload).digest('base64url')}`
}

describe('a token: which document, which role, until when', () => {
  it('passes for its document until it runs out, and says its role', () => {
    for (const role of ['read', 'write', 'owner'] as const) {
      const token = makeToken(KEY, { doc: 'notes', role, exp: IN_AN_HOUR })
      expect(checkToken(KEY, token, 'notes', NOW)).toEqual({ role })
    }
  })

  it('is two parts of letters, digits, "-" and "_", so it fits in a link as it is', () => {
    const token = makeToken(KEY, { doc: 'notes', role: 'write', exp: IN_AN_HOUR })
    expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/)
    expect(token.length).toBeLessThan(MAX_TOKEN_LENGTH)
    // The first part can be read by anyone. It holds what the link is for and nothing of the key.
    expect(JSON.parse(Buffer.from(token.split('.')[0]!, 'base64url').toString('utf8'))).toEqual({ doc: 'notes', role: 'write', exp: IN_AN_HOUR })
    expect(token).not.toContain(KEY)
  })

  it('is refused for another document', () => {
    const token = makeToken(KEY, { doc: 'notes', role: 'owner', exp: IN_AN_HOUR })
    expect(checkToken(KEY, token, 'diary', NOW)).toEqual({ refused: 'invalid' })
    expect(checkToken(KEY, token, 'notes2', NOW)).toEqual({ refused: 'invalid' })
  })

  it('is refused from the second it runs out, and says that it ran out', () => {
    const token = makeToken(KEY, { doc: 'notes', role: 'write', exp: IN_AN_HOUR })
    expect(checkToken(KEY, token, 'notes', IN_AN_HOUR * 1000 - 1)).toEqual({ role: 'write' })
    expect(checkToken(KEY, token, 'notes', IN_AN_HOUR * 1000)).toEqual({ refused: 'expired' })
    expect(checkToken(KEY, token, 'notes', IN_AN_HOUR * 1000 + 86_400_000)).toEqual({ refused: 'expired' })
  })

  it('is refused when its first part was changed, for example to a stronger role', () => {
    const [, signature] = makeToken(KEY, { doc: 'notes', role: 'read', exp: IN_AN_HOUR }).split('.')
    const stronger = b64(JSON.stringify({ doc: 'notes', role: 'owner', exp: IN_AN_HOUR }))
    expect(checkToken(KEY, `${stronger}.${signature}`, 'notes', NOW)).toEqual({ refused: 'invalid' })
    const later = b64(JSON.stringify({ doc: 'notes', role: 'read', exp: IN_AN_HOUR + 1 }))
    expect(checkToken(KEY, `${later}.${signature}`, 'notes', NOW)).toEqual({ refused: 'invalid' })
  })

  it('is refused when its signature was changed, cut or made with another key', () => {
    const token = makeToken(KEY, { doc: 'notes', role: 'write', exp: IN_AN_HOUR })
    const [payload, signature] = token.split('.') as [string, string]
    const flipped = signature.startsWith('A') ? `B${signature.slice(1)}` : `A${signature.slice(1)}`
    expect(checkToken(KEY, `${payload}.${flipped}`, 'notes', NOW)).toEqual({ refused: 'invalid' })
    expect(checkToken(KEY, `${payload}.${signature.slice(0, -1)}`, 'notes', NOW)).toEqual({ refused: 'invalid' })
    expect(checkToken(KEY, `${payload}.${signature}A`, 'notes', NOW)).toEqual({ refused: 'invalid' })
    expect(checkToken(KEY, `${payload}.`, 'notes', NOW)).toEqual({ refused: 'invalid' })
    expect(checkToken(KEY, makeToken(OTHER_KEY, { doc: 'notes', role: 'write', exp: IN_AN_HOUR }), 'notes', NOW)).toEqual({ refused: 'invalid' })
    expect(checkToken(OTHER_KEY, token, 'notes', NOW)).toEqual({ refused: 'invalid' })
  })

  it('is taken in one written form only, though other texts stand for the same bytes', () => {
    const token = makeToken(KEY, { doc: 'notes', role: 'write', exp: IN_AN_HOUR })
    const [payload, signature] = token.split('.') as [string, string]
    // 43 letters hold 258 bits and a signature has 256: the last letter has two bits that mean nothing.
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
    const last = letters.indexOf(signature.at(-1)!)
    expect(last % 4).toBe(0)
    const twin = signature.slice(0, -1) + letters[last + 1]
    expect(Buffer.from(twin, 'base64url').equals(Buffer.from(signature, 'base64url'))).toBe(true)
    expect(checkToken(KEY, `${payload}.${twin}`, 'notes', NOW)).toEqual({ refused: 'invalid' })
    // Letters Node skips when it reads base64.
    expect(checkToken(KEY, `${payload}.${signature}=`, 'notes', NOW)).toEqual({ refused: 'invalid' })
    expect(checkToken(KEY, `${payload}.${signature.slice(0, 5)} ${signature.slice(5)}`, 'notes', NOW)).toEqual({ refused: 'invalid' })
    // The same for the first part, even with a signature that is right for exactly that text.
    const claim = JSON.stringify({ doc: 'notes', role: 'write', exp: IN_AN_HOUR })
    for (const odd of [` ${b64(claim)}`, `${b64(claim)}=`, `${b64(claim).slice(0, 4)}\n${b64(claim).slice(4)}`]) {
      const forged = `${odd}.${createHmac('sha256', KEY).update(odd).digest('base64url')}`
      expect(checkToken(KEY, forged, 'notes', NOW), JSON.stringify(odd)).toEqual({ refused: 'invalid' })
    }
  })

  it('is refused when it is longer than a hello may carry, even when all of it is signed', () => {
    const long = signed(JSON.stringify({ doc: 'notes', role: 'write', exp: IN_AN_HOUR }) + ' '.repeat(MAX_TOKEN_LENGTH))
    expect(long.length).toBeGreaterThan(MAX_TOKEN_LENGTH)
    expect(checkToken(KEY, long, 'notes', NOW)).toEqual({ refused: 'invalid' })
    // The same claim with a little padding is a good token: only the length was wrong.
    expect(checkToken(KEY, signed(JSON.stringify({ doc: 'notes', role: 'write', exp: IN_AN_HOUR }) + '   '), 'notes', NOW)).toEqual({ role: 'write' })
  })

  it('is refused when it is not two parts of the right letters', () => {
    const token = makeToken(KEY, { doc: 'notes', role: 'write', exp: IN_AN_HOUR })
    for (const bad of ['', '.', 'abc', `${token}.x`, `.${token}`, `${token} `, ` ${token}`, token.replace('.', '+'), token.replace('.', '..'), `${token}=`, 'a.b', '\u0000.\u0000']) {
      expect(checkToken(KEY, bad, 'notes', NOW), JSON.stringify(bad)).toEqual({ refused: 'invalid' })
    }
    expect(checkToken(KEY, `${'a'.repeat(MAX_TOKEN_LENGTH)}.b`, 'notes', NOW)).toEqual({ refused: 'invalid' })
  })

  it('is refused when its signed first part does not say a document, a role and an end', () => {
    const exp = IN_AN_HOUR
    const bad = [
      'not json',
      '[]',
      'null',
      '"notes"',
      JSON.stringify({ role: 'write', exp }),
      JSON.stringify({ doc: 'notes', exp }),
      JSON.stringify({ doc: 'notes', role: 'write' }),
      JSON.stringify({ doc: 'notes', role: 'admin', exp }),
      JSON.stringify({ doc: 'notes', role: 'Write', exp }),
      JSON.stringify({ doc: 'notes', role: 'write', exp: String(exp) }),
      JSON.stringify({ doc: 'notes', role: 'write', exp: exp + 0.5 }),
      JSON.stringify({ doc: 'notes', role: 'write', exp: -1 }),
      JSON.stringify({ doc: 'notes', role: 'write', exp: null }),
      JSON.stringify({ doc: ['notes'], role: 'write', exp }),
      JSON.stringify({ doc: 'not a name', role: 'write', exp }),
    ]
    for (const payload of bad) expect(checkToken(KEY, signed(payload), 'notes', NOW), payload).toEqual({ refused: 'invalid' })
    // The same helper with a good payload passes, so the cases above fail for their payload alone.
    expect(checkToken(KEY, signed(JSON.stringify({ doc: 'notes', role: 'write', exp })), 'notes', NOW)).toEqual({ role: 'write' })
  })

  it('says a hello without a token lacks one', () => {
    expect(checkToken(KEY, undefined, 'notes', NOW)).toEqual({ refused: 'missing' })
  })

  it('is not made for a wrong document name, role or end', () => {
    expect(() => makeToken(KEY, { doc: 'not a name', role: 'write', exp: IN_AN_HOUR })).toThrow(/document/)
    expect(() => makeToken(KEY, { doc: 'notes', role: 'admin' as 'write', exp: IN_AN_HOUR })).toThrow(/role/)
    expect(() => makeToken(KEY, { doc: 'notes', role: 'write', exp: 1.5 })).toThrow(/whole number/)
    expect(() => makeToken(KEY, { doc: 'notes', role: 'write', exp: -5 })).toThrow(/whole number/)
  })
})

describe('the key', () => {
  it('must be long enough to be hard to guess', () => {
    expect(() => assertKey(KEY)).not.toThrow()
    expect(() => assertKey('k'.repeat(MIN_KEY_LENGTH - 1))).toThrow(new RegExp(`at least ${MIN_KEY_LENGTH}`))
    expect(() => assertKey('')).toThrow()
    expect(() => makeToken('short', { doc: 'notes', role: 'write', exp: IN_AN_HOUR })).toThrow(/at least/)
    expect(() => accessWith('short', () => NOW)).toThrow(/at least/)
  })

  it('never shows in an error about it', () => {
    const secret = 'secret-but-short'
    try {
      assertKey(secret)
      throw new Error('did not throw')
    } catch (e) {
      expect(String(e)).not.toContain(secret)
    }
  })
})

describe('the check a relay is given', () => {
  it('reads the clock at every check', () => {
    let now = NOW
    const access = accessWith(KEY, () => now)
    const token = makeToken(KEY, { doc: 'notes', role: 'read', exp: IN_AN_HOUR })
    expect(access('notes', token)).toEqual({ role: 'read' })
    expect(access('notes', undefined)).toEqual({ refused: 'missing' })
    expect(access('diary', token)).toEqual({ refused: 'invalid' })
    now = IN_AN_HOUR * 1000
    expect(access('notes', token)).toEqual({ refused: 'expired' })
  })
})
