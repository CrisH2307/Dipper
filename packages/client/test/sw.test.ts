import { describe, expect, it } from 'vitest'
import { CACHE_PREFIX, answer, cacheNameFor, cachesToDrop, installShell } from '../src/sw.ts'
import type { CacheLike, RequestLike } from '../src/sw.ts'

const SCOPE = 'https://dipper.test/'
const SHELL = ['index.html', 'assets/app-1.js', 'assets/app-1.css', 'manifest.webmanifest', 'icon-192.png']
const CURRENT = cacheNameFor('abc123')

const get = (url: string, mode: RequestLike['mode'] = 'same-origin'): RequestLike => ({ method: 'GET', url, mode })

/** A cache that remembers what it holds, and what was written to it. */
class FakeCache implements CacheLike {
  readonly held = new Map<string, Response>()
  readonly writes: string[] = []
  async match(key: string): Promise<Response | undefined> {
    return this.held.get(key)?.clone()
  }
  async put(key: string, response: Response): Promise<void> {
    this.writes.push(key)
    this.held.set(key, response)
  }
}

const storage = (): { open: (name: string) => Promise<FakeCache>; caches: Map<string, FakeCache> } => {
  const caches = new Map<string, FakeCache>()
  return {
    caches,
    open: async (name) => {
      let cache = caches.get(name)
      if (cache === undefined) caches.set(name, (cache = new FakeCache()))
      return cache
    },
  }
}

describe('which requests the worker answers, and by which key', () => {
  const deps = (network = async (): Promise<Response> => new Response('from the network')) => ({
    scope: SCOPE,
    shell: SHELL,
    current: CURRENT,
    open: async (): Promise<CacheLike> => new FakeCache(),
    network,
  })

  it('answers a navigation to the start of the scope under one fixed key, whatever the query and the fragment', async () => {
    const keys: string[] = []
    const cache: CacheLike = {
      match: async (key) => {
        keys.push(key)
        return new Response('the page')
      },
      put: async () => {},
    }
    const urls = [SCOPE, `${SCOPE}?doc=x`, `${SCOPE}index.html`, `${SCOPE}index.html?doc=x#t=SECRET`, `${SCOPE}?doc=x#t=SECRET`]
    for (const url of urls) {
      expect(await (await answer(get(url, 'navigate'), { ...deps(), open: async () => cache }))?.text(), url).toBe('the page')
    }
    expect(new Set(keys)).toEqual(new Set([`${SCOPE}index.html`]))
  })

  it('answers a request for a shell file by its path, with the query left out of the key', async () => {
    const cache = new FakeCache()
    cache.held.set(`${SCOPE}assets/app-1.js`, new Response('cached script'))
    const answered = answer(get(`${SCOPE}assets/app-1.js?v=9`), { ...deps(), open: async () => cache })
    expect(answered).not.toBeNull()
    expect(await (await answered)?.text()).toBe('cached script')
  })

  it('goes to the network when the cache lacks the file it would answer from', async () => {
    const answered = answer(get(`${SCOPE}icon-192.png`), deps(async () => new Response('from the network')))
    expect(await (await answered)?.text()).toBe('from the network')
  })

  it('does not answer /healthz, /ws, other pages, other origins or other methods', () => {
    expect(answer(get(`${SCOPE}healthz`), deps())).toBeNull()
    expect(answer(get(`${SCOPE}ws`, 'websocket'), deps())).toBeNull()
    expect(answer(get(`${SCOPE}ws`), deps())).toBeNull()
    expect(answer(get(`${SCOPE}compare.html`, 'navigate'), deps())).toBeNull()
    expect(answer(get(`${SCOPE}sw.js`), deps())).toBeNull()
    expect(answer(get('https://other.test/index.html', 'navigate'), deps())).toBeNull()
    expect(answer({ method: 'POST', url: `${SCOPE}`, mode: 'navigate' }, deps())).toBeNull()
    expect(answer({ method: 'HEAD', url: `${SCOPE}index.html`, mode: 'navigate' }, deps())).toBeNull()
  })

  it('answers only inside the scope it was given', () => {
    const sub = { ...deps(), scope: 'https://dipper.test/app/' }
    expect(answer(get('https://dipper.test/app/?doc=x', 'navigate'), sub)).not.toBeNull()
    expect(answer(get('https://dipper.test/?doc=x', 'navigate'), sub)).toBeNull()
  })

  it('writes nothing to a cache at fetch time', async () => {
    const store = storage()
    await (await answer(get(`${SCOPE}icon-192.png`), { ...deps(), open: store.open }))?.text()
    expect([...store.caches.values()].flatMap((c) => c.writes)).toEqual([])
  })
})

describe('the shell install', () => {
  it('fetches every shell file fresh and stores it under its own address, without the query', async () => {
    const store = storage()
    const asked: { url: string; cache: RequestCache | undefined }[] = []
    const fetchFile = async (request: Request): Promise<Response> => {
      asked.push({ url: request.url, cache: request.cache })
      return new Response(`body of ${request.url}`)
    }
    let skipped = false
    await installShell({ scope: SCOPE, shell: SHELL, name: CURRENT, open: store.open, fetch: fetchFile, skipWaiting: async () => void (skipped = true) })
    expect(asked.map((a) => a.url).sort()).toEqual(SHELL.map((f) => `${SCOPE}${f}`).sort())
    expect(new Set(asked.map((a) => a.cache))).toEqual(new Set(['reload']))
    expect([...store.caches.keys()]).toEqual([CURRENT])
    expect(store.caches.get(CURRENT)?.writes.sort()).toEqual(SHELL.map((f) => `${SCOPE}${f}`).sort())
    expect(skipped).toBe(true)
  })

  it('fails when one file fails, and does not take over from the worker that is running', async () => {
    const store = storage()
    let skipped = false
    const fetchFile = async (request: Request): Promise<Response> =>
      request.url.endsWith('app-1.css') ? new Response('gone', { status: 404 }) : new Response('ok')
    await expect(
      installShell({ scope: SCOPE, shell: SHELL, name: CURRENT, open: store.open, fetch: fetchFile, skipWaiting: async () => void (skipped = true) }),
    ).rejects.toThrow()
    expect(skipped).toBe(false)
  })

  it('fails when the network is down, so the old worker stays in charge', async () => {
    const store = storage()
    let skipped = false
    const fetchFile = async (): Promise<Response> => {
      throw new TypeError('offline')
    }
    await expect(
      installShell({ scope: SCOPE, shell: SHELL, name: CURRENT, open: store.open, fetch: fetchFile, skipWaiting: async () => void (skipped = true) }),
    ).rejects.toThrow()
    expect(skipped).toBe(false)
  })
})

describe('which caches the activate drops', () => {
  it('drops every other cache of the shell, and nothing else', () => {
    const names = [CURRENT, `${CACHE_PREFIX}old1`, `${CACHE_PREFIX}old2`, 'some-other-app', 'dipper-data', `${CACHE_PREFIX}`]
    expect(cachesToDrop(names, CURRENT)).toEqual([`${CACHE_PREFIX}old1`, `${CACHE_PREFIX}old2`, `${CACHE_PREFIX}`])
  })

  it('names a cache by the build hash only', () => {
    expect(cacheNameFor('abc123')).toBe('dipper-shell-abc123')
  })
})
