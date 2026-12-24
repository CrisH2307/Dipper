import { expect, test } from '@playwright/test'
import { content, editorText, expectLive, newDocName, newTab, openTab, pageErrors, sameText, savedCopies, shortId, storedOps } from './helpers.ts'
import { openLink } from './link.ts'
import { relayPort } from './ports.ts'

test.afterEach(({ context }) => {
  expect(pageErrors.get(context) ?? [], 'uncaught errors in the pages').toEqual([])
})

test('a tab whose connection drops keeps its edits, keeps retrying, and catches up when the relay answers again', async ({ context }) => {
  const link = await openLink(relayPort())
  try {
    const docName = newDocName()
    const a = await openTab(context, docName)
    // Tab B reaches the relay through the link, so the test can cut B off and leave A connected.
    const b = await openTab(context, docName, `&relay=${encodeURIComponent(link.url)}`)
    await expect(b.locator('#fact-relay')).toHaveText(link.url)

    await content(a).pressSequentially('base ')
    await expect.poll(() => editorText(b)).toBe('base ')
    for (let i = 0; i < 'base '.length; i++) await content(b).press('ArrowRight')
    await content(b).pressSequentially('one ')
    await expect.poll(() => editorText(a)).toBe('base one ')
    await expect(a.locator('#people .person')).toHaveText([await shortId(b)])
    // Both carets at the end of the text, whichever side of "one " the caret of A was left on.
    for (let i = 0; i < 'one '.length; i++) await content(a).press('ArrowRight')

    await link.cut()
    // The page was not told to go offline. Its socket ended, so it is trying again.
    await expect(b.locator('#status')).toHaveAttribute('data-status', 'connecting')
    // The relay saw the connection end and told the other tab.
    await expect(a.locator('#people')).toHaveText('Nobody else has this document open.')

    // Both sides type at the same place while they cannot hear each other.
    await content(b).pressSequentially('kept')
    await content(a).pressSequentially('AAAA')
    await expect.poll(() => editorText(b)).toBe('base one kept')
    await expect(b.locator('#pending')).toHaveText('4 local ops not acknowledged yet.')
    await expect.poll(() => storedOps(b)).toBe(4)
    // After a few failed tries the page says what it is waiting for.
    await expect(b.locator('#notice')).toContainText(`No answer from the relay at ${link.url} yet.`)
    await expect(b.locator('#status')).toHaveAttribute('data-status', 'connecting')
    expect(await editorText(a)).toBe('base one AAAA')

    await link.restore()
    // The wait between tries has grown to as much as five seconds by now.
    await expect(b.locator('#status')).toHaveAttribute('data-status', 'live', { timeout: 20_000 })
    await expectLive(b)
    // Each run of four stays in one piece, in the same order in both tabs.
    expect(await sameText(a, b)).toMatch(/^base one (keptAAAA|AAAAkept)$/)
    await expect(b.locator('#notice')).toBeHidden()
    await expect(b.locator('#pending')).toHaveText('Every local op is acknowledged by the relay.')
    await expect(a.locator('#pending')).toHaveText('Every local op is acknowledged by the relay.')
    await expect.poll(() => storedOps(b)).toBe(0)
    await expect(a.locator('#people .person')).toHaveText([await shortId(b)])
  } finally {
    await link.cut()
  }
})

test('a page that is shown again connects at once, does it once, and stays offline when it was switched off', async ({ context }) => {
  const page = await newTab(context)
  let attempts = 0
  let hangUp = (): void => {}
  await page.routeWebSocket((url) => url.port === String(relayPort()), (socket) => {
    attempts++
    socket.connectToServer()
    hangUp = () => void socket.close()
  })
  // The clock of the page stands still, so no retry comes from waiting.
  await page.clock.install()
  await page.goto(`/?doc=${newDocName()}`)
  await expectLive(page)
  await page.clock.pauseAt(Date.now() + 60_000)
  const status = page.locator('#status')

  const wake = {
    'shown again': () => document.dispatchEvent(new Event('visibilitychange')),
    'back from the back forward cache': () => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })),
    'online again': () => window.dispatchEvent(new Event('online')),
  }
  for (const [what, event] of Object.entries(wake)) {
    hangUp()
    await expect(status, what).toHaveAttribute('data-status', 'connecting')
    const before = attempts
    await page.evaluate(event)
    await expect(status, what).toHaveAttribute('data-status', 'live')
    expect(attempts - before, what).toBe(1)
  }

  // A phone that wakes up sends several of them in a row.
  hangUp()
  await expect(status).toHaveAttribute('data-status', 'connecting')
  const before = attempts
  await page.evaluate(() => {
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
    window.dispatchEvent(new Event('online'))
  })
  await expect(status).toHaveAttribute('data-status', 'live')
  expect(attempts - before).toBe(1)

  await page.locator('#offline').click()
  await expect(status).toHaveAttribute('data-status', 'offline')
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await expect(status).toHaveAttribute('data-status', 'offline')
  expect(attempts - before).toBe(1)
})

