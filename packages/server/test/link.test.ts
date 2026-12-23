import { describe, expect, it } from 'vitest'
import { isValidDocName } from '@dipper/core'
import { MIN_KEY_LENGTH, checkToken } from '../src/auth.ts'
import { DEFAULT_DAYS, linkFor, newDocId, readLinkArgs } from '../src/link.ts'

const KEY = 'k'.repeat(MIN_KEY_LENGTH)
const NOW = 1_800_000_000_000
const DAY = 86_400_000

/** The token of a link, read the way the page reads it: from the fragment. */
const tokenOf = (link: string): string => new URLSearchParams(new URL(link).hash.slice(1)).get('t') ?? ''

describe('a link that carries a key', () => {
  it('names the document in the query and carries the token in the fragment, which no browser sends to a server', () => {
    const { link, doc, role, expires } = linkFor({ key: KEY, base: 'https://dipper.example.com', doc: 'notes', role: 'read', days: 7, now: NOW })
    const url = new URL(link)
    expect(url.origin).toBe('https://dipper.example.com')
    expect(url.pathname).toBe('/')
    expect(url.search).toBe('?doc=notes')
    expect(url.hash).toMatch(/^#t=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
    expect({ doc, role }).toEqual({ doc: 'notes', role: 'read' })
    expect(expires).toBe(NOW + 7 * DAY)
    // The token is good for that document and role until the day it says, and not after.
    expect(checkToken(KEY, tokenOf(link), 'notes', NOW)).toEqual({ role: 'read' })
    expect(checkToken(KEY, tokenOf(link), 'notes', NOW + 7 * DAY - 1000)).toEqual({ role: 'read' })
    expect(checkToken(KEY, tokenOf(link), 'notes', NOW + 7 * DAY)).toEqual({ refused: 'expired' })
    expect(checkToken(KEY, tokenOf(link), 'diary', NOW)).toEqual({ refused: 'invalid' })
  })

  it('keeps a base that ends in a slash or holds a path, and drops what the base said after it', () => {
    const at = (base: string): string => linkFor({ key: KEY, base, doc: 'notes', role: 'write', days: 1, now: NOW }).link.split('#')[0]!
    expect(at('http://localhost:8787')).toBe('http://localhost:8787/?doc=notes')
    expect(at('http://localhost:8787/')).toBe('http://localhost:8787/?doc=notes')
    expect(at('https://host.example/dipper/')).toBe('https://host.example/dipper/?doc=notes')
    expect(at('https://host.example/?doc=other#t=old')).toBe('https://host.example/?doc=notes')
  })

  it('is not made for a base that is not a web address, a wrong name, a wrong role or days that make no sense', () => {
    const make = (over: object): unknown => linkFor({ key: KEY, base: 'https://dipper.example.com', doc: 'notes', role: 'write', days: 30, now: NOW, ...over })
    expect(() => make({ base: 'dipper.example.com' })).toThrow(/address/)
    expect(() => make({ base: 'ftp://dipper.example.com' })).toThrow(/address/)
    expect(() => make({ base: 'ws://dipper.example.com' })).toThrow(/address/)
    expect(() => make({ doc: 'two words' })).toThrow(/document/)
    expect(() => make({ role: 'admin' })).toThrow(/role/)
    for (const days of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 3651]) expect(() => make({ days }), String(days)).toThrow(/days/)
    expect(() => make({ key: 'short' })).toThrow(/at least/)
  })

  it('makes a new document ID that is a valid name and hard to guess', () => {
    const ids = new Set(Array.from({ length: 500 }, () => newDocId()))
    expect(ids.size).toBe(500)
    for (const id of ids) {
      expect(id).toMatch(/^[a-z2-7]{16}$/)
      expect(isValidDocName(id)).toBe(true)
    }
  })
})

describe('the arguments of the command', () => {
  it('reads a document, a role, days and a base, in any order', () => {
    expect(readLinkArgs(['notes'], {})).toEqual({ ok: true, doc: 'notes', role: 'write', days: DEFAULT_DAYS, base: 'http://localhost:8787' })
    expect(readLinkArgs(['--role', 'read', 'notes', '--days', '7', '--base', 'https://dipper.example.com'], {})).toEqual({
      ok: true,
      doc: 'notes',
      role: 'read',
      days: 7,
      base: 'https://dipper.example.com',
    })
    expect(readLinkArgs(['notes', '--role', 'owner'], {})).toMatchObject({ ok: true, role: 'owner' })
  })

  it('takes the base from DIPPER_BASE when the command names none', () => {
    expect(readLinkArgs(['notes'], { DIPPER_BASE: 'https://mac.example.ts.net' })).toMatchObject({ ok: true, base: 'https://mac.example.ts.net' })
    expect(readLinkArgs(['notes', '--base', 'https://other.example'], { DIPPER_BASE: 'https://mac.example.ts.net' })).toMatchObject({ base: 'https://other.example' })
  })

  it('makes a new ID for --new', () => {
    const args = readLinkArgs(['--new', '--role', 'owner'], {})
    expect(args).toMatchObject({ ok: true, role: 'owner' })
    expect(args.ok && args.doc).toMatch(/^[a-z2-7]{16}$/)
  })

  it('says what is wrong, and never guesses', () => {
    const problem = (argv: string[]): string => {
      const args = readLinkArgs(argv, {})
      return args.ok ? 'ok' : args.problem
    }
    expect(problem([])).toMatch(/document/)
    expect(problem(['a', 'b'])).toMatch(/one document/)
    expect(problem(['notes', '--new'])).toMatch(/one document/)
    expect(problem(['notes', '--role'])).toMatch(/--role needs/)
    expect(problem(['notes', '--role', 'admin'])).toMatch(/role/)
    expect(problem(['notes', '--days', 'soon'])).toMatch(/days/)
    expect(problem(['notes', '--days', '0'])).toMatch(/days/)
    expect(problem(['notes', '--key', 'x'])).toMatch(/--key/)
    expect(problem(['two words'])).toMatch(/document/)
  })
})
