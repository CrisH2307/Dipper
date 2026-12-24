import { describe, expect, it } from 'vitest'
import { failureOf, lineFor, logTo } from '../src/log.ts'
import type { LogEvent } from '../src/log.ts'

const AT = Date.UTC(2026, 11, 23, 19, 30, 5, 120)
const read = (event: LogEvent): Record<string, unknown> => JSON.parse(lineFor(AT, event)) as Record<string, unknown>

describe('a log line', () => {
  it('is one line of JSON that starts with the time and the event', () => {
    const line = lineFor(AT, { event: 'join', doc: 'notes', room: 2, role: 'write' })
    expect(line).not.toContain('\n')
    expect(line).toBe('{"time":"2026-12-23T19:30:05.120Z","event":"join","doc":"notes","room":2,"role":"write"}')
  })

  it('holds the name of the document and how many are in it, for a join and for a leave', () => {
    expect(read({ event: 'join', doc: 'notes', room: 1, role: null })).toEqual({ time: '2026-12-23T19:30:05.120Z', event: 'join', doc: 'notes', room: 1, role: null })
    expect(read({ event: 'leave', doc: 'notes', room: 0 })).toEqual({ time: '2026-12-23T19:30:05.120Z', event: 'leave', doc: 'notes', room: 0 })
  })

  it('holds the code of a refusal, and the document when one was named', () => {
    const time = '2026-12-23T19:30:05.120Z'
    expect(read({ event: 'refused', step: 'message', code: 'forbidden', doc: 'notes' })).toEqual({ time, event: 'refused', step: 'message', code: 'forbidden', doc: 'notes' })
    expect(read({ event: 'refused', step: 'message', code: 'bad-message', doc: null })).toEqual({ time, event: 'refused', step: 'message', code: 'bad-message', doc: null })
    expect(read({ event: 'refused', step: 'connect', code: 'relay-full', doc: null, sockets: 200 })).toEqual({ time, event: 'refused', step: 'connect', code: 'relay-full', doc: null, sockets: 200 })
    expect(read({ event: 'refused', step: 'connect', code: 'wrong-path', doc: null, sockets: 0 })).toEqual({ time, event: 'refused', step: 'connect', code: 'wrong-path', doc: null, sockets: 0 })
  })

  it('holds what a delete closed', () => {
    expect(read({ event: 'delete', doc: 'notes', room: 3 })).toEqual({ time: '2026-12-23T19:30:05.120Z', event: 'delete', doc: 'notes', room: 3 })
  })

  it('holds how the relay was started, and says only whether there is a key', () => {
    const line = lineFor(AT, {
      event: 'start',
      host: '127.0.0.1',
      port: 8787,
      page: true,
      data: '/Users/someone/dipper-data',
      key: true,
      public: true,
      origins: ['https://mac.example.ts.net'],
      limits: { maxSockets: 200, maxSocketsPerAddress: 0, messagesPerSecond: 50, messageBurst: 200, maxWaitingBytes: 134217728, trustProxyHeader: null },
    })
    expect(JSON.parse(line)).toEqual({
      time: '2026-12-23T19:30:05.120Z',
      event: 'start',
      host: '127.0.0.1',
      port: 8787,
      page: true,
      data: '/Users/someone/dipper-data',
      key: true,
      public: true,
      origins: ['https://mac.example.ts.net'],
      limits: { maxSockets: 200, maxSocketsPerAddress: 0, messagesPerSecond: 50, messageBurst: 200, maxWaitingBytes: 134217728, trustProxyHeader: null },
    })
  })

  it('has a line for the stop', () => {
    expect(read({ event: 'stop' })).toEqual({ time: '2026-12-23T19:30:05.120Z', event: 'stop' })
  })
})

