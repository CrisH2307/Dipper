import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { PROTOCOL_VERSION } from '@dipper/core'
import { makeToken } from '../src/auth.ts'

const MAIN = join(dirname(dirname(fileURLToPath(import.meta.url))), 'src', 'main.ts')

const dirs: string[] = []
const children: ChildProcess[] = []

afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL')
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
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

interface Run {
  readonly child: ChildProcess
  readonly port: number
  readonly dataDir: string
  out(): string
  err(): string
  /** Every line of stdout so far, read as JSON. Throws when a line is not JSON. */
  lines(): Record<string, unknown>[]
  exited(): Promise<number | null>
}

/** Start the relay as `npm run dev:server` does, with this environment and nothing of the caller's settings. */
const run = async (env: Record<string, string>): Promise<Run> => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dipper-main-'))
  dirs.push(dataDir)
  const port = await freePort()
  const child = spawn(process.execPath, [MAIN], {
    env: { PATH: process.env.PATH ?? '', PORT: String(port), DATA_DIR: dataDir, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  children.push(child)
  let out = ''
  let err = ''
  child.stdout!.on('data', (chunk) => (out += String(chunk)))
  child.stderr!.on('data', (chunk) => (err += String(chunk)))
  const code = new Promise<number | null>((resolve) => child.once('exit', (exit) => resolve(exit)))
  return {
    child,
    port,
    dataDir,
    out: () => out,
    err: () => err,
    lines: () =>
      out
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    exited: () => code,
  }
}

const started = async (r: Run): Promise<void> => {
  await vi.waitFor(() => expect(r.out()).toContain('"event":"start"'), { timeout: 10_000, interval: 20 })
}

/** A key made for this run alone. */
const newKey = (): string => randomBytes(32).toString('base64url')

describe('the relay as a program', () => {
  it('writes its start as one line of JSON, and says only whether it has a key', async () => {
    const key = newKey()
    const r = await run({ DIPPER_KEY: key, DIPPER_ORIGINS: 'https://dipper.example.com', DIPPER_MAX_SOCKETS: '7' })
    await started(r)
    const [start] = r.lines()
    expect(start).toMatchObject({
      event: 'start',
      host: '127.0.0.1',
      port: r.port,
      page: false,
      data: r.dataDir,
      key: true,
      public: false,
      origins: ['https://dipper.example.com'],
      limits: { maxSockets: 7, maxSocketsPerAddress: 20, messagesPerSecond: 50, messageBurst: 200 },
    })
    expect(typeof start!.time).toBe('string')
    expect(r.out()).not.toContain(key)
    expect(r.err()).toBe('')
  })

  it('says so when it has no key', async () => {
    const r = await run({})
    await started(r)
    expect(r.lines()[0]).toMatchObject({ event: 'start', key: false, public: false, origins: [] })
  })

  it('writes a line for a join and a leave, then one for the stop, and ends well', async () => {
    const r = await run({})
    await started(r)
    const ws = new WebSocket(`ws://127.0.0.1:${r.port}/ws`)
    await new Promise<void>((resolve) => ws.once('open', () => resolve()))
    ws.send(JSON.stringify({ v: PROTOCOL_VERSION, algorithm: 'fuguemax', t: 'hello', doc: 'notes', agent: 'ann', version: {} }))
    await vi.waitFor(() => expect(r.out()).toContain('"event":"join"'), { timeout: 5000, interval: 10 })
    ws.close()
    await vi.waitFor(() => expect(r.out()).toContain('"event":"leave"'), { timeout: 5000, interval: 10 })
    r.child.kill('SIGTERM')
    expect(await r.exited()).toBe(0)
    expect(r.lines().map((line) => line.event)).toEqual(['start', 'join', 'leave', 'stop'])
    expect(r.lines()[1]).toMatchObject({ doc: 'notes', room: 1, role: null })
    expect(r.lines()[2]).toMatchObject({ doc: 'notes', room: 0 })
  })

  it('writes one line for the stop when two kinds of signal ask for it', async () => {
    const r = await run({})
    await started(r)
    r.child.kill('SIGINT')
    r.child.kill('SIGTERM')
    expect(await r.exited()).toBe(0)
    expect(r.lines().map((line) => line.event)).toEqual(['start', 'stop'])
  })

  it('prints the whole error of a broken file on a relay for this machine alone, beside the line', async () => {
    const r = await run({})
    await started(r)
    writeFileSync(join(r.dataDir, 'broken.jsonl'), 'not a log\n')
    const ws = new WebSocket(`ws://127.0.0.1:${r.port}/ws`)
    await new Promise<void>((resolve) => ws.once('open', () => resolve()))
    ws.send(JSON.stringify({ v: PROTOCOL_VERSION, algorithm: 'fuguemax', t: 'hello', doc: 'broken', agent: 'ann', version: {} }))
    await vi.waitFor(() => expect(r.out()).toContain('"event":"failure"'), { timeout: 5000, interval: 10 })
    await vi.waitFor(() => expect(r.err()).toMatch(/corrupt log .*broken\.jsonl/), { timeout: 5000, interval: 10 })
    expect(r.lines()[1]).toMatchObject({ event: 'failure', what: 'store', doc: 'broken', error: 'Error' })
  })
})

describe('a relay started as public', () => {
  it('ends with a clear message and opens no port when it has no key', async () => {
    const r = await run({ DIPPER_PUBLIC: '1', DIPPER_ORIGINS: 'https://dipper.example.com' })
    expect(await r.exited()).toBe(1)
    expect(r.err()).toMatch(/DIPPER_PUBLIC=1/)
    expect(r.err()).toMatch(/DIPPER_KEY/)
    expect(r.out()).toBe('')
    expect(await listens(r.port)).toBe(false)
  })

  it('ends the same way when it has no list of sites', async () => {
    const r = await run({ DIPPER_PUBLIC: '1', DIPPER_KEY: newKey() })
    expect(await r.exited()).toBe(1)
    expect(r.err()).toMatch(/DIPPER_ORIGINS/)
    expect(r.out()).toBe('')
    expect(await listens(r.port)).toBe(false)
  })

  it('ends on a value of DIPPER_PUBLIC it does not know, so a typo is never read as "not public"', async () => {
    for (const value of ['true', 'yes', '2', ' 1']) {
      const r = await run({ DIPPER_PUBLIC: value, DIPPER_KEY: newKey(), DIPPER_ORIGINS: 'https://dipper.example.com' })
      expect(await r.exited(), value).toBe(1)
      expect(r.err(), value).toMatch(/DIPPER_PUBLIC must be 1 or 0/)
      expect(r.out(), value).toBe('')
    }
  })

  it('starts with a key and a list of sites, and says that it is public', async () => {
    const key = newKey()
    const r = await run({ DIPPER_PUBLIC: '1', DIPPER_KEY: key, DIPPER_ORIGINS: 'https://dipper.example.com' })
    await started(r)
    expect(r.lines()[0]).toMatchObject({ event: 'start', key: true, public: true, origins: ['https://dipper.example.com'] })
    expect(await listens(r.port)).toBe(true)
    expect(r.out()).not.toContain(key)
  })

  it('never prints the message of an error, which could quote a document', async () => {
    const key = newKey()
    const r = await run({ DIPPER_PUBLIC: '1', DIPPER_KEY: key, DIPPER_ORIGINS: 'https://dipper.example.com' })
    await started(r)
    writeFileSync(join(r.dataDir, 'broken.jsonl'), 'my secret diary\n')
    const link = makeToken(key, { doc: 'broken', role: 'write', exp: Math.floor(Date.now() / 1000) + 3600 })
    const ws = new WebSocket(`ws://127.0.0.1:${r.port}/ws`)
    await new Promise<void>((resolve) => ws.once('open', () => resolve()))
    ws.send(JSON.stringify({ v: PROTOCOL_VERSION, algorithm: 'fuguemax', t: 'hello', doc: 'broken', agent: 'ann', version: {}, token: link }))
    await vi.waitFor(() => expect(r.out()).toContain('"event":"failure"'), { timeout: 5000, interval: 10 })
    r.child.kill('SIGTERM')
    expect(await r.exited()).toBe(0)
    expect(r.err()).toBe('')
    expect(r.out()).not.toContain('secret')
    expect(r.out()).not.toContain(link)
    expect(r.out()).not.toContain(key)
    expect(r.lines().map((line) => line.event)).toEqual(['start', 'failure', 'stop'])
  })

  it('counts "0" and an empty value as not public', async () => {
    for (const value of ['0', '']) {
      const r = await run({ DIPPER_PUBLIC: value })
      await started(r)
      expect(r.lines()[0], value).toMatchObject({ event: 'start', public: false })
    }
  })
})
