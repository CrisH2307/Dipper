import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { Doc, PROTOCOL_VERSION, packOps } from '@dipper/core'
import { MIN_KEY_LENGTH, makeToken } from '../src/auth.ts'
import { NO_LIMITS } from '../src/limits.ts'
import { lineFor } from '../src/log.ts'
import type { LogEvent } from '../src/log.ts'
import { missingForPublic, startServer } from '../src/server.ts'
import type { RunningServer, ServerOptions } from '../src/server.ts'

const KEY = 'k'.repeat(MIN_KEY_LENGTH)
const NOW = 1_800_000_000_000
const token = (role: 'read' | 'write' | 'owner', doc = 'notes'): string => makeToken(KEY, { doc, role, exp: NOW / 1000 + 3600 })

const servers: RunningServer[] = []
const dirs: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const server of servers.splice(0)) await server.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const start = async (options: Partial<ServerOptions> = {}) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dipper-log-'))
  dirs.push(dataDir)
  const events: LogEvent[] = []
  const server = await startServer({ port: 0, dataDir, now: () => NOW, log: (event) => events.push(event), ...options })
  servers.push(server)
  /** Wait until the log holds `count` events, and hand them over. */
  const until = async (count: number): Promise<LogEvent[]> => {
    await vi.waitFor(() => expect(events.length).toBeGreaterThanOrEqual(count), { timeout: 3000, interval: 5 })
    return events.splice(0)
  }
  return { server, dataDir, events, until }
}

interface Client {
  readonly ws: WebSocket
  /** Resolves with the frames so far once `count` have arrived. */
  frames(count: number): Promise<{ t?: string; code?: string }[]>
  send(body: object): void
  closed(): Promise<number>
}

