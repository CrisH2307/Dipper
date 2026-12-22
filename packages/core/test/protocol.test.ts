import { describe, expect, it } from 'vitest'
import { Doc, MAX_TITLE_LENGTH, PROTOCOL_VERSION, ProtocolError, cleanTitle, decode, encode, isValidDocName } from '../src/index.ts'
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
      { ...base, t: 'welcome', doc: 'notes', version: { ann: 3, bob: 1 }, ops, meta: { title: 'Kế hoạch' } },
      { ...base, t: 'welcome', doc: 'notes', version: {}, ops: [], meta: { title: null } },
      { ...base, t: 'meta', title: 'Notes for Monday' },
      { ...base, t: 'delete' },
      { ...base, t: 'ping' },
      { ...base, t: 'pong' },
      { ...base, t: 'error', code: 'gone', message: 'document notes was deleted' },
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
      { ...base, t: 'welcome', doc: 'notes', version: {}, ops: 'x', meta: { title: null } },
      { ...base, t: 'welcome', doc: 'notes', version: {}, ops: [] },
      { ...base, t: 'welcome', doc: 'notes', version: {}, ops: [], meta: {} },
      { ...base, t: 'welcome', doc: 'notes', version: {}, ops: [], meta: { title: '' } },
      { ...base, t: 'welcome', doc: 'notes', version: {}, ops: [], meta: { title: ' padded ' } },
      { ...base, t: 'meta' },
      { ...base, t: 'meta', title: 7 },
      { ...base, t: 'meta', title: '' },
      { ...base, t: 'meta', title: '   ' },
      { ...base, t: 'meta', title: 'two\nlines' },
      { ...base, t: 'meta', title: 'x'.repeat(MAX_TITLE_LENGTH + 1) },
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
    const welcome = { ...base, t: 'welcome', doc: 'notes', version: d.version(), ops: [], meta: { title: null }, snapshot: d.snapshot() }
    expect(decode(JSON.stringify(welcome))).toEqual(welcome)
    expect(codeOf(JSON.stringify({ ...welcome, snapshot: { ...d.snapshot(), format: 0 } }))).toBe('bad-message')
    expect(codeOf(JSON.stringify({ ...welcome, snapshot: null }))).toBe('bad-message')
  })

  it('tells a client to start over only in a welcome that carries the snapshot to start from', () => {
    const d = new Doc('ann')
    d.insert(0, 'hi')
    const welcome = { ...base, t: 'welcome', doc: 'notes', version: d.version(), ops: [], meta: { title: null }, snapshot: d.snapshot(), startOver: true }
    expect(decode(JSON.stringify(welcome))).toEqual(welcome)
    const { snapshot: _snapshot, ...bare } = welcome
    expect(codeOf(JSON.stringify(bare))).toBe('bad-message')
    // Absent means no. Any other value is not a message this protocol has.
    for (const startOver of [false, null, 1, 'yes']) expect(codeOf(JSON.stringify({ ...welcome, startOver })), String(startOver)).toBe('bad-message')
  })

  it('carries presence with a caret or with null for leaving', () => {
    const here = { ...base, t: 'presence', agent: 'ann', state: { head: { agent: 'bob', seq: 3 }, anchor: null } }
    expect(decode(JSON.stringify(here))).toEqual(here)
    expect(codeOf(JSON.stringify({ ...here, state: null }))).toBe('ok')
    expect(codeOf(JSON.stringify({ ...here, agent: '' }))).toBe('bad-message')
    expect(codeOf(JSON.stringify({ ...here, state: { head: 1, anchor: null } }))).toBe('bad-message')
    expect(codeOf(JSON.stringify({ ...base, t: 'presence', agent: 'ann' }))).toBe('bad-message')
  })

  it('takes a title in any language, trims it, and counts characters, not bytes', () => {
    expect(cleanTitle('Notes')).toBe('Notes')
    expect(cleanTitle('  Kế hoạch tuần này \t')).toBe('Kế hoạch tuần này')
    expect(cleanTitle('会議のメモ')).toBe('会議のメモ')
    expect(cleanTitle('x'.repeat(MAX_TITLE_LENGTH))).toBe('x'.repeat(MAX_TITLE_LENGTH))
    // 200 characters that each take two UTF-16 units still fit.
    expect(cleanTitle('\u{1F600}'.repeat(MAX_TITLE_LENGTH))).toBe('\u{1F600}'.repeat(MAX_TITLE_LENGTH))
    expect(cleanTitle('\u{1F600}'.repeat(MAX_TITLE_LENGTH + 1))).toBeNull()
    expect(cleanTitle(` ${'x'.repeat(MAX_TITLE_LENGTH)} `)).toBe('x'.repeat(MAX_TITLE_LENGTH))
  })

  it('refuses a title that is empty, too long, not text, or more than one line', () => {
    for (const bad of ['', '   ', '\n', 'x'.repeat(MAX_TITLE_LENGTH + 1), 'a\nb', 'a\rb', 'a\u2028b', 'a\u2029b', 'a\u0085b', 'a\u000Bb', 'a\u000Cb', 7, null, undefined, ['a']]) {
      expect(cleanTitle(bad), JSON.stringify(bad)).toBeNull()
    }
  })

  it('reads a meta message with a title that is not trimmed yet, and leaves the trimming to the relay', () => {
    const meta = { ...base, t: 'meta', title: '  Plan  ' }
    expect(decode(JSON.stringify(meta))).toEqual(meta)
  })
})
