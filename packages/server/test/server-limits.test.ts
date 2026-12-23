import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { PROTOCOL_VERSION } from '@dipper/core'
import { NO_LIMITS } from '../src/limits.ts'
import type { Limits } from '../src/limits.ts'
import { startServer } from '../src/server.ts'
import type { RunningServer } from '../src/server.ts'

const servers: RunningServer[] = []
const dirs: string[] = []
const sockets: WebSocket[] = []

afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate()
  for (const server of servers.splice(0)) await server.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const start = async (limits?: Partial<Limits>, closeGraceMs?: number): Promise<RunningServer> => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dipper-limits-'))
  dirs.push(dataDir)
  const server = await startServer({
    port: 0,
    dataDir,
    onError: () => {},
    ...(limits === undefined ? {} : { limits: { ...NO_LIMITS, ...limits } }),
    ...(closeGraceMs === undefined ? {} : { closeGraceMs }),
  })
  servers.push(server)
  return server
}

/** An open socket, or how the relay refused the upgrade. */
const open = (port: number, headers: Record<string, string> = {}): Promise<WebSocket | string> =>
  new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers })
    sockets.push(ws)
    ws.on('open', () => resolve(ws))
    ws.on('unexpected-response', (_req, res) => {
      resolve(`HTTP ${res.statusCode}`)
      res.resume()
    })
    ws.on('error', (error) => resolve(error.message))
  })

const mustOpen = async (port: number, headers: Record<string, string> = {}): Promise<WebSocket> => {
  const ws = await open(port, headers)
  if (typeof ws === 'string') throw new Error(`the relay refused a socket it should take: ${ws}`)
  return ws
}

const PING = JSON.stringify({ v: PROTOCOL_VERSION, t: 'ping' })

/** Send `count` pings at once and resolve when as many pongs are back. Rejects if the socket closes first. */
const pings = (ws: WebSocket, count: number): Promise<void> =>
  new Promise((resolve, reject) => {
    let back = 0
    const onMessage = (): void => {
      if (++back < count) return
      ws.off('message', onMessage)
      ws.off('close', onClose)
      resolve()
    }
    const onClose = (code: number): void => reject(new Error(`closed with ${code} after ${back} of ${count} pongs`))
    ws.on('message', onMessage)
    ws.on('close', onClose)
    for (let i = 0; i < count; i++) ws.send(PING)
  })

const closed = (ws: WebSocket): Promise<void> =>
  new Promise((resolve) => {
    ws.on('close', () => resolve())
    ws.close()
  })

describe('the limit on sockets from one address', () => {
  it('refuses the third socket at a limit of 2 with 429, and the first two still work', async () => {
    const server = await start({ maxSocketsPerAddress: 2 })
    const a = await mustOpen(server.port)
    const b = await mustOpen(server.port)
    expect(await open(server.port)).toBe('HTTP 429')
    await pings(a, 1)
    await pings(b, 1)
  })

  it('gives the place of a closed socket to the next one', async () => {
    const server = await start({ maxSocketsPerAddress: 1 })
    const a = await mustOpen(server.port)
    expect(await open(server.port)).toBe('HTTP 429')
    await closed(a)
    // The relay hears of the close a moment after the client does.
    await expect.poll(async () => typeof (await open(server.port))).toBe('object')
  })

  it('does not count a socket that was refused for its path', async () => {
    const server = await start({ maxSocketsPerAddress: 1 })
    for (let i = 0; i < 3; i++) {
      const refused = await new Promise<string>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${server.port}/nowhere`)
        sockets.push(ws)
        ws.on('unexpected-response', (_req, res) => {
          resolve(`HTTP ${res.statusCode}`)
          res.resume()
        })
        ws.on('error', (error) => resolve(error.message))
      })
      expect(refused).toBe('HTTP 404')
    }
    await mustOpen(server.port)
  })
})

describe('the limit on sockets in all', () => {
  it('refuses a socket over the limit with 503', async () => {
    const server = await start({ maxSockets: 2 })
    await mustOpen(server.port)
    await mustOpen(server.port)
    expect(await open(server.port)).toBe('HTTP 503')
  })

  it('is not there unless asked for: a relay started without limits takes them all', async () => {
    const server = await start()
    for (let i = 0; i < 30; i++) await mustOpen(server.port)
  })
})

describe('the address behind a proxy', () => {
  it('ignores what a header says unless the relay was told to trust it', async () => {
    const server = await start({ maxSocketsPerAddress: 1 })
    await mustOpen(server.port, { 'x-forwarded-for': '198.51.100.1' })
    // Both come from this machine, whatever they claim.
    expect(await open(server.port, { 'x-forwarded-for': '198.51.100.2' })).toBe('HTTP 429')
  })

  it('counts by the trusted header when told to', async () => {
    const server = await start({ maxSocketsPerAddress: 1, trustProxyHeader: 'x-forwarded-for' })
    await mustOpen(server.port, { 'x-forwarded-for': '198.51.100.1' })
    await mustOpen(server.port, { 'x-forwarded-for': '198.51.100.2' })
    expect(await open(server.port, { 'x-forwarded-for': '198.51.100.1' })).toBe('HTTP 429')
    expect(await open(server.port, { 'x-forwarded-for': '10.0.0.9, 198.51.100.2' })).toBe('HTTP 429')
  })
})

describe('the pace of messages', () => {
  it('answers a burst over the limit in full, keeps the socket, and reads the next message only after the wait', async () => {
    const server = await start({ messagesPerSecond: 50, messageBurst: 10 })
    const ws = await mustOpen(server.port)
    // 40 at once: 30 over the burst, which is 600 ms at 50 a second.
    await pings(ws, 40)
    const started = performance.now()
    await pings(ws, 1)
    // A wide margin below 600: the pings above took a moment to come back, and that moment counts toward the wait.
    expect(performance.now() - started).toBeGreaterThan(300)
    expect(ws.readyState).toBe(WebSocket.OPEN)
  })

  it('does not slow a socket that stays within the burst', async () => {
    const server = await start({ messagesPerSecond: 50, messageBurst: 100 })
    const ws = await mustOpen(server.port)
    await pings(ws, 40)
    const started = performance.now()
    await pings(ws, 1)
    expect(performance.now() - started).toBeLessThan(300)
  })

  it('keeps one socket waiting without slowing another', async () => {
    const server = await start({ messagesPerSecond: 50, messageBurst: 10 })
    const busy = await mustOpen(server.port)
    const calm = await mustOpen(server.port)
    await pings(busy, 60)
    const started = performance.now()
    // Two rounds: messages that arrive together are all read before a wait could begin.
    await pings(calm, 3)
    await pings(calm, 3)
    expect(performance.now() - started).toBeLessThan(300)
  })

  it('lets a relay close at once while a socket is held back', async () => {
    // A relay that gives its peers 6 seconds to say goodbye before it cuts them off.
    const server = await start({ messagesPerSecond: 1, messageBurst: 1 }, 6000)
    const ws = await mustOpen(server.port)
    // 20 over at 1 a second: the socket would not be read for 20 seconds, so its goodbye would not be read either.
    await pings(ws, 1)
    for (let i = 0; i < 20; i++) ws.send(PING)
    await new Promise((resolve) => setTimeout(resolve, 100))
    const started = performance.now()
    await server.close()
    servers.length = 0
    expect(performance.now() - started).toBeLessThan(3000)
  })
})
