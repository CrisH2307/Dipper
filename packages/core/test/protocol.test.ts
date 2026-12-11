import { describe, expect, it } from 'vitest'
import { Doc, PROTOCOL_VERSION, ProtocolError, decode, encode, isValidDocName } from '../src/index.ts'
import type { ErrorCode, Message } from '../src/index.ts'

const base = { v: PROTOCOL_VERSION, algorithm: 'fuguemax' } as const

const codeOf = (raw: string): ErrorCode | 'ok' => {
  try {
    decode(raw)
    return 'ok'
  } catch (e) {
    if (e instanceof ProtocolError) return e.code
    throw e
  }
}

describe('protocol', () => {
  it('round-trips every message kind', () => {
    const d = new Doc('ann')
    const ops = [...d.insert(0, 'hi'), ...d.delete(0, 1)]
    const messages: Message[] = [
      { ...base, t: 'hello', doc: 'notes', agent: 'ann', version: { ann: 3 } },
      { ...base, t: 'welcome', doc: 'notes', version: { ann: 3, bob: 1 }, ops },
      { ...base, t: 'ops', ops },
      { ...base, t: 'ack', version: { ann: 3 } },
      { ...base, t: 'error', code: 'algorithm-mismatch', message: 'this document uses rga' },
    ]
    for (const m of messages) expect(decode(encode(m))).toEqual(m)
  })

  it('rejects frames that are not JSON objects', () => {
    expect(codeOf('nope')).toBe('bad-message')
    expect(codeOf('[]')).toBe('bad-message')
    expect(codeOf('null')).toBe('bad-message')
    expect(codeOf('3')).toBe('bad-message')
  })

  it('rejects another protocol version before looking at anything else', () => {
    expect(codeOf(JSON.stringify({ v: PROTOCOL_VERSION + 1, t: 'whatever' }))).toBe('unsupported-version')
    expect(codeOf(JSON.stringify({ t: 'ops', algorithm: 'rga', ops: [] }))).toBe('unsupported-version')
  })

  it('requires the algorithm tag on every message', () => {
    expect(codeOf(JSON.stringify({ v: PROTOCOL_VERSION, t: 'ops', ops: [] }))).toBe('bad-message')
    expect(codeOf(JSON.stringify({ ...base, algorithm: '', t: 'ops', ops: [] }))).toBe('bad-message')
  })

  it('rejects malformed fields', () => {
    const bad: unknown[] = [
      { ...base, t: 'hello', doc: 'has space', agent: 'ann', version: {} },
      { ...base, t: 'hello', doc: 'notes', agent: 'a:b', version: {} },
      { ...base, t: 'hello', doc: 'notes', agent: 'ann', version: { ann: -1 } },
      { ...base, t: 'hello', doc: 'notes', agent: 'ann', version: [] },
      { ...base, t: 'welcome', doc: 'notes', version: {}, ops: 'x' },
      { ...base, t: 'ops', ops: [{ kind: 'ins' }] },
      { ...base, t: 'ops' },
      { ...base, t: 'ack', version: { ann: 1.5 } },
      { ...base, t: 'error', code: 1, message: 'x' },
      { ...base, t: 'unknown' },
      { ...base },
    ]
    for (const m of bad) expect(codeOf(JSON.stringify(m)), JSON.stringify(m)).toBe('bad-message')
  })

  it('accepts only short, plain document names', () => {
    expect(isValidDocName('notes-2026_a')).toBe(true)
    for (const name of ['', 'a/b', '../x', 'a b', 'x'.repeat(65), 7, null]) expect(isValidDocName(name)).toBe(false)
  })

  it('carries a snapshot in a welcome and rejects a broken one', () => {
    const d = new Doc('ann')
    d.insert(0, 'hi')
    const welcome = { ...base, t: 'welcome', doc: 'notes', version: d.version(), ops: [], snapshot: d.snapshot() }
    expect(decode(JSON.stringify(welcome))).toEqual(welcome)
    expect(codeOf(JSON.stringify({ ...welcome, snapshot: { ...d.snapshot(), format: 0 } }))).toBe('bad-message')
    expect(codeOf(JSON.stringify({ ...welcome, snapshot: null }))).toBe('bad-message')
  })

  it('carries presence with a caret or with null for leaving', () => {
    const here = { ...base, t: 'presence', agent: 'ann', state: { head: { agent: 'bob', seq: 3 }, anchor: null } }
    expect(decode(JSON.stringify(here))).toEqual(here)
    expect(codeOf(JSON.stringify({ ...here, state: null }))).toBe('ok')
    expect(codeOf(JSON.stringify({ ...here, agent: '' }))).toBe('bad-message')
    expect(codeOf(JSON.stringify({ ...here, state: { head: 1, anchor: null } }))).toBe('bad-message')
    expect(codeOf(JSON.stringify({ ...base, t: 'presence', agent: 'ann' }))).toBe('bad-message')
  })
})
