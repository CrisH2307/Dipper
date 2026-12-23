import { describe, expect, it } from 'vitest'
import { Doc, MAX_OPS_PER_FRAME, MAX_TITLE_LENGTH, MAX_TOKEN_LENGTH, PROTOCOL_VERSION, ProtocolError, ROLES, assertOpShape, cleanTitle, decode, encode, isValidDocName, mayDelete, mayEdit } from '../src/index.ts'
import type { ErrorCode, Message } from '../src/index.ts'
import { histories } from './histories.ts'

/** The handshake: `hello` and `welcome` name the algorithm. */
const base = { v: PROTOCOL_VERSION, algorithm: 'fuguemax' } as const
/** Every other frame. */
const plain = { v: PROTOCOL_VERSION } as const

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
      { ...plain, t: 'meta', title: 'Notes for Monday' },
      { ...plain, t: 'delete' },
      { ...plain, t: 'ping' },
      { ...plain, t: 'pong' },
      { ...plain, t: 'error', code: 'gone', message: 'document notes was deleted' },
      { ...plain, t: 'ops', ops },
      { ...plain, t: 'ack', version: { ann: 3 } },
      { ...plain, t: 'error', code: 'algorithm-mismatch', message: 'this document uses rga' },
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

  it('requires the algorithm in hello and welcome, and takes it in no other frame', () => {
    const hello = { t: 'hello', doc: 'notes', agent: 'ann', version: {} }
    const welcome = { t: 'welcome', doc: 'notes', version: {}, ops: [], meta: { title: null } }
    for (const handshake of [hello, welcome]) {
      expect(codeOf(JSON.stringify({ ...base, ...handshake }))).toBe('ok')
      expect(codeOf(JSON.stringify({ ...plain, ...handshake }))).toBe('bad-message')
      expect(codeOf(JSON.stringify({ ...base, algorithm: '', ...handshake }))).toBe('bad-message')
    }
    const later: object[] = [
      { t: 'ops', ops: [] },
      { t: 'ack', version: {} },
      { t: 'error', code: 'gap', message: 'x' },
      { t: 'presence', agent: 'ann', state: null },
      { t: 'meta', title: 'Plan' },
      { t: 'delete' },
      { t: 'ping' },
      { t: 'pong' },
    ]
    for (const frame of later) {
      expect(codeOf(JSON.stringify({ ...plain, ...frame })), JSON.stringify(frame)).toBe('ok')
      expect(codeOf(JSON.stringify({ ...base, ...frame })), JSON.stringify(frame)).toBe('bad-message')
    }
  })

  it('leaves the algorithm out of every frame but the handshake when it writes one', () => {
    const d = new Doc('ann')
    const tagged: Message[] = [
      { ...base, t: 'ops', ops: d.insert(0, 'a') },
      { ...base, t: 'ack', version: { ann: 1 } },
      { ...base, t: 'ping' },
      { ...base, t: 'error', code: 'gap', message: 'x' },
    ]
    for (const m of tagged) {
      expect(encode(m)).not.toContain('algorithm')
      expect(decode(encode(m))).not.toHaveProperty('algorithm')
    }
    expect(JSON.parse(encode({ ...base, t: 'hello', doc: 'notes', agent: 'ann', version: {} }))).toMatchObject({ algorithm: 'fuguemax' })
    expect(JSON.parse(encode({ ...base, t: 'welcome', doc: 'notes', version: {}, ops: [], meta: { title: null } }))).toMatchObject({ algorithm: 'fuguemax' })
  })

  it('sends ops as runs: a typed word is one run on the wire and comes back as its ops', () => {
    const d = new Doc('ann')
    const ops = d.insert(0, 'hello')
    const raw = encode({ ...plain, t: 'ops', ops })
    expect(raw).toBe(`{"v":${PROTOCOL_VERSION},"t":"ops","ops":[{"a":"ann","s":0,"l":1,"i":0,"p":[],"t":"hello","ol":null}]}`)
    expect(decode(raw)).toEqual({ ...plain, t: 'ops', ops })
    const more = [...d.insert(5, '!'), ...d.delete(2, 2)]
    const welcome = encode({ ...base, t: 'welcome', doc: 'notes', version: {}, ops: [...ops, ...more], meta: { title: null } })
    expect((JSON.parse(welcome) as { ops: unknown[] }).ops).toEqual([
      { a: 'ann', s: 0, l: 1, i: 0, p: [], t: 'hello!', ol: null },
      { a: 'ann', s: 6, l: 7, i: 2, d: 2, n: 2 },
    ])
    expect(decode(welcome)).toMatchObject({ ops: [...ops, ...more] })
  })

  it('carries the ops of random histories unchanged, in ops frames and in a welcome', () => {
    for (let seed = 1; seed <= 60; seed++) {
      for (const ops of histories(seed)) {
        expect(decode(encode({ ...plain, t: 'ops', ops }))).toEqual({ ...plain, t: 'ops', ops })
        const welcome: Message = { ...base, t: 'welcome', doc: 'notes', version: {}, ops, meta: { title: null } }
        expect(decode(encode(welcome))).toEqual(welcome)
      }
    }
  })

  it('hands back only ops that are well formed, for every run it accepts', () => {
    for (let seed = 1; seed <= 60; seed++) {
      for (const ops of histories(seed)) {
        const message = decode(encode({ ...plain, t: 'ops', ops }))
        if (message.t === 'ops') for (const op of message.ops) expect(() => assertOpShape(op)).not.toThrow()
      }
    }
    // Half of a character pair is an op a document can make. It travels alone.
    const half = decode(`{"v":${PROTOCOL_VERSION},"t":"ops","ops":[{"a":"ann","s":0,"l":1,"i":0,"p":[],"t":"\\ud83d","ol":null}]}`)
    expect(half).toMatchObject({ ops: [{ kind: 'ins', content: '\ud83d' }] })
  })

  it('rejects a frame whose runs are malformed, and says so for the frame', () => {
    const run = { a: 'ann', s: 3, l: 4, i: 0, t: 'abc' }
    const bad: unknown[] = [
      [{ ...run, t: '' }],
      [{ ...run, d: 1 }],
      [{ ...run, o: 'sheet' }],
      [run, { ...run, s: -1 }],
      [{ kind: 'ins', id: { agent: 'ann', seq: 0 }, parents: [], lamport: 1, pos: 0, content: 'a', originLeft: null, originRight: null }],
      [null],
      'runs',
    ]
    for (const ops of bad) {
      expect(codeOf(JSON.stringify({ ...plain, t: 'ops', ops })), JSON.stringify(ops)).toBe('bad-message')
      expect(codeOf(JSON.stringify({ ...base, t: 'welcome', doc: 'notes', version: {}, ops, meta: { title: null } })), JSON.stringify(ops)).toBe('bad-message')
    }
  })

  it('reads at most the number of ops it is told to, counted before any op is made', () => {
    const d = new Doc('ann')
    const raw = encode({ ...plain, t: 'ops', ops: d.insert(0, 'x'.repeat(100)) })
    expect(decode(raw, 100)).toMatchObject({ t: 'ops' })
    expect(() => decode(raw, 99)).toThrow(ProtocolError)
    // A few bytes that stand for a million deletes are turned away, not unpacked.
    const huge = JSON.stringify({ ...plain, t: 'ops', ops: [{ a: 'ann', s: 5, l: 6, i: 0, d: ['bob', 0], n: 1_000_000 }] })
    expect(() => decode(huge, MAX_OPS_PER_FRAME)).toThrow(ProtocolError)
    const two = JSON.stringify({ ...plain, t: 'ops', ops: [{ a: 'ann', s: 5, l: 6, i: 0, d: ['bob', 0], n: 60 }, { a: 'ann', s: 65, l: 66, i: 0, d: ['bob', 60], n: 60 }] })
    expect(decode(two, 120)).toMatchObject({ t: 'ops' })
    expect(() => decode(two, 119)).toThrow(ProtocolError)
    expect(MAX_OPS_PER_FRAME).toBeGreaterThanOrEqual(500)
  })

  it('is version 9: a number is never used for two forms', () => {
    expect(PROTOCOL_VERSION).toBe(9)
  })

  it('carries a token in a hello, as text of a sane length or not at all', () => {
    const hello = { ...base, t: 'hello', doc: 'notes', agent: 'ann', version: {} }
    // Any text will do here. A real token is made and checked by the relay (`packages/server/src/auth.ts`).
    const token = 'first-part.second-part'
    expect(decode(JSON.stringify({ ...hello, token }))).toEqual({ ...hello, token })
    expect(decode(encode({ ...base, t: 'hello', doc: 'notes', agent: 'ann', version: {}, token }))).toEqual({ ...hello, token })
    // Without one the field is not there at all.
    expect(decode(JSON.stringify(hello))).not.toHaveProperty('token')
    expect(codeOf(JSON.stringify({ ...hello, token: 'x'.repeat(MAX_TOKEN_LENGTH) }))).toBe('ok')
    for (const bad of ['', 'x'.repeat(MAX_TOKEN_LENGTH + 1), 7, null, ['a.b'], { t: 'a.b' }]) {
      expect(codeOf(JSON.stringify({ ...hello, token: bad })), JSON.stringify(bad)).toBe('bad-message')
    }
    // What a token means is not the protocol's business: any text of the right length passes here.
    expect(codeOf(JSON.stringify({ ...hello, token: 'not a token at all' }))).toBe('ok')
  })

  it('says a role in a welcome, one of three or none', () => {
    const welcome = { ...base, t: 'welcome', doc: 'notes', version: {}, ops: [], meta: { title: null } }
    for (const role of ROLES) expect(decode(JSON.stringify({ ...welcome, role }))).toEqual({ ...welcome, role })
    expect(ROLES).toEqual(['read', 'write', 'owner'])
    expect(decode(JSON.stringify(welcome))).not.toHaveProperty('role')
    for (const bad of ['admin', 'Read', '', 1, null, ['read']]) {
      expect(codeOf(JSON.stringify({ ...welcome, role: bad })), JSON.stringify(bad)).toBe('bad-message')
    }
  })

  it('knows what each role may do', () => {
    expect(ROLES.filter(mayEdit)).toEqual(['write', 'owner'])
    expect(ROLES.filter(mayDelete)).toEqual(['owner'])
    // No role named: a relay with no check, where everyone may do everything.
    expect(mayEdit(undefined)).toBe(true)
    expect(mayDelete(undefined)).toBe(true)
  })

  it('carries the error forbidden', () => {
    const error: Message = { ...plain, t: 'error', code: 'forbidden', message: 'this document opens only with a link that carries a key' }
    expect(decode(encode(error))).toEqual(error)
  })

  it('refuses a frame of the version before, whatever it holds', () => {
    const old = { v: PROTOCOL_VERSION - 1, algorithm: 'fuguemax', t: 'ops', ops: [] }
    expect(codeOf(JSON.stringify(old))).toBe('unsupported-version')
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
      { ...plain, t: 'meta' },
      { ...plain, t: 'meta', title: 7 },
      { ...plain, t: 'meta', title: '' },
      { ...plain, t: 'meta', title: '   ' },
      { ...plain, t: 'meta', title: 'two\nlines' },
      { ...plain, t: 'meta', title: 'x'.repeat(MAX_TITLE_LENGTH + 1) },
      { ...plain, t: 'ops', ops: [{ kind: 'ins' }] },
      { ...plain, t: 'ops' },
      { ...plain, t: 'ack', version: { ann: 1.5 } },
      { ...plain, t: 'error', code: 1, message: 'x' },
      { ...plain, t: 'unknown' },
      { ...plain },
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

  it('says how many parts follow only in a welcome whose snapshot has no runs', () => {
    const d = new Doc('ann')
    d.insert(0, 'hi')
    const head = { ...d.snapshot(), runs: [] }
    const welcome = { ...base, t: 'welcome', doc: 'notes', version: d.version(), ops: [], meta: { title: null }, snapshot: head, parts: 3 }
    expect(decode(JSON.stringify(welcome))).toEqual(welcome)
    expect(decode(JSON.stringify({ ...welcome, startOver: true }))).toEqual({ ...welcome, startOver: true })
    expect(codeOf(JSON.stringify({ ...welcome, parts: 1 }))).toBe('ok')
    // With the runs in the welcome there is nothing left to send in parts.
    expect(codeOf(JSON.stringify({ ...welcome, snapshot: d.snapshot() }))).toBe('bad-message')
    const { snapshot: _snapshot, ...bare } = welcome
    expect(codeOf(JSON.stringify(bare))).toBe('bad-message')
    for (const parts of [0, -1, 1.5, '3', null, true]) expect(codeOf(JSON.stringify({ ...welcome, parts })), String(parts)).toBe('bad-message')
  })

  it('carries a part of a snapshot with its place in the row, and leaves the check of the runs to the load', () => {
    const d = new Doc('ann')
    d.insert(0, 'hi')
    const part = { ...plain, t: 'welcome-part', index: 0, runs: d.snapshot().runs }
    expect(decode(JSON.stringify(part))).toEqual(part)
    expect(codeOf(JSON.stringify({ ...part, index: 7 }))).toBe('ok')
    for (const index of [-1, 0.5, '0', null]) expect(codeOf(JSON.stringify({ ...part, index })), String(index)).toBe('bad-message')
    for (const runs of [[], null, 'runs', { 0: 'x' }]) expect(codeOf(JSON.stringify({ ...part, runs })), JSON.stringify(runs)).toBe('bad-message')
    const { index: _index, ...noIndex } = part
    expect(codeOf(JSON.stringify(noIndex))).toBe('bad-message')
    // Like every frame but the handshake, it names no algorithm.
    expect(codeOf(JSON.stringify({ ...part, algorithm: 'fuguemax' }))).toBe('bad-message')
    // A run of the wrong shape passes here. `Doc.beginLoad` refuses it when it is loaded.
    expect(codeOf(JSON.stringify({ ...part, runs: [{ agent: 'ann' }] }))).toBe('ok')
  })

  it('carries presence with a caret or with null for leaving', () => {
    const here = { ...plain, t: 'presence', agent: 'ann', state: { head: { agent: 'bob', seq: 3 }, anchor: null } }
    expect(decode(JSON.stringify(here))).toEqual(here)
    expect(codeOf(JSON.stringify({ ...here, state: null }))).toBe('ok')
    expect(codeOf(JSON.stringify({ ...here, agent: '' }))).toBe('bad-message')
    expect(codeOf(JSON.stringify({ ...here, state: { head: 1, anchor: null } }))).toBe('bad-message')
    expect(codeOf(JSON.stringify({ ...plain, t: 'presence', agent: 'ann' }))).toBe('bad-message')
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
    const meta = { ...plain, t: 'meta', title: '  Plan  ' }
    expect(decode(JSON.stringify(meta))).toEqual(meta)
  })
})