const connect = (port: number, options: { path?: string; origin?: string } = {}): Promise<Client | { refused: number }> =>
  new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${options.path ?? '/ws'}`, options.origin === undefined ? {} : { origin: options.origin })
    const got: { t?: string; code?: string }[] = []
    let closedWith: number | null = null
    ws.on('message', (data) => got.push(JSON.parse(String(data)) as { t?: string }))
    ws.on('close', (code) => (closedWith = code))
    ws.on('unexpected-response', (_req, res) => {
      res.resume()
      resolve({ refused: res.statusCode ?? 0 })
    })
    ws.on('error', () => {})
    ws.on('open', () =>
      resolve({
        ws,
        frames: async (count) => {
          await vi.waitFor(() => expect(got.length).toBeGreaterThanOrEqual(count), { timeout: 3000, interval: 5 })
          return got
        },
        send: (body) => ws.send(JSON.stringify({ v: PROTOCOL_VERSION, ...body })),
        closed: async () => {
          await vi.waitFor(() => expect(closedWith).not.toBeNull(), { timeout: 3000, interval: 5 })
          return closedWith!
        },
      }),
    )
  })

const client = async (port: number): Promise<Client> => {
  const c = await connect(port)
  if ('refused' in c) throw new Error(`refused with ${c.refused}`)
  return c
}

const helloOf = (agent: string, doc = 'notes', withToken?: string): object => ({ algorithm: 'fuguemax', t: 'hello', doc, agent, version: {}, ...(withToken === undefined ? {} : { token: withToken }) })

describe('the log of a relay with real sockets', () => {
  it('has a line when a client opens a document and one when it leaves, with the room each time', async () => {
    const { server, until } = await start()
    const ann = await client(server.port)
    ann.send(helloOf('ann'))
    expect(await until(1)).toEqual([{ event: 'join', doc: 'notes', room: 1, role: null }])
    const bob = await client(server.port)
    bob.send(helloOf('bob'))
    expect(await until(1)).toEqual([{ event: 'join', doc: 'notes', room: 2, role: null }])
    ann.ws.close()
    expect(await until(1)).toEqual([{ event: 'leave', doc: 'notes', room: 1 }])
    bob.ws.close()
    expect(await until(1)).toEqual([{ event: 'leave', doc: 'notes', room: 0 }])
  })

  it('names the role of a link', async () => {
    const { server, until } = await start({ key: KEY })
    const ann = await client(server.port)
    ann.send(helloOf('ann', 'notes', token('read')))
    expect(await until(1)).toEqual([{ event: 'join', doc: 'notes', room: 1, role: 'read' }])
  })

  it('has a line for a hello with no good link, with the code the client was told', async () => {
    const { server, until } = await start({ key: KEY })
    const ann = await client(server.port)
    ann.send(helloOf('ann'))
    expect(await until(1)).toEqual([{ event: 'refused', step: 'message', code: 'forbidden', doc: 'notes' }])
    await ann.closed()
  })

  it('has a line for a delete', async () => {
    const { server, until } = await start()
    const ann = await client(server.port)
    ann.send(helloOf('ann'))
    await until(1)
    ann.send({ t: 'delete' })
    expect(await until(1)).toEqual([{ event: 'delete', doc: 'notes', room: 1 }])
  })

  it('has a line for a socket on a path that takes none', async () => {
    const { server, until } = await start({ staticDir: tmpdir() })
    expect(await connect(server.port, { path: '/' })).toEqual({ refused: 404 })
    expect(await until(1)).toEqual([{ event: 'refused', step: 'connect', code: 'wrong-path', doc: null, sockets: 0 }])
  })

  it('has a line for a socket from a page of a site that is not on the list', async () => {
    const { server, until } = await start({ origins: ['https://dipper.example.com'] })
    expect(await connect(server.port, { origin: 'https://evil.example.com' })).toEqual({ refused: 403 })
    expect(await until(1)).toEqual([{ event: 'refused', step: 'connect', code: 'wrong-site', doc: null, sockets: 0 }])
  })

  it('has a line for a socket that found the relay full, with how many it holds', async () => {
    const { server, until } = await start({ limits: { ...NO_LIMITS, maxSockets: 1 } })
    await client(server.port)
    expect(await connect(server.port)).toEqual({ refused: 503 })
    expect(await until(1)).toEqual([{ event: 'refused', step: 'connect', code: 'relay-full', doc: null, sockets: 1 }])
  })

  it('has a line for a socket whose address has its share', async () => {
    const { server, until } = await start({ limits: { ...NO_LIMITS, maxSocketsPerAddress: 2 } })
    await client(server.port)
    await client(server.port)
    expect(await connect(server.port)).toEqual({ refused: 429 })
    expect(await until(1)).toEqual([{ event: 'refused', step: 'connect', code: 'address-full', doc: null, sockets: 2 }])
  })

  it('has a line for a log on disk that cannot be read, which names the document and quotes nothing', async () => {
    const { server, dataDir, until } = await start()
    writeFileSync(join(dataDir, 'broken.jsonl'), 'my secret diary\n')
    const ann = await client(server.port)
    ann.send(helloOf('ann', 'broken'))
    expect(await ann.closed()).toBe(1011)
    const [failure, ...rest] = await until(1)
    expect(rest).toEqual([])
    expect(failure).toMatchObject({ event: 'failure', what: 'store', doc: 'broken' })
    const line = lineFor(NOW, failure!)
    expect(line).not.toContain('secret')
    expect(JSON.parse(line)).toMatchObject({ event: 'failure', what: 'store', doc: 'broken', error: 'Error', code: null })
  })

  it('has a line for a snapshot that could not be saved, with the code of the system', async () => {
    const { server, dataDir, until } = await start()
    const ann = await client(server.port)
    ann.send(helloOf('ann'))
    ann.send({ t: 'ops', ops: packOps(new Doc('ann').insert(0, 'hello')) })
    await ann.frames(2)
    // A folder where the snapshot file belongs: the save cannot put a file in its place.
    mkdirSync(join(dataDir, 'notes.snapshot.json'))
    writeFileSync(join(dataDir, 'notes.snapshot.json', 'in-the-way'), '')
    ann.ws.close()
    const events = await until(3)
    expect(events[0]).toEqual({ event: 'join', doc: 'notes', room: 1, role: null })
    expect(events[1]).toEqual({ event: 'leave', doc: 'notes', room: 0 })
    expect(events[2]).toMatchObject({ event: 'failure', what: 'snapshot', doc: 'notes' })
    expect(JSON.parse(lineFor(NOW, events[2]!)).code).toMatch(/^E[A-Z]+$/)
  })

  it('holds nothing a client typed, no title, no token and no key', async () => {
    const { server, events } = await start({ key: KEY })
    const link = token('owner')
    const ann = await client(server.port)
    ann.send(helloOf('ann', 'notes', link))
    ann.send({ t: 'ops', ops: packOps(new Doc('ann').insert(0, 'my secret diary')) })
    ann.send({ t: 'meta', title: 'A private title' })
    await ann.frames(3)
    // A frame the relay cannot read, which holds text too.
    ann.ws.send('{"v":0,"text":"my secret diary"}')
    await ann.closed()
    await vi.waitFor(() => expect(events.map((e) => e.event)).toEqual(['join', 'refused', 'leave']), { timeout: 3000, interval: 5 })
    const all = events.map((event) => lineFor(NOW, event)).join('\n')
    expect(all).not.toContain('secret')
    expect(all).not.toContain('private')
    expect(all).not.toContain(link)
    expect(all).not.toContain(link.split('.')[1]!)
    expect(all).not.toContain(KEY)
  })
})

describe('who hears of a failure', () => {
  it('is the log alone when a log is set: the full error is not printed', async () => {
    const printed = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { server, dataDir, until } = await start()
    writeFileSync(join(dataDir, 'broken.jsonl'), 'my secret diary\n')
    const ann = await client(server.port)
    ann.send(helloOf('ann', 'broken'))
    await ann.closed()
    expect(await until(1)).toHaveLength(1)
    expect(printed).not.toHaveBeenCalled()
  })

  it('is also `onError` when one is set, with the error itself', async () => {
    const errors: unknown[] = []
    const { server, dataDir, until } = await start({ onError: (error) => errors.push(error) })
    writeFileSync(join(dataDir, 'broken.jsonl'), 'not a log\n')
    const ann = await client(server.port)
    ann.send(helloOf('ann', 'broken'))
    await ann.closed()
    expect(await until(1)).toHaveLength(1)
    expect(errors).toHaveLength(1)
    expect(String(errors[0])).toMatch(/corrupt log/)
  })

  it('is the terminal, as before, when no log is set', async () => {
    const printed = vi.spyOn(console, 'error').mockImplementation(() => {})
    const dataDir = mkdtempSync(join(tmpdir(), 'dipper-log-'))
    dirs.push(dataDir)
    const server = await startServer({ port: 0, dataDir })
    servers.push(server)
    writeFileSync(join(dataDir, 'broken.jsonl'), 'not a log\n')
    const ann = await client(server.port)
    ann.send(helloOf('ann', 'broken'))
    await ann.closed()
    expect(printed).toHaveBeenCalledTimes(1)
  })
})

/** A port nothing listens on: taken for a moment, then let go. */
const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      probe.close(() => resolve(port))
    })
  })

const listens = (port: number): Promise<boolean> =>
  fetch(`http://127.0.0.1:${port}/healthz`).then(
    () => true,
    () => false,
  )

