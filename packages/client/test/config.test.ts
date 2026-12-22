import { describe, expect, it } from 'vitest'
import { Doc, isValidAgent } from '@dipper/core'
import { isStartPage, newReplicaId, readConfig, startAddress } from '../src/config.ts'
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