test('a document opened before shows its text with no relay, takes edits, and sends them when the relay is back', async ({ context }) => {
  const link = await openLink(relayPort())
  try {
    const docName = newDocName()
    const a = await openTab(context, docName, `&relay=${encodeURIComponent(link.url)}`)
    await a.locator('#title').fill('Trip')
    await a.locator('#title').press('Enter')
    await content(a).pressSequentially('kept here ')
    await expect.poll(() => savedCopies(a)).toContain('kept here ')
    await expect.poll(() => storedOps(a)).toBe(0)

    await link.cut()
    await a.reload()
    await expect.poll(() => editorText(a)).toBe('kept here ')
    await expect(a.locator('#title')).toHaveValue('Trip')
    await expect(a.locator('#status')).toHaveAttribute('data-status', 'connecting')
    // What the copy holds came from the relay, so none of it counts as unsent.
    await expect(a.locator('#pending')).toHaveAttribute('data-count', '0')
    await expect(a.locator('#notice')).toContainText('This is the text from your last visit')
    await content(a).pressSequentially('and more ')
    await expect.poll(() => editorText(a)).toBe('and more kept here ')

    // The edits made with no relay are there after one more reload with no relay, on top of the copy.
    await expect.poll(() => storedOps(a)).toBe('and more '.length)
    await a.reload()
    await expect.poll(() => editorText(a)).toBe('and more kept here ')

    await link.restore()
    await expectLive(a)
    const b = await openTab(context, docName)
    await expect.poll(() => editorText(b)).toBe('and more kept here ')
    await expect.poll(() => storedOps(a)).toBe(0)
  } finally {
    await link.cut()
  }
})

test('the storage of an older page is kept: its unsent edits are sent and its documents are still listed', async ({ context }) => {
  const docName = newDocName()
  const page = await newTab(context)
  // A page of this site that runs none of Dipper's code, to make the database as version 2 of the storage had it.
  await page.route('**/blank', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>blank</title>' }))
  await page.goto('/blank')
  await page.evaluate(
    (scope) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open('dipper-offline', 2)
        open.onupgradeneeded = () => {
          open.result.createObjectStore('ops', { keyPath: ['scope', 'agent', 'seq'] })
          open.result.createObjectStore('docs', { keyPath: 'id' })
        }
        open.onerror = () => reject(new Error(String(open.error)))
        open.onsuccess = () => {
          const db = open.result
          const tx = db.transaction(['ops', 'docs'], 'readwrite')
          const op = { kind: 'ins', id: { agent: 'olderpage', seq: 0 }, parents: [], lamport: 1, pos: 0, content: 'Q', originLeft: null, originRight: null }
          tx.objectStore('ops').put({ scope, agent: 'olderpage', seq: 0, op })
          tx.objectStore('docs').put({ id: 'older-doc', title: 'From before', lastOpened: 1, link: `${location.origin}/?doc=older-doc` })
          tx.oncomplete = () => {
            db.close()
            resolve()
          }
          tx.onerror = () => reject(new Error(String(tx.error)))
        }
      }),
    `ws://localhost:${relayPort()}|${docName}|fuguemax`,
  )

  await page.goto(`/?doc=${docName}`)
  await expectLive(page)
  await expect.poll(() => editorText(page)).toBe('Q')
  await expect.poll(() => storedOps(page)).toBe(0)
  await expect.poll(() => savedCopies(page)).toContain('Q')
  await page.goto('/')
  await expect(page.locator('#doc-list .doc-link').filter({ hasText: 'From before' })).toBeVisible()
})

test('a page that is hidden saves its copy at once, and never with an edit that the relay has not confirmed', async ({ context }) => {
  const link = await openLink(relayPort())
  try {
    const page = await openTab(context, newDocName(), `&relay=${encodeURIComponent(link.url)}`)
    const hide = (): Promise<void> =>
      page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
    await content(page).pressSequentially('one ')
    await expect.poll(() => savedCopies(page)).toContain('one ')
    // The next save by the clock is half a minute away.
    await content(page).pressSequentially('two ')
    await expect(page.locator('#pending')).toHaveAttribute('data-count', '0')
    await hide()
    await expect.poll(() => savedCopies(page)).toContain('two ')

    await link.cut()
    await expect(page.locator('#status')).toHaveAttribute('data-status', 'connecting')
    await content(page).pressSequentially('unsent ')
    await expect.poll(() => storedOps(page)).toBe('unsent '.length)
    await hide()
    // A second hide is written after the first one, if there was anything to write.
    await page.waitForTimeout(500)
    expect(await savedCopies(page)).not.toContain('unsent')
  } finally {
    await link.cut()
  }
})