describe('what a log line never holds', () => {
  it('leaves out a document name that is not one, so text can never ride in that field', () => {
    expect(read({ event: 'join', doc: 'the first line of my diary', room: 1, role: null }).doc).toBeNull()
    expect(read({ event: 'leave', doc: '', room: 0 }).doc).toBeNull()
    expect(read({ event: 'delete', doc: 'a/b', room: 0 }).doc).toBeNull()
    expect(read({ event: 'refused', step: 'message', code: 'gone', doc: 'x'.repeat(65) }).doc).toBeNull()
    expect(read({ event: 'failure', what: 'store', doc: 'two words', error: new Error('x') }).doc).toBeNull()
  })

  it('writes "other" for a code or a role that is not a short plain word', () => {
    expect(read({ event: 'refused', step: 'message', code: 'she said: hello there', doc: null }).code).toBe('other')
    expect(read({ event: 'refused', step: 'message', code: '', doc: null }).code).toBe('other')
    expect(read({ event: 'refused', step: 'message', code: 'x'.repeat(41), doc: null }).code).toBe('other')
    expect(read({ event: 'refused', step: 'message', code: 'bad-message', doc: null }).code).toBe('bad-message')
    expect(read({ event: 'join', doc: 'notes', room: 1, role: 'owner of {everything}' }).role).toBe('other')
  })

  it('writes -1 for a count that is not a whole number from 0 up', () => {
    expect(read({ event: 'join', doc: 'notes', room: Number.NaN, role: null }).room).toBe(-1)
    expect(read({ event: 'leave', doc: 'notes', room: -3 }).room).toBe(-1)
    expect(read({ event: 'leave', doc: 'notes', room: 1.5 }).room).toBe(-1)
    expect(read({ event: 'refused', step: 'connect', code: 'relay-full', doc: null, sockets: Number.POSITIVE_INFINITY }).sockets).toBe(-1)
  })

  it('never holds the message of an error, because a message about a broken file can quote the file', () => {
    const quoted = new Error('corrupt log /data/notes.log: line 3: Unexpected token in "my secret diary"')
    const line = lineFor(AT, { event: 'failure', what: 'store', doc: 'notes', error: quoted })
    expect(line).not.toContain('secret')
    expect(line).not.toContain('diary')
    expect(JSON.parse(line)).toEqual({ time: '2026-12-23T19:30:05.120Z', event: 'failure', what: 'store', doc: 'notes', error: 'Error', code: null })
  })

  it('never holds the message of the cause either', () => {
    const wrapped = new Error('no snapshot of notes was saved', { cause: new TypeError('the text was "hello world"') })
    const line = lineFor(AT, { event: 'failure', what: 'snapshot', doc: 'notes', error: wrapped })
    expect(line).not.toContain('hello world')
    expect(line).not.toContain('saved')
  })
})

describe('what a log line says about a failure', () => {
  it('names the kind of the error', () => {
    expect(failureOf(new RangeError('anything'))).toEqual({ error: 'RangeError', code: null })
    expect(failureOf(new Error('anything'))).toEqual({ error: 'Error', code: null })
  })

  it('names the code of the system, which says a full disk from a missing right', () => {
    const full = Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
    expect(failureOf(full)).toEqual({ error: 'Error', code: 'ENOSPC' })
    const denied = Object.assign(new Error("EACCES: permission denied, open '/data/notes.log'"), { code: 'EACCES' })
    expect(failureOf(denied)).toEqual({ error: 'Error', code: 'EACCES' })
  })

  it('looks at the cause when the error itself has no code', () => {
    const full = Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
    expect(failureOf(new Error('no snapshot of notes was saved', { cause: full }))).toEqual({ error: 'Error', code: 'ENOSPC' })
  })

  it('goes by the code of the error itself when its cause has one too', () => {
    const cause = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
    const outer = Object.assign(new Error('ENOSPC: no space left on device', { cause }), { code: 'ENOSPC' })
    expect(failureOf(outer)).toEqual({ error: 'Error', code: 'ENOSPC' })
  })

  it('takes no code that is not written like a code of the system', () => {
    expect(failureOf(Object.assign(new Error('x'), { code: 'the text was hello' })).code).toBeNull()
    expect(failureOf(Object.assign(new Error('x'), { code: 42 })).code).toBeNull()
    expect(failureOf(Object.assign(new Error('x'), { code: 'enospc' })).code).toBeNull()
  })

  it('takes no name that is not a plain word', () => {
    const odd = new Error('x')
    odd.name = 'my secret diary'
    expect(failureOf(odd).error).toBe('Error')
  })

  it('copes with a thing that is no error at all', () => {
    expect(failureOf('my secret diary')).toEqual({ error: 'unknown', code: null })
    expect(failureOf(null)).toEqual({ error: 'unknown', code: null })
    expect(failureOf(undefined)).toEqual({ error: 'unknown', code: null })
  })
})

describe('the log', () => {
  it('writes one line per event, stamped with the clock it was given', () => {
    const lines: string[] = []
    let now = AT
    const log = logTo((line) => lines.push(line), () => now)
    log({ event: 'join', doc: 'notes', room: 1, role: null })
    now += 1500
    log({ event: 'leave', doc: 'notes', room: 0 })
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[0]!)).toMatchObject({ time: '2026-12-23T19:30:05.120Z', event: 'join' })
    expect(JSON.parse(lines[1]!)).toMatchObject({ time: '2026-12-23T19:30:06.620Z', event: 'leave' })
  })

  it('never throws into the relay when the line cannot be written', () => {
    const log = logTo(() => {
      throw new Error('the terminal is gone')
    }, () => AT)
    expect(() => log({ event: 'stop' })).not.toThrow()
  })
})
