import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, expect, test } from '@playwright/test'
import type { BrowserContext, Page } from '@playwright/test'
import { startServer } from '../packages/server/src/server.ts'
import type { RunningServer } from '../packages/server/src/server.ts'
import { writeWorker } from '../packages/client/shell-build.ts'
import { buildPage } from './built-page.ts'
import { editorText, expectLive, content, newDocName, newTab, pageErrors, savedCopies } from './helpers.ts'

/**
 * Installing Dipper: the manifest and icons, the shell worker, and what a
 * visit with no network shows. The page is built once, and each test serves a
 * copy of it, so a test may change its files.
 *
 * The iPhone tests are not run on an iPhone: Chromium says it is one, by its
 * name and by `navigator.standalone`, which is what the page looks at.
 */
let built: string
let dir: string

test.beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'dipper-install-'))
  built = join(dir, 'built')
  buildPage(built)
})

test.afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

test.afterEach(async ({ context }) => {
  await context.close()
  expect(pageErrors.get(context) ?? [], 'uncaught errors in the pages').toEqual([])
})

/** A relay that serves its own copy of the built page. `stop` may be called more than once. */
const serve = async (name: string): Promise<{ server: RunningServer; origin: string; stop: () => Promise<void>; again: () => Promise<void> }> => {
  const staticDir = join(dir, name)
  cpSync(built, staticDir, { recursive: true })
  const dataDir = join(dir, `data-${name}`)
  let server = await startServer({ port: 0, dataDir, staticDir })
  const { port } = server
  let stopped = false
  return {
    server,
    origin: `http://127.0.0.1:${port}`,
    stop: async () => {
      if (stopped) return
      stopped = true
      await server.close()
    },
    /** The same address and documents, after a `stop`. */
    again: async () => {
      server = await startServer({ port, dataDir, staticDir })
      stopped = false
    },
  }
}

/** The names of the caches of this origin, and the addresses each one holds. */
const cacheContents = (page: Page): Promise<{ names: string[]; urls: string[] }> =>
  page.evaluate(async () => {
    const names = await caches.keys()
    const urls: string[] = []
    for (const name of names) for (const request of await (await caches.open(name)).keys()) urls.push(request.url)
    return { names, urls }
  })

/** A tab that has loaded the page and is controlled by its worker: the first load only installs the worker. */
const controlled = async (context: BrowserContext, origin: string, docName: string): Promise<Page> => {
  const page = await newTab(context)
  await page.goto(`${origin}/?doc=${docName}`)
  await expectLive(page)
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true))
  await page.reload()
  await expectLive(page)
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true)
  return page
}

test('the manifest parses, every icon loads at its size, and Chrome finds nothing to fix', async () => {
  const { origin, stop } = await serve('manifest')
  // Chrome reports `in-incognito` for a context that is not a profile, and a test context is one. So this test uses a
  // persistent profile of its own, as a person's browser has.
  const context = await chromium.launchPersistentContext(join(dir, 'profile-manifest'), { channel: 'chromium' })
  try {
    const page = await controlled(context, origin, newDocName())
    const manifest = await page.evaluate(async () => {
      const url = new URL('./manifest.webmanifest', location.href).href
      return { url, json: await (await fetch(url)).json() }
    })
    expect(manifest.json).toMatchObject({ name: 'Dipper', short_name: 'Dipper', start_url: './', scope: './', display: 'standalone' })
    const icons = manifest.json.icons as { src: string; sizes: string; purpose: string }[]
    expect(icons.map((i) => i.sizes)).toEqual(['192x192', '512x512', '512x512'])
    expect(icons.map((i) => i.purpose)).toEqual(['any', 'any', 'maskable'])

    // Each icon, and the Apple touch icon, must load from the address the page gives, at the size it states.
    const loaded = await page.evaluate(
      (args) =>
        Promise.all(
          [...args.icons.map((i) => ({ src: i.src, want: Number(i.sizes.split('x')[0]) })), { src: document.querySelector<HTMLLinkElement>('link[rel="apple-touch-icon"]')?.href ?? '', want: 180 }].map(
            (icon) =>
              new Promise<{ src: string; want: number; width: number; height: number }>((resolve, reject) => {
                const img = new Image()
                img.onload = () => resolve({ src: icon.src, want: icon.want, width: img.naturalWidth, height: img.naturalHeight })
                img.onerror = () => reject(new Error('an icon did not load'))
                img.src = new URL(icon.src, args.base).href
              }),
          ),
        ),
      { icons, base: manifest.url },
    )
    for (const icon of loaded) expect({ src: icon.src, width: icon.width, height: icon.height }, icon.src).toEqual({ src: icon.src, width: icon.want, height: icon.want })

    // Chrome's own check. Its list is empty when the page can be installed; a context-only reason would show here too.
    const cdp = await context.newCDPSession(page)
    const { installabilityErrors } = await cdp.send('Page.getInstallabilityErrors')
    expect(installabilityErrors).toEqual([])
    expect(pageErrors.get(context) ?? [], 'uncaught errors in the pages').toEqual([])
  } finally {
    await context.close()
    await stop()
  }
})

