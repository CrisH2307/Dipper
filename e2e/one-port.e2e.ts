import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, test } from '@playwright/test'
import { startServer } from '../packages/server/src/server.ts'
import type { RunningServer } from '../packages/server/src/server.ts'
import { content, editorText, expectLive, newDocName, newTab, pageErrors, sameText } from './helpers.ts'

/**
 * The deployed shape: the page is built once, and the relay serves it, its
 * own socket and the health check on one port. Every other browser test runs
 * the dev pages from Vite with the relay on a second port.
 */
let server: RunningServer
let dir: string

test.beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'dipper-one-port-'))
  // The same build as `npm run build:client`, into a folder of this test.
  const vitePackage = createRequire(import.meta.url).resolve('vite/package.json')
  const viteBin = join(dirname(vitePackage), (JSON.parse(readFileSync(vitePackage, 'utf8')) as { bin: { vite: string } }).bin.vite)
  execFileSync(process.execPath, [viteBin, 'build', 'packages/client', '--outDir', join(dir, 'page'), '--emptyOutDir', '--logLevel', 'error'], { stdio: 'inherit' })
})

test.beforeEach(async () => {
  server = await startServer({ port: 0, dataDir: join(dir, 'data'), staticDir: join(dir, 'page') })
})

test.afterEach(async ({ context }) => {
  await context.close()
  await server.close()
  expect(pageErrors.get(context) ?? [], 'uncaught errors in the pages').toEqual([])
})

test.afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

test('two tabs of the built page, served by the relay, edit one document through /ws on the same address', async ({ context }) => {
  const origin = `http://127.0.0.1:${server.port}`
  const docName = newDocName()
  const sockets: string[] = []

  const open = async (): Promise<Awaited<ReturnType<typeof newTab>>> => {
    const page = await newTab(context)
    page.on('websocket', (ws) => sockets.push(ws.url()))
    await page.goto(`${origin}/?doc=${docName}`)
    await expectLive(page)
    return page
  }
  const a = await open()
  const b = await open()

  await content(a).pressSequentially('one port ')
  await expect.poll(() => editorText(b)).toBe('one port ')
  // The caret of the second tab is still at the start, so its text goes in front.
  await content(b).pressSequentially('for all, ')
  await expect.poll(() => editorText(a)).toContain('for all, ')
  expect(await sameText(a, b)).toBe('for all, one port ')

  // The address named no relay: each page found it on its own address.
  expect(sockets).toEqual([`ws://127.0.0.1:${server.port}/ws`, `ws://127.0.0.1:${server.port}/ws`])

  // What ships is the editor alone: the built page links to no study page.
  await expect(a.locator('a[href*="compare"], a[href*="lab"]')).toHaveCount(0)

  const health = await a.request.get(`${origin}/healthz`)
  expect(health.status()).toBe(200)
  expect(await health.json()).toEqual({ ok: true })

  // A reload gets the text back from the relay, over the same one address.
  await a.reload()
  await expectLive(a)
  await expect.poll(() => editorText(a)).toBe('for all, one port ')
})
