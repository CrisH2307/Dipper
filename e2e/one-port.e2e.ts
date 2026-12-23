import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, test } from '@playwright/test'
import type { Role } from '../packages/core/src/index.ts'
import { linkFor } from '../packages/server/src/link.ts'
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

test('on a relay with a key, a link decides what its page may do: own, write, read, or nothing', async ({ context }) => {
  // A key made for this run alone. It is in no file.
  const key = randomBytes(32).toString('base64')
  const keyed = await startServer({ port: 0, dataDir: join(dir, 'data-keyed'), staticDir: join(dir, 'page'), key })
  try {
    const base = `http://127.0.0.1:${keyed.port}`
    const docName = newDocName()
    const link = (role: Role, doc = docName): string => linkFor({ key, base, doc, role, days: 1, now: Date.now() }).link
    const open = async (address: string): Promise<Awaited<ReturnType<typeof newTab>>> => {
      const page = await newTab(context)
      await page.goto(address)
      return page
    }

    // The owner's link: the page as it always was, Delete included.
    const owner = await open(link('owner'))
    await expectLive(owner)
    await expect(owner.locator('#delete-doc')).toBeVisible()
    await expect(owner.locator('#notice')).toBeHidden()
    await content(owner).pressSequentially('from the owner ')

    // A writer's link: edits and the title, no Delete.
    const writer = await open(link('write'))
    await expectLive(writer)
    await expect.poll(() => editorText(writer)).toBe('from the owner ')
    await expect(writer.locator('#delete-doc')).toBeHidden()
    await expect(writer.locator('#title')).toBeEnabled()
    // The caret of a tab that just opened is at the start, so its text goes in front.
    await content(writer).pressSequentially('and a writer ')
    await expect.poll(() => editorText(owner)).toBe('and a writer from the owner ')

    // A reader's link: the text, a line that says so, and nothing to change it with.
    const reader = await open(link('read'))
    await expectLive(reader)
    await expect.poll(() => editorText(reader)).toBe('and a writer from the owner ')
    await expect(reader.locator('#notice')).toContainText('Your link can read this document. It cannot change it.')
    await expect(reader.locator('#title')).toBeDisabled()
    await expect(reader.locator('#delete-doc')).toBeHidden()
    await content(reader).click()
    await reader.keyboard.type('xyz')
    await reader.keyboard.press('Enter')
    await reader.keyboard.press('Backspace')
    await reader.keyboard.press('ControlOrMeta+z')
    // What the owner types next still arrives, and the reader's keys changed nothing anywhere.
    await content(owner).pressSequentially('!')
    await expect.poll(() => editorText(reader)).toBe('and a writer from the owner !')
    expect(await sameText(owner, writer, reader)).toBe('and a writer from the owner !')
    // A reader that had sent an edit would have been cut off by the relay.
    await expectLive(reader)

    // No key: the relay sends nothing of the document, and the page says what is needed.
    const stranger = await open(`${base}/?doc=${docName}`)
    await expect(stranger.locator('#status')).toHaveAttribute('data-status', 'refused')
    await expect(stranger.locator('#notice')).toContainText('This document opens only from a link that carries a key.')
    expect(await editorText(stranger)).toBe('')

    // The key of a link to another document does not open this one.
    const wrong = await open(`${base}/?doc=${docName}${new URL(link('owner', newDocName())).hash}`)
    await expect(wrong.locator('#status')).toHaveAttribute('data-status', 'refused')
    await expect(wrong.locator('#notice')).toContainText('The key in this link is not valid for this document.')
    expect(await editorText(wrong)).toBe('')

    // The same document with a better link, in the same tab: only the part after "#" changes, and the page
    // loads again by itself to use the new key.
    await reader.goto(link('write'))
    await expect(reader.locator('#title')).toBeEnabled()
    await expectLive(reader)
    await expect(reader.locator('#notice')).toBeHidden()
    await content(reader).pressSequentially('now a writer: ')
    await expect.poll(() => editorText(owner)).toBe('now a writer: and a writer from the owner !')
  } finally {
    await keyed.close()
  }
})