test('after a first load the worker is active, and with the server stopped the page still shows, with no name or key in a cache', async ({ context }) => {
  const { origin, stop } = await serve('offline')
  const docName = newDocName()
  try {
    const page = await controlled(context, origin, docName)
    expect(await page.evaluate(async () => (await navigator.serviceWorker.ready).active?.state)).toBe('activated')
    const before = await cacheContents(page)
    expect(before.names.length, 'one shell cache').toBe(1)
    expect(before.names[0]).toMatch(/^dipper-shell-[0-9a-f]+$/)

    await stop()
    // A reload of the start page and of a link with a key: both come from the worker, with the server gone.
    await page.goto(`${origin}/`)
    await expect(page.locator('#start')).toBeVisible()
    await page.goto(`${origin}/?doc=${docName}#t=SECRET`)
    await expect(page.locator('#app')).toBeVisible()
    await expect(page.locator('#title')).toBeVisible()
    // The page's own request for the health check is not answered from a cache: it fails with the server gone.
    expect(await page.evaluate(() => fetch('/healthz').then(() => 'answered', () => 'refused'))).toBe('refused')

    // No cache name and no cached address holds the document name or the key.
    const after = await cacheContents(page)
    for (const text of [...after.names, ...after.urls]) {
      expect(text).not.toContain(docName)
      expect(text).not.toContain('SECRET')
      expect(text).not.toContain('healthz')
      expect(text).not.toContain('/ws')
    }
    expect(after.urls.length).toBeGreaterThan(0)
  } finally {
    await stop()
  }
})

test('a new build with one changed file: the next visit shows it, the old cache is gone, and a page left open keeps working', async ({ context }) => {
  const { origin, stop } = await serve('update')
  const docName = newDocName()
  try {
    const open = await controlled(context, origin, docName)
    const [oldName] = (await cacheContents(open)).names
    expect(oldName).toBeDefined()

    // The second build: one shell file changes, and the worker file is written again with the new hash, as the
    // build does. The server serves the folder as it is now, so it is the same address.
    const folder = join(dir, 'update')
    const manifestPath = join(folder, 'manifest.webmanifest')
    writeFileSync(manifestPath, readFileSync(manifestPath, 'utf8').replace('"Dipper"', '"Dipper v2"'))
    const newHash = await writeWorker(folder)
    const newName = `dipper-shell-${newHash}`
    expect(newName).not.toBe(oldName)

    // A visit starts the update. It is then done when only the new cache is left.
    const visit = await newTab(context)
    await visit.goto(`${origin}/?doc=${docName}`)
    await expect.poll(async () => (await cacheContents(visit)).names, { timeout: 15_000 }).toEqual([newName])

    // The page opened before the update still works: the worker did not take it over, and it loads nothing late.
    await expectLive(open)
    await content(open).pressSequentially('still here ')
    await expect.poll(() => editorText(open)).toContain('still here')

    // The visit after that shows the new file, now with the network gone: only the new cache can answer.
    await stop()
    await visit.goto(`${origin}/?doc=${docName}`)
    const shown = await visit.evaluate(() => fetch('./manifest.webmanifest').then((r) => r.text()))
    expect(shown).toContain('Dipper v2')
  } finally {
    await stop()
  }
})

test('under npm run dev the page registers no worker, and no sw.js is served', async ({ context }) => {
  // The fixture's base address is the dev server: the pages as the developer sees them.
  const page = await newTab(context)
  // Every call to `register` is written down before the page's own script runs: a failed registration leaves no
  // registration to count, so the call itself is what is checked.
  await page.addInitScript(() => {
    const container = navigator.serviceWorker
    const register = container.register.bind(container)
    ;(window as unknown as { calls: string[] }).calls = []
    container.register = (...args: Parameters<typeof register>) => {
      ;(window as unknown as { calls: string[] }).calls.push(String(args[0]))
      return register(...args)
    }
  })
  await page.goto(`/?doc=${newDocName()}`)
  await expectLive(page)
  expect(await page.evaluate(() => (window as unknown as { calls: string[] }).calls)).toEqual([])
  expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)).toBe(0)
  // The dev server falls back to its page for a name it does not have, so the test is that no script comes back.
  expect((await page.request.get('/sw.js')).headers()['content-type'] ?? '').not.toMatch(/javascript/)
})

