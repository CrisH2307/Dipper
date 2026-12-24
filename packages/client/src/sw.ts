/**
 * The shell worker: keeps the built editor page on the device, so it opens
 * with no network. Hand-written, with no library.
 *
 * The build (`shell-build.ts`) replaces the `SHELL` line below with the hash of
 * the build and the list of its shell files. Everything else here is pure, so
 * the tests run it in Node; the wiring at the end runs only inside a worker.
 *
 * Only the shell is cached, and only at install. A fetch never writes to a
 * cache. The cache name holds the build hash, and a cache address never holds
 * a query or a fragment, so the document name and the key of a link stay out
 * of every cache name and every cached address.
 */

export interface Shell {
  /** A hash over the contents of every shell file. A new build has a new one. */
  readonly hash: string
  /** The shell files, as paths under the scope, such as `assets/index-1a2b.js`. */
  readonly files: readonly string[]
}

// The build replaces this line with the hash and the files of the build (`shell-build.ts`).
const SHELL: Shell = { hash: 'dev', files: [] }

export const CACHE_PREFIX = 'dipper-shell-'

/** The name of the cache of one build. */
export const cacheNameFor = (hash: string): string => `${CACHE_PREFIX}${hash}`

/** The caches to delete on activate: every cache of the shell except the current one. Nothing else is named. */
export const cachesToDrop = (names: readonly string[], current: string): string[] =>
  names.filter((name) => name.startsWith(CACHE_PREFIX) && name !== current)

/** The part of a request the worker decides on. A `Request` has all three. */
export interface RequestLike {
  readonly method: string
  readonly url: string
  readonly mode: string
}

/** The part of a cache the worker uses. */
export interface CacheLike {
  match(key: string): Promise<Response | undefined>
  put(key: string, response: Response): Promise<void>
}

/**
 * The address the cache holds the answer to `request` under, or null when the
 * worker does not answer it. The address is fixed: the scope's own page is one
 * key for every query and fragment, and a shell file is keyed by its path.
 */
export const keyFor = (request: RequestLike, scope: string, shell: readonly string[]): string | null => {
  if (request.method !== 'GET') return null
  const url = new URL(request.url)
  const base = new URL(scope)
  if (url.origin !== base.origin) return null
  const page = new URL('index.html', base).href
  if (request.mode === 'navigate' && (url.pathname === base.pathname || url.pathname === new URL(page).pathname)) return page
  for (const file of shell) {
    const address = new URL(file, base)
    if (address.pathname === url.pathname) return address.href
  }
  return null
}

export interface WorkerDeps<R extends RequestLike> {
  readonly scope: string
  readonly shell: readonly string[]
  /** The cache of the running build. */
  readonly current: string
  readonly open: (name: string) => Promise<CacheLike>
  readonly network: (request: R) => Promise<Response>
}

/**
 * The answer to `request`: the cached file, or the network when the cache
 * lacks it. Null when the worker does not answer the request at all, so the
 * browser takes it as it would without a worker.
 */
export const answer = <R extends RequestLike>(request: R, deps: WorkerDeps<R>): Promise<Response> | null => {
  const key = keyFor(request, deps.scope, deps.shell)
  if (key === null) return null
  return (async () => {
    const cache = await deps.open(deps.current)
    return (await cache.match(key)) ?? deps.network(request)
  })()
}

/**
 * Fetches every shell file again, past the browser's own cache (`reload`),
 * and stores it. One file that fails fails the whole install: the worker then
 * stays as it was, and so does its cache. Only then does the new worker take over.
 */
export const installShell = async (args: {
  readonly scope: string
  readonly shell: readonly string[]
  readonly name: string
  readonly open: (name: string) => Promise<CacheLike>
  readonly fetch: (request: Request) => Promise<Response>
  readonly skipWaiting: () => Promise<void>
}): Promise<void> => {
  const cache = await args.open(args.name)
  await Promise.all(
    args.shell.map(async (file) => {
      const address = new URL(file, args.scope).href
      const response = await args.fetch(new Request(address, { cache: 'reload' }))
      // The message names no address: a console line must not carry one.
      if (!response.ok) throw new Error('a shell file could not be fetched')
      await cache.put(address, response)
    }),
  )
  await args.skipWaiting()
}

// ---- The worker. Runs only where the worker's global scope exists, never in Node. ----

// The worker's event types are not in this package's `DOM` library, so the few parts used are named here.
interface LifecycleEvent {
  waitUntil(work: Promise<unknown>): void
}
interface FetchEventLike {
  readonly request: Request
  respondWith(response: Promise<Response>): void
}
interface WorkerGlobal {
  readonly registration: { readonly scope: string }
  readonly caches: CacheStorage
  addEventListener(type: 'install' | 'activate', listener: (event: LifecycleEvent) => void): void
  addEventListener(type: 'fetch', listener: (event: FetchEventLike) => void): void
  skipWaiting(): Promise<void>
}

if (typeof (globalThis as { ServiceWorkerGlobalScope?: unknown }).ServiceWorkerGlobalScope !== 'undefined') {
  const worker = globalThis as unknown as WorkerGlobal
  const current = cacheNameFor(SHELL.hash)
  const scope = worker.registration.scope
  const open = (name: string): Promise<CacheLike> => worker.caches.open(name)

  worker.addEventListener('install', (event) => {
    event.waitUntil(installShell({ scope, shell: SHELL.files, name: current, open, fetch: (r) => fetch(r), skipWaiting: () => worker.skipWaiting() }))
  })
  worker.addEventListener('activate', (event) => {
    event.waitUntil(worker.caches.keys().then((names) => Promise.all(cachesToDrop(names, current).map((name) => worker.caches.delete(name)))))
  })
  worker.addEventListener('fetch', (event) => {
    const answered = answer(event.request, { scope, shell: SHELL.files, current, open, network: (r) => fetch(r) })
    if (answered !== null) event.respondWith(answered)
  })
}