describe('a relay that is told it is public', () => {
  const dataDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'dipper-public-'))
    dirs.push(dir)
    return dir
  }

  it('does not start without a key, says which setting is missing, and opens no port', async () => {
    const port = await freePort()
    await expect(startServer({ port, dataDir: dataDir(), public: true, origins: ['https://dipper.example.com'] })).rejects.toThrow(/DIPPER_KEY/)
    expect(await listens(port)).toBe(false)
  })

  it('does not start without the list of sites, and opens no port', async () => {
    const port = await freePort()
    await expect(startServer({ port, dataDir: dataDir(), public: true, key: KEY })).rejects.toThrow(/DIPPER_ORIGINS/)
    await expect(startServer({ port, dataDir: dataDir(), public: true, key: KEY, origins: [] })).rejects.toThrow(/DIPPER_ORIGINS/)
    expect(await listens(port)).toBe(false)
  })

  it('names both when both are missing', async () => {
    await expect(startServer({ port: 0, dataDir: dataDir(), public: true })).rejects.toThrow(/DIPPER_KEY.*DIPPER_ORIGINS/s)
  })

  it('starts with both, on this machine alone', async () => {
    const server = await startServer({ port: 0, dataDir: dataDir(), public: true, key: KEY, origins: ['https://dipper.example.com'] })
    servers.push(server)
    expect(server.host).toBe('127.0.0.1')
    expect(await listens(server.port)).toBe(true)
  })

  it('starts without either when it is not told so, as before', async () => {
    const server = await startServer({ port: 0, dataDir: dataDir(), public: false })
    servers.push(server)
    expect(await listens(server.port)).toBe(true)
  })

  it('says what is missing in one sentence that a start script can show', () => {
    expect(missingForPublic({ key: undefined, origins: undefined })).toMatch(/DIPPER_KEY.*DIPPER_ORIGINS/s)
    expect(missingForPublic({ key: KEY, origins: undefined })).toMatch(/DIPPER_ORIGINS/)
    expect(missingForPublic({ key: KEY, origins: undefined })).not.toMatch(/DIPPER_KEY/)
    expect(missingForPublic({ key: undefined, origins: ['https://dipper.example.com'] })).toMatch(/DIPPER_KEY/)
    expect(missingForPublic({ key: undefined, origins: ['https://dipper.example.com'] })).not.toMatch(/DIPPER_ORIGINS/)
    expect(missingForPublic({ key: '', origins: ['https://dipper.example.com'] })).toMatch(/DIPPER_KEY/)
    expect(missingForPublic({ key: KEY, origins: ['https://dipper.example.com'] })).toBeNull()
  })
})