test('with the server stopped a reload shows the last text, takes an edit, and a second page gets it later', async ({ context }) => {
  const { origin, stop, again } = await serve('text')
  const docName = newDocName()
  try {
    const page = await controlled(context, origin, docName)
    await content(page).pressSequentially('written before ')
    await expect.poll(() => savedCopies(page)).toContain('written before ')

    await stop()
    await page.reload()
    await expect.poll(() => editorText(page)).toBe('written before ')
    await content(page).pressSequentially('written offline ')
    await expect(page.locator('#pending')).not.toHaveAttribute('data-count', '0')

    await again()
    const second = await newTab(context)
    await second.goto(`${origin}/?doc=${docName}`)
    await expect.poll(() => editorText(second), { timeout: 20_000 }).toBe('written offline written before ')
  } finally {
    await stop()
  }
})

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1'

test('on an iPhone a document page names no manifest, and says once how to add the document to the Home Screen', async ({ browser }) => {
  const { origin, stop } = await serve('iphone')
  const context = await browser.newContext({ userAgent: IPHONE, viewport: { width: 360, height: 740 } })
  await context.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: false }))
  try {
    const page = await newTab(context)
    const manifest = page.locator('link[rel="manifest"]')
    const hint = page.locator('#install-hint')
    await page.goto(`${origin}/`)
    await expect(page.locator('#start')).toBeVisible()
    await expect(manifest).toHaveCount(1)
    await expect(hint).toBeHidden()

    const address = `${origin}/?doc=${newDocName()}`
    await page.goto(address)
    await expectLive(page)
    await expect(manifest).toHaveCount(0)
    await expect(hint).toContainText('Add to Home Screen')
    // The hint must not push the page out of a narrow screen.
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0)
    await hint.getByRole('button').click()
    await expect(hint).toBeHidden()

    await page.reload()
    await expectLive(page)
    await expect(hint).toBeHidden()
    expect(pageErrors.get(context) ?? [], 'uncaught errors in the pages').toEqual([])
  } finally {
    await context.close()
    await stop()
  }
})

test('opened from the Home Screen of an iPhone there is no hint, and an empty start page says how a document gets there', async ({ browser }) => {
  const { origin, stop } = await serve('home-screen')
  const context = await browser.newContext({ userAgent: IPHONE })
  await context.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }))
  try {
    const page = await newTab(context)
    await page.goto(`${origin}/`)
    await expect(page.locator('#doc-empty')).toContainText('Safari')
    await page.goto(`${origin}/?doc=${newDocName()}`)
    await expectLive(page)
    await expect(page.locator('#install-hint')).toBeHidden()
  } finally {
    await context.close()
    await stop()
  }
})

for (const kept of [true, false]) {
  test(`the page asks the browser once to keep its storage, and ${kept ? 'says nothing when it does' : 'says so when it may be cleared'}`, async ({ context }) => {
    const { origin, stop, again } = await serve(`storage-${kept}`)
    try {
      const page = await newTab(context)
      await page.addInitScript((answer) => {
        ;(window as unknown as { asked: number }).asked = 0
        StorageManager.prototype.persisted = async () => false
        StorageManager.prototype.persist = async () => {
          ;(window as unknown as { asked: number }).asked++
          return answer
        }
      }, kept)
      await page.goto(`${origin}/?doc=${newDocName()}`)
      await expectLive(page)
      await expect.poll(() => page.evaluate(() => (window as unknown as { asked: number }).asked)).toBe(1)
      if (kept) await expect(page.locator('#storage')).toBeHidden()
      else {
        await expect(page.locator('#storage')).toBeVisible()
        await expect(page.locator('#storage')).toContainText('may clear')
      }
      // A connection that comes back is no reason to ask again.
      await stop()
      await expect(page.locator('#status')).toHaveAttribute('data-status', 'connecting')
      await again()
      await expectLive(page)
      expect(await page.evaluate(() => (window as unknown as { asked: number }).asked)).toBe(1)
    } finally {
      await stop()
    }
  })
}
