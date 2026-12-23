import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { PROTOCOL_VERSION } from '@dipper/core'
import { PING_INTERVAL_MS, startServer } from '../src/server.ts'
import type { RunningServer } from '../src/server.ts'

const servers: RunningServer[] = []
const dirs: string[] = []
const sockets: WebSocket[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const ws of sockets.splice(0)) ws.terminate()
  for (const server of servers.splice(0)) await server.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const start = async (pingIntervalMs?: number): Promise<RunningServer> => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dipper-dead-'))
  dirs.push(dataDir)
  const server = await startServer({ port: 0, dataDir, onError: () => {}, ...(pingIntervalMs === undefined ? {} : { pingIntervalMs }) })
  servers.push(server)
  return server
}

interface Client {
  readonly ws: WebSocket
  readonly messages: { t: string; agent?: string; state?: unknown }[]
  closed: boolean
}

/** A socket that has joined the document `notes`. `answers` false: it never answers a ping of the relay, like a phone that fell asleep. */
const join_ = (port: number, agent: string, answers = true): Promise<Client> =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { autoPong: answers })
    sockets.push(ws)
    const client: Client = { ws, messages: [], closed: false }
    ws.on('open', () => ws.send(JSON.stringify({ v: PROTOCOL_VERSION, algorithm: 'fuguemax', t: 'hello', doc: 'notes', agent, version: {} })))
    ws.on('message', (data) => {
      const message = JSON.parse(String(data)) as { t: string }
      client.messages.push(message)
      if (message.t === 'welcome') resolve(client)
    })
    ws.on('close', () => {
      client.closed = true
    })
    ws.on('error', reject)
  })

const caret = (agent: string) => JSON.stringify({ v: PROTOCOL_VERSION, t: 'presence', agent, state: { anchor: null, head: null } })
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe('a socket that went silent', () => {
  it('is dropped within three rounds, and its caret leaves the screens of the others', async () => {
    const server = await start(50)
    const watcher = await join_(server.port, 'ann')
    const asleep = await join_(server.port, 'bob', false)
    asleep.ws.send(caret('bob'))
    await expect.poll(() => watcher.messages.some((m) => m.t === 'presence' && m.agent === 'bob' && m.state !== null)).toBe(true)
    // From here on it reads nothing at all, so it would not answer a goodbye either.
    const wire = (asleep.ws as unknown as { _socket: { pause(): void; resume(): void } })._socket
    wire.pause()
    const started = performance.now()
    await expect.poll(() => watcher.messages.some((m) => m.t === 'presence' && m.agent === 'bob' && m.state === null), { timeout: 2000, interval: 5 }).toBe(true)
    // Asked in one round, found silent in the next: two rounds at most from any moment, three with slack.
    expect(performance.now() - started).toBeLessThan(150 + 500)
    // When it wakes up, it finds the connection gone.
    wire.resume()
    await expect.poll(() => asleep.closed).toBe(true)
    // The one that answers is still there.
    expect(watcher.closed).toBe(false)
    expect(watcher.ws.readyState).toBe(WebSocket.OPEN)
  })

  it('is not dropped before the relay has asked it once, even if it has said nothing yet', async () => {
    const server = await start(300)
    // Open, and no hello: nothing of it has arrived when the first round comes.
    const quiet = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, { autoPong: false })
    sockets.push(quiet)
    let closed = false
    quiet.on('close', () => {
      closed = true
    })
    await new Promise((resolve) => quiet.on('open', resolve))
    // Between the first round (asked) and the second (found silent).
    await sleep(450)
    expect(closed).toBe(false)
    await expect.poll(() => closed, { timeout: 2000 }).toBe(true)
  })
})

describe('a socket that is alive', () => {
  it('stays connected for 20 rounds when it answers the pings', async () => {
    const server = await start(25)
    const client = await join_(server.port, 'ann')
    let pings = 0
    client.ws.on('ping', () => pings++)
    await sleep(25 * 20)
    expect(client.closed).toBe(false)
    expect(client.ws.readyState).toBe(WebSocket.OPEN)
    // The relay did ask, round after round.
    expect(pings).toBeGreaterThan(10)
  })

  it('stays connected without answering pings as long as it sends anything: a message is a sign of life too', async () => {
    const server = await start(50)
    const busy = await join_(server.port, 'ann', false)
    const stop = setInterval(() => busy.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: 'ping' })), 10)
    try {
      await sleep(50 * 8)
      expect(busy.closed).toBe(false)
    } finally {
      clearInterval(stop)
    }
    // Once it sends nothing either, it is dropped like any silent socket.
    await expect.poll(() => busy.closed, { timeout: 2000 }).toBe(true)
  })
})

describe('the round of pings', () => {
  it('runs every 30 seconds unless told otherwise', () => {
    expect(PING_INTERVAL_MS).toBe(30_000)
  })

  it('does not run at all where the interval is 0', async () => {
    const server = await start(0)
    const asleep = await join_(server.port, 'bob', false)
    let pings = 0
    asleep.ws.on('ping', () => pings++)
    await sleep(200)
    expect(pings).toBe(0)
    expect(asleep.closed).toBe(false)
  })

  it('stops when the relay closes: its timer is cleared', async () => {
    const set = vi.spyOn(globalThis, 'setInterval')
    const clear = vi.spyOn(globalThis, 'clearInterval')
    const server = await start(40_000)
    const timer = set.mock.results.find((_, i) => set.mock.calls[i]?.[1] === 40_000)?.value as unknown
    expect(timer).toBeDefined()
    servers.length = 0
    await server.close()
    expect(clear).toHaveBeenCalledWith(timer)
  })

  it('starts no timer for a relay that could not start', async () => {
    const taken = await start(40_000)
    const set = vi.spyOn(globalThis, 'setInterval')
    const dataDir = mkdtempSync(join(tmpdir(), 'dipper-dead-'))
    dirs.push(dataDir)
    await expect(startServer({ port: taken.port, dataDir, onError: () => {}, pingIntervalMs: 41_000 })).rejects.toThrow()
    expect(set.mock.calls.some((call) => call[1] === 41_000)).toBe(false)
  })
})
