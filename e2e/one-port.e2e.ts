import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import type { Role } from '../packages/core/src/index.ts'
import { linkFor } from '../packages/server/src/link.ts'
import { startServer } from '../packages/server/src/server.ts'
import type { RunningServer } from '../packages/server/src/server.ts'
import { buildPage } from './built-page.ts'
import { content, editorText, expectLive, newDocName, newTab, pageErrors, sameText, savedCopies } from './helpers.ts'

/**
 * The deployed shape: the page is built once, and the relay serves it, its
 * own socket and the health check on one port. Every other browser test runs
 * the dev pages from Vite with the relay on a second port.
 */
let server: RunningServer
let dir: string

test.beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'dipper-one-port-'))
  buildPage(join(dir, 'page'))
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
    await expect(reader.locator('#undo')).toBeDisabled()
    await expect(reader.locator('#redo')).toBeDisabled()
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

test('with no relay, a copy opens only with the link it was saved with, and that link decides what the page may do', async ({ context }) => {
  // A key made for this run alone. It is in no file.
  const key = randomBytes(32).toString('base64')
  const keyed = await startServer({ port: 0, dataDir: join(dir, 'data-copies'), staticDir: join(dir, 'page'), key })
  try {
    const base = `http://127.0.0.1:${keyed.port}`
    const link = (role: Role, doc: string): string => linkFor({ key, base, doc, role, days: 1, now: Date.now() }).link
    let reachable = true
    // The page still loads. Its socket is refused, as on a phone with no signal.
    await context.routeWebSocket(/\/ws$/, (socket) => {
      if (reachable) socket.connectToServer()
      else void socket.close()
    })
    const page = await newTab(context)

    const written = newDocName()
    const writer = link('write', written)
    await page.goto(writer)
    await expectLive(page)
    await content(page).pressSequentially('by a writer ')
    await expect.poll(() => savedCopies(page)).toContain('by a writer ')
    const seed = await newTab(context)
    const read = newDocName()
    await seed.goto(link('owner', read))
    await expectLive(seed)
    await content(seed).pressSequentially('for readers ')
    await seed.close()
    const reader = link('read', read)
    const readPage = await newTab(context)
    await readPage.goto(reader)
    await expectLive(readPage)
    await expect.poll(() => savedCopies(readPage)).toContain('for readers ')

    reachable = false
    // A writer reads and types.
    await page.reload()
    await expect.poll(() => editorText(page)).toBe('by a writer ')
    await expect(page.locator('#delete-doc')).toBeHidden()
    await content(page).pressSequentially('offline ')
    await expect.poll(() => editorText(page)).toBe('offline by a writer ')
    // A reader reads.
    await readPage.reload()
    await expect.poll(() => editorText(readPage)).toBe('for readers ')
    await content(readPage).click()
    await readPage.keyboard.type('xyz')
    expect(await editorText(readPage)).toBe('for readers ')
    // The same document with another key, and with none: nothing of it shows.
    for (const address of [link('read', written), `${base}/?doc=${written}`]) {
      const other = await newTab(context)
      await other.goto(address)
      await expect(other.locator('#status')).toHaveAttribute('data-status', 'connecting')
      await expect(other.locator('#notice')).toContainText('No answer from the relay')
      expect(await editorText(other)).toBe('')
      await other.close()
    }

    reachable = true
    await expectLive(page)
    const check = await newTab(context)
    await check.goto(link('read', written))
    await expect.poll(() => editorText(check)).toBe('offline by a writer ')
  } finally {
    await keyed.close()
  }
})

test('a copy goes when its document is deleted by anyone, and when it is taken off the list', async ({ context }) => {
  const origin = `http://127.0.0.1:${server.port}`
  const open = async (doc: string, text: string): Promise<Awaited<ReturnType<typeof newTab>>> => {
    const page = await newTab(context)
    await page.goto(`${origin}/?doc=${doc}`)
    await expectLive(page)
    await content(page).pressSequentially(text)
    await expect.poll(() => savedCopies(page)).toContain(text)
    return page
  }
  const [first, second, third] = [newDocName(), newDocName(), newDocName()]
  const a = await open(first, 'alpha')
  const b = await open(second, 'bravo')
  const c = await open(third, 'charlie')

  // Deleted in the document itself.
  a.on('dialog', (dialog) => void dialog.accept())
  await a.locator('#delete-doc').click()
  await expect(a.locator('#start')).toBeVisible()
  await expect.poll(() => savedCopies(a)).not.toContain('alpha')
  expect(await savedCopies(a)).toContain('bravo')

  // Deleted from the start page, with no tab open on it.
  await b.close()
  await a.reload()
  await a.locator(`[data-doc="${second}"] .doc-delete`).click()
  await expect.poll(() => savedCopies(a)).not.toContain('bravo')
  expect(await savedCopies(a)).toContain('charlie')

  // Taken off this device's list. The document itself stays.
  await c.close()
  await a.locator(`[data-doc="${third}"] .doc-remove`).click()
  await expect.poll(() => savedCopies(a)).toBe('')
})

test('a relay that lost the document does not lock out a page that has a copy: the page says so, and a reload opens what the relay has', async ({ context }) => {
  const docName = newDocName()
  const page = await newTab(context)
  const first = await startServer({ port: 0, dataDir: join(dir, 'data-before'), staticDir: join(dir, 'page') })
  await page.goto(`http://127.0.0.1:${first.port}/?doc=${docName}`)
  await expectLive(page)
  await content(page).pressSequentially('only here')
  await expect.poll(() => savedCopies(page)).toContain('only here')
  await first.close()
  // The same address, with none of the documents.
  const second = await startServer({ port: first.port, dataDir: join(dir, 'data-after'), staticDir: join(dir, 'page') })
  try {
    await page.reload()
    await expect(page.locator('#notice')).toContainText('The relay lacks text that this page shows')
    expect(await editorText(page)).toBe('only here')
    await expect.poll(() => savedCopies(page)).toBe('')
    await page.reload()
    await expectLive(page)
    expect(await editorText(page)).toBe('')
  } finally {
    await second.close()
  }
})

test('a copy goes when the relay no longer takes the key of its link, and the page then takes no edits', async ({ context }) => {
  const [key, next] = [randomBytes(32).toString('base64'), randomBytes(32).toString('base64')]
  const page = await newTab(context)
  const first = await startServer({ port: 0, dataDir: join(dir, 'data-old-key'), staticDir: join(dir, 'page'), key })
  await page.goto(linkFor({ key, base: `http://127.0.0.1:${first.port}`, doc: newDocName(), role: 'write', days: 1, now: Date.now() }).link)
  await expectLive(page)
  await content(page).pressSequentially('for this key')
  await expect.poll(() => savedCopies(page)).toContain('for this key')
  await first.close()
  const second = await startServer({ port: first.port, dataDir: join(dir, 'data-old-key'), staticDir: join(dir, 'page'), key: next })
  try {
    await page.reload()
    await expect(page.locator('#status')).toHaveAttribute('data-status', 'refused')
    await expect.poll(() => savedCopies(page)).toBe('')
    await expect(content(page)).toHaveAttribute('contenteditable', 'false')
  } finally {
    await second.close()
  }
})
