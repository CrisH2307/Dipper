import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { PROTOCOL_VERSION } from '@dipper/core'
import { MIN_KEY_LENGTH, makeToken } from '../src/auth.ts'
import { isLoopback, readOrigins, startServer } from '../src/server.ts'
import type { RunningServer, ServerOptions } from '../src/server.ts'

const KEY = 'k'.repeat(MIN_KEY_LENGTH)
/** The time every server of this file is told it is. */
const NOW = 1_800_000_000_000
const token = (role: 'read' | 'write' | 'owner', doc = 'notes', exp = NOW / 1000 + 3600): string => makeToken(KEY, { doc, role, exp })

const servers: RunningServer[] = []
const dirs: string[] = []

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const start = async (options: Partial<ServerOptions> = {}): Promise<RunningServer> => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dipper-access-'))
  dirs.push(dataDir)
  const server = await startServer({ port: 0, dataDir, onError: () => {}, now: () => NOW, ...options })
  servers.push(server)
  return server
}

type Answer = { first: { t?: string; code?: string; role?: string } } | { refused: string }

/** Open a socket, say hello, and resolve with the first frame or with how the upgrade was refused. */
const hello = (port: number, options: { token?: string; origin?: string; doc?: string } = {}): Promise<Answer> =>
  new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, options.origin === undefined ? {} : { origin: options.origin })
    ws.on('open', () =>
      ws.send(
        JSON.stringify({
          v: PROTOCOL_VERSION,
          algorithm: 'fuguemax',
          t: 'hello',
          doc: options.doc ?? 'notes',
          agent: 'ann',
          version: {},
          ...(options.token === undefined ? {} : { token: options.token }),
        }),
      ),
    )
    ws.on('message', (data) => {
      resolve({ first: JSON.parse(String(data)) as { t?: string } })
      ws.close()
    })
    ws.on('unexpected-response', (_req, res) => {
      resolve({ refused: `HTTP ${res.statusCode}` })
      res.resume()
    })
    ws.on('error', (error) => resolve({ refused: error.message }))
  })

describe('a relay with a key', () => {
  it('opens a document only for a hello with a good token, and says its role', async () => {
    const server = await start({ key: KEY })
    expect(await hello(server.port)).toMatchObject({ first: { t: 'error', code: 'forbidden' } })
    expect(await hello(server.port, { token: 'not.atoken' })).toMatchObject({ first: { t: 'error', code: 'forbidden' } })
    expect(await hello(server.port, { token: token('read', 'diary') })).toMatchObject({ first: { t: 'error', code: 'forbidden' } })
    expect(await hello(server.port, { token: token('read') })).toMatchObject({ first: { t: 'welcome', role: 'read' } })
    expect(await hello(server.port, { token: token('owner') })).toMatchObject({ first: { t: 'welcome', role: 'owner' } })
  })

  it('judges the end of a token by the clock it was given', async () => {
    const server = await start({ key: KEY })
    expect(await hello(server.port, { token: token('write', 'notes', NOW / 1000 + 1) })).toMatchObject({ first: { t: 'welcome' } })
    expect(await hello(server.port, { token: token('write', 'notes', NOW / 1000) })).toMatchObject({ first: { t: 'error', code: 'forbidden' } })
  })

  it('does not start with a key that is too short, and the error does not show the key', async () => {
    const short = 'too-short-to-be-a-key'
    await expect(start({ key: short })).rejects.toThrow(/at least/)
    await expect(start({ key: short })).rejects.not.toThrow(new RegExp(short))
  })

  it('still answers the health check and serves no token to anyone', async () => {
    const server = await start({ key: KEY })
    const res = await fetch(`http://127.0.0.1:${server.port}/healthz`)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('{"ok":true}')
  })
})

describe('a relay with no key', () => {
  it('opens every document for everyone on this machine, as before, and names no role', async () => {
    const server = await start()
    const answer = await hello(server.port)
    expect(answer).toMatchObject({ first: { t: 'welcome' } })
    expect('first' in answer && answer.first).not.toHaveProperty('role')
  })

  it('does not start on an address other machines can reach', async () => {
    for (const host of ['0.0.0.0', '::', '192.168.1.20', 'dipper.example.com']) {
      await expect(start({ host }), host).rejects.toThrow(/DIPPER_KEY/)
    }
  })

  it('knows which addresses are this machine alone', () => {
    for (const host of ['127.0.0.1', '127.0.0.53', 'localhost', 'LOCALHOST', '::1', '[::1]']) expect(isLoopback(host), host).toBe(true)
    for (const host of ['0.0.0.0', '::', '192.168.1.20', '10.0.0.1', 'dipper.example.com', '127.0.0.1.example.com', 'localhost.example.com', '1.127.0.0', '']) {
      expect(isLoopback(host), host).toBe(false)
    }
  })
})

describe('the pages that may open a socket', () => {
  const ORIGINS = ['https://dipper.example.com', 'http://localhost:8787']

  it('takes a socket from a page on the list and refuses one from any other page', async () => {
    const server = await start({ origins: ORIGINS })
    expect(await hello(server.port, { origin: 'https://dipper.example.com' })).toMatchObject({ first: { t: 'welcome' } })
    expect(await hello(server.port, { origin: 'http://localhost:8787' })).toMatchObject({ first: { t: 'welcome' } })
    for (const origin of ['https://evil.example', 'http://dipper.example.com', 'https://dipper.example.com:8443', 'https://dipper.example.com.evil.example', 'https://sub.dipper.example.com', 'null']) {
      expect(await hello(server.port, { origin }), origin).toEqual({ refused: 'HTTP 403' })
    }
  })

  it('takes a socket that names no page: that is a program, and a program can name any page it likes', async () => {
    const server = await start({ origins: ORIGINS })
    expect(await hello(server.port)).toMatchObject({ first: { t: 'welcome' } })
  })

  it('checks no page when it has no list', async () => {
    const server = await start()
    expect(await hello(server.port, { origin: 'https://anything.example' })).toMatchObject({ first: { t: 'welcome' } })
  })

  it('checks the page and the token: one does not stand in for the other', async () => {
    const server = await start({ key: KEY, origins: ORIGINS })
    expect(await hello(server.port, { origin: 'https://evil.example', token: token('owner') })).toEqual({ refused: 'HTTP 403' })
    expect(await hello(server.port, { origin: 'https://dipper.example.com' })).toMatchObject({ first: { t: 'error', code: 'forbidden' } })
    expect(await hello(server.port, { origin: 'https://dipper.example.com', token: token('write') })).toMatchObject({ first: { t: 'welcome', role: 'write' } })
  })

  it('reads the list from text, and refuses an entry that is not the address of a site', () => {
    expect(readOrigins(undefined)).toBeUndefined()
    expect(readOrigins('')).toBeUndefined()
    expect(readOrigins('https://dipper.example.com')).toEqual(['https://dipper.example.com'])
    expect(readOrigins(' https://dipper.example.com , http://localhost:8787 ,')).toEqual(['https://dipper.example.com', 'http://localhost:8787'])
    // Written as a browser sends it: lower case, no path, no default port.
    expect(readOrigins('HTTPS://Dipper.Example.com:443')).toEqual(['https://dipper.example.com'])
    for (const bad of ['dipper.example.com', 'https://dipper.example.com/app', 'https://dipper.example.com/?x=1', 'ws://dipper.example.com', '*', 'https://']) {
      expect(() => readOrigins(bad), bad).toThrow(/DIPPER_ORIGINS/)
    }
  })
})
