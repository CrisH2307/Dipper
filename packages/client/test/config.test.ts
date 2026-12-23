import { describe, expect, it } from 'vitest'
import { Doc, MAX_TOKEN_LENGTH, isValidAgent } from '@dipper/core'
import { OWN_ORIGIN, isStartPage, newReplicaId, readConfig, startAddress } from '../src/config.ts'
import { defaultOrdering } from '../src/orderings.ts'

const page = { protocol: 'http:', hostname: 'localhost' }

/** `readConfig` on an address that names the document `demo` unless it names one itself: the editor needs a document. */
const read = (search: string, ...rest: Parameters<typeof readConfig> extends [string, ...infer R] ? R : never): ReturnType<typeof readConfig> =>
  readConfig(search.includes('doc=') ? search : search === '' ? '?doc=demo' : `${search}&doc=demo`, ...rest)

describe('page config', () => {
  it('defaults to FugueMax, CodeMirror and the relay on the page host', () => {
    const result = read('', page)
    expect(result).toMatchObject({
      ok: true,
      config: { docName: 'demo', relayUrl: 'ws://localhost:8787', editor: 'codemirror', ordering: { id: 'fuguemax' } },
    })
    // The default must be the library default, or the page and a bare `new Doc` would disagree.
    expect(result.ok && result.config.ordering.id).toBe(new Doc('ann').algorithm)
  })

  it('names no document by itself: an address without one is the start page', () => {
    expect(isStartPage('')).toBe(true)
    expect(isStartPage('?editor=textarea&relay=ws://localhost:9000')).toBe(true)
    expect(isStartPage('?doc=notes')).toBe(false)
    // An empty name is still a name, and a wrong one: the editor reports it, the start page does not hide it.
    expect(isStartPage('?doc=')).toBe(false)
    const none = readConfig('', page)
    expect(none.ok).toBe(false)
    expect(!none.ok && none.problems).toHaveLength(1)
  })

  it('finds the start page that goes with a document address: the same page, no document, no fragment', () => {
    expect(startAddress('http://localhost:5173/?doc=notes&editor=textarea#x')).toBe('http://localhost:5173/')
    expect(startAddress('https://dipper.example/app/index.html?doc=notes')).toBe('https://dipper.example/app/index.html')
    expect(isStartPage(new URL(startAddress('http://localhost:5173/?doc=notes')).search)).toBe(true)
  })

  it('reads every parameter', () => {
    expect(read('?doc=notes_1&algorithm=rga&relay=wss://relay.example:9000/x&editor=textarea', page)).toMatchObject({
      ok: true,
      config: { docName: 'notes_1', relayUrl: 'wss://relay.example:9000/x', editor: 'textarea', ordering: { id: 'rga', label: 'RGA' } },
    })
  })

  it('builds the default relay address from the page', () => {
    expect(read('', { protocol: 'http:', hostname: '192.168.1.20' })).toMatchObject({ config: { relayUrl: 'ws://192.168.1.20:8787' } })
    expect(read('', { protocol: 'https:', hostname: 'dipper.example' })).toMatchObject({ config: { relayUrl: 'wss://dipper.example:8787' } })
    expect(read('', { protocol: 'http:', hostname: '[::1]' })).toMatchObject({ config: { relayUrl: 'ws://[::1]:8787' } })
    expect(read('', { protocol: 'file:', hostname: '' })).toMatchObject({ config: { relayUrl: 'ws://localhost:8787' } })
  })

  it('uses the relay port it is given, unless the address names a relay', () => {
    expect(read('', page, 8788)).toMatchObject({ config: { relayUrl: 'ws://localhost:8788' } })
    expect(read('?relay=ws://localhost:9000', page, 8788)).toMatchObject({ config: { relayUrl: 'ws://localhost:9000' } })
    const bad = read('?relay=nope', page, 8788)
    expect(!bad.ok && bad.problems[0]).toContain('ws://localhost:8788')
  })

  it('finds the relay on the page\'s own address, at /ws, when the page is not the dev server', () => {
    const own = (protocol: string, host: string, search = ''): unknown => read(search, { protocol, hostname: host.replace(/:\d+$/, ''), host }, OWN_ORIGIN)
    expect(own('https:', 'dipper.example.com')).toMatchObject({ ok: true, config: { relayUrl: 'wss://dipper.example.com/ws' } })
    // The port of the page is the port of the relay: they are one server.
    expect(own('http:', 'localhost:8787')).toMatchObject({ config: { relayUrl: 'ws://localhost:8787/ws' } })
    expect(own('https:', 'mac.tailnet.ts.net:8443')).toMatchObject({ config: { relayUrl: 'wss://mac.tailnet.ts.net:8443/ws' } })
    expect(own('http:', '[::1]:8787')).toMatchObject({ config: { relayUrl: 'ws://[::1]:8787/ws' } })
    // An address that names a relay still wins.
    expect(own('https:', 'dipper.example.com', '?relay=wss://other.example/ws')).toMatchObject({ config: { relayUrl: 'wss://other.example/ws' } })
    const bad = own('https:', 'dipper.example.com', '?relay=nope') as { ok: boolean; problems?: string[] }
    expect(bad.ok).toBe(false)
    expect(bad.problems?.[0]).toContain('wss://dipper.example.com/ws')
  })

  it('falls back to the relay port on this machine when a built page has no address of its own', () => {
    // A built page opened as a file has no host to ask.
    expect(read('', { protocol: 'file:', hostname: '', host: '' }, OWN_ORIGIN)).toMatchObject({ config: { relayUrl: 'ws://localhost:8787' } })
    expect(read('', { protocol: 'file:', hostname: '' }, OWN_ORIGIN)).toMatchObject({ config: { relayUrl: 'ws://localhost:8787' } })
  })

  it('keeps the relay on a port of its own for the dev server, whatever the page\'s host says', () => {
    const devPage = { protocol: 'http:', hostname: 'localhost', host: 'localhost:5173' }
    expect(read('', devPage)).toMatchObject({ config: { relayUrl: 'ws://localhost:8787' } })
    expect(read('', devPage, 8788)).toMatchObject({ config: { relayUrl: 'ws://localhost:8788' } })
  })

  it('reads the key of a link from the fragment, and has none when the address carries none', () => {
    const withHash = (hash: string): ReturnType<typeof readConfig> => read('', { ...page, hash })
    expect(withHash('#t=abc.def')).toMatchObject({ ok: true, config: { token: 'abc.def' } })
    expect(withHash('#x=1&t=abc.def')).toMatchObject({ ok: true, config: { token: 'abc.def' } })
    expect(withHash('')).toMatchObject({ ok: true, config: { token: null } })
    expect(withHash('#')).toMatchObject({ ok: true, config: { token: null } })
    expect(withHash('#section')).toMatchObject({ ok: true, config: { token: null } })
    expect(read('', page)).toMatchObject({ ok: true, config: { token: null } })
    // Never from the query: that part of an address is sent to servers and written into their logs.
    expect(read('?t=abc.def', { ...page, hash: '' })).toMatchObject({ ok: true, config: { token: null } })
  })

  it('reports a key that is empty or too long to be one', () => {
    const problems = (hash: string): readonly string[] => {
      const result = read('', { ...page, hash })
      return result.ok ? [] : result.problems
    }
    expect(problems('#t=')).toHaveLength(1)
    expect(problems(`#t=${'x'.repeat(MAX_TOKEN_LENGTH + 1)}`)).toHaveLength(1)
    expect(problems(`#t=${'x'.repeat(MAX_TOKEN_LENGTH)}`)).toHaveLength(0)
    // The message does not repeat the key.
    expect(problems(`#t=${'x'.repeat(MAX_TOKEN_LENGTH + 1)}`)[0]).not.toContain('xxxx')
  })

  it('reports a bad value instead of falling back to the default', () => {
    const bad = (search: string): readonly string[] => {
      const result = read(search, page)
      return result.ok ? [] : result.problems
    }
    expect(bad('?doc=has space')).toHaveLength(1)
    expect(bad('?doc=')).toHaveLength(1)
    expect(bad(`?doc=${'x'.repeat(65)}`)).toHaveLength(1)
    expect(bad('?algorithm=yata')[0]).toContain('"fuguemax" or "rga"')
    expect(bad('?algorithm=RGA')).toHaveLength(1)
    expect(bad('?editor=monaco')).toHaveLength(1)
    expect(bad('?relay=http://localhost:8787')).toHaveLength(1)
    expect(bad('?relay=localhost')).toHaveLength(1)
    expect(bad('?doc=a/b&algorithm=x&editor=y&relay=z')).toHaveLength(4)
  })

  it('runs only the orderings it is allowed, and the default when the address names none', () => {
    const only = [defaultOrdering]
    expect(read('', page, 8787, only)).toMatchObject({ ok: true, config: { ordering: { id: 'fuguemax' } } })
    expect(read('?algorithm=fuguemax', page, 8787, only)).toMatchObject({ ok: true })
    const refused = read('?algorithm=rga', page, 8787, only)
    expect(refused).toEqual({ ok: false, problems: ['"rga" is not an ordering. Use "fuguemax".'] })
    expect(read('?algorithm=rga', page)).toMatchObject({ ok: true, config: { ordering: { id: 'rga' } } })
  })
})

describe('replica ID', () => {
  it('is 12 hex digits and a valid agent', () => {
    const id = newReplicaId()
    expect(id).toMatch(/^[0-9a-f]{12}$/)
    expect(isValidAgent(id)).toBe(true)
    expect(() => new Doc(id)).not.toThrow()
  })

  it('is built from the random bytes it is given', () => {
    expect(newReplicaId((bytes) => bytes.set([0, 1, 0xab, 0xff, 16, 9]))).toBe('0001abff1009')
  })

  it('differs on every call', () => {
    expect(new Set(Array.from({ length: 1000 }, () => newReplicaId())).size).toBe(1000)
  })
})
