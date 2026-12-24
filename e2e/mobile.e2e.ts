import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import type { BrowserContext, Page } from '@playwright/test'
import { startServer } from '../packages/server/src/server.ts'
import type { RunningServer } from '../packages/server/src/server.ts'
import { buildPage } from './built-page.ts'
import { content, editorText, expectLive, newDocName, newTab, pageErrors, sameText } from './helpers.ts'

// The narrowest phone Dipper promises to fit (NFR18), and what is left of it above an on-screen keyboard.
const PHONE = { width: 360, height: 740 }
const KEYBOARD = 320
const TAP = 44

test.use({ viewport: PHONE })

let server: RunningServer
let dir: string

test.beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'dipper-mobile-'))
  buildPage(join(dir, 'page'))
  server = await startServer({ port: 0, dataDir: join(dir, 'data'), staticDir: join(dir, 'page') })
})

test.afterEach(async ({ context }) => {
  await context.close()
  expect(pageErrors.get(context) ?? [], 'uncaught errors in the pages').toEqual([])
})

test.afterAll(async () => {
  await server.close()
  rmSync(dir, { recursive: true, force: true })
})

/** Buttons a person can see now that are smaller than a fingertip, with their size. */
const smallButtons = (page: Page): Promise<string[]> =>
  page.locator('button:visible').evaluateAll(
    (buttons, tap) =>
      buttons.flatMap((button) => {
        const { width, height } = button.getBoundingClientRect()
        return width < tap || height < tap ? [`${button.textContent}: ${width} x ${height}`] : []
      }),
    TAP,
  )

const fitsAcross = async (page: Page): Promise<void> => {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 'sideways scroll in px').toBeLessThanOrEqual(0)
}

/** Fill the document with more lines than fit, with the caret behind the last word. */
const fillToTheEnd = async (page: Page): Promise<void> => {
  await content(page).tap()
  await page.keyboard.insertText(`${Array.from({ length: 60 }, (_, i) => `line ${i}`).join('\n')}\nthe end`)
  await expect(page.locator('.cm-line', { hasText: 'the end' })).toBeInViewport({ ratio: 1 })
}

/** The bottom edge of the line the caret is on, in px from the top of the screen. */
const caretLineBottom = async (page: Page): Promise<number> => {
  const box = await page.locator('.cm-line', { hasText: 'the end' }).boundingBox()
  return box === null ? Infinity : box.y + box.height
}

// The built page is what a friend opens. The dev page has more controls to fit.
for (const which of ['built', 'dev'] as const) {
  const open = async (context: BrowserContext, docName: string): Promise<Page> => {
    const page = await newTab(context)
    await page.goto(`${which === 'built' ? `http://127.0.0.1:${server.port}` : ''}/?doc=${docName}`)
    await expectLive(page)
    return page
  }

  test(`${which} page: a phone shows the status and the editor with no sideways scroll, and typed text reaches a second page`, async ({ context, browserName }) => {
    // What Safari on an iPhone says. WebKit says it by itself on a Mac and not on Linux.
    if (browserName === 'webkit') await context.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: false }))
    const docName = newDocName()
    const a = await open(context, docName)
    const b = await open(context, docName)

    await fitsAcross(a)
    expect(await smallButtons(a)).toEqual([])
    await expect(a.locator('#status')).toBeInViewport({ ratio: 1 })

    // Safari on an iPhone gets a hint on the first visit. Closed, it takes no room.
    const hint = a.locator('#install-hint')
    if (which === 'built' && browserName === 'webkit') {
      await expect(hint).toBeInViewport({ ratio: 1 })
      await hint.getByRole('button').tap()
    }
    await expect(hint).toBeHidden()

    // One line of controls, then the editor down to the bottom edge.
    const editor = (await a.locator('#editor').boundingBox())!
    expect(editor.y).toBeLessThan(130)
    expect(editor.y + editor.height).toBeGreaterThan(PHONE.height - 24)
    expect(editor.y + editor.height).toBeLessThanOrEqual(PHONE.height)

    await content(a).tap()
    await content(a).pressSequentially('from a phone')
    await expect.poll(() => editorText(b)).toBe('from a phone')
    expect(await sameText(a, b)).toBe('from a phone')
  })

  test(`${which} page: the menu holds the other controls`, async ({ context }) => {
    const page = await open(context, newDocName())
    const menu = page.getByRole('button', { name: 'Menu' })
    const remove = page.locator('#delete-doc')
    await expect(remove).toBeHidden()
    await expect(menu).toHaveAttribute('aria-expanded', 'false')

    await menu.tap()
    await expect(menu).toHaveAttribute('aria-expanded', 'true')
    await expect(remove).toBeInViewport({ ratio: 1 })
    await expect(page.locator('#status')).toBeInViewport({ ratio: 1 })
    if (which === 'dev') {
      await expect(page.locator('#offline')).toBeInViewport({ ratio: 1 })
      await expect(page.locator('#fact-ordering')).toBeVisible()
      await expect(page.locator('#second-tab')).toBeVisible()
    }
    await fitsAcross(page)
    expect(await smallButtons(page)).toEqual([])

    await menu.tap()
    await expect(remove).toBeHidden()
  })

  test(`${which} page: Undo and Redo work by touch, in both pages, and keep the keyboard open`, async ({ context }) => {
    const docName = newDocName()
    const a = await open(context, docName)
    const b = await open(context, docName)
    const undo = a.getByRole('button', { name: 'Undo' })
    const redo = a.getByRole('button', { name: 'Redo' })
    await expect(undo).toBeDisabled()
    await expect(redo).toBeDisabled()

    await content(a).tap()
    await content(a).pressSequentially('hello')
    await expect.poll(() => editorText(b)).toBe('hello')
    // Text from someone else is not this page's to undo.
    await expect(b.locator('#undo')).toBeDisabled()

    await undo.tap()
    await expect.poll(() => editorText(b)).toBe('')
    expect(await editorText(a)).toBe('')
    await expect(undo).toBeDisabled()
    await expect(redo).toBeEnabled()
    // An on-screen keyboard is open for as long as the editor has the focus.
    await expect(content(a)).toBeFocused()

    await redo.tap()
    await expect.poll(() => editorText(b)).toBe('hello')
    expect(await editorText(a)).toBe('hello')
    await expect(undo).toBeEnabled()
    await expect(redo).toBeDisabled()
    await expect(content(a)).toBeFocused()
  })

  test(`${which} page: a keyboard that makes the page shorter does not hide the caret`, async ({ context }) => {
    const page = await open(context, newDocName())
    await fillToTheEnd(page)
    await page.setViewportSize({ width: PHONE.width, height: PHONE.height - KEYBOARD })
    await expect.poll(() => caretLineBottom(page)).toBeLessThanOrEqual(PHONE.height - KEYBOARD)
    await expect(page.locator('#status')).toBeInViewport({ ratio: 1 })
  })
}

test('a keyboard laid over the page, as on an iPhone, does not hide the caret or the status', async ({ context }) => {
  // iOS keeps the page as tall as it was and only makes the visual viewport smaller. No emulator does that, so the
  // page gets a visual viewport the test can change.
  await context.addInitScript(() => {
    const fake = Object.assign(new EventTarget(), { width: innerWidth, height: innerHeight, offsetTop: 0, offsetLeft: 0, scale: 1 })
    Object.defineProperty(window, 'visualViewport', { value: fake })
  })
  const page = await newTab(context)
  await page.goto(`/?doc=${newDocName()}`)
  await expectLive(page)
  await fillToTheEnd(page)

  const keyboard = (height: number, offsetTop: number): Promise<void> =>
    page.evaluate(
      (to) => {
        Object.assign(window.visualViewport!, to)
        window.visualViewport!.dispatchEvent(new Event('resize'))
      },
      { height, offsetTop },
    )
  // Safari also moves the visible part down the page.
  await keyboard(PHONE.height - KEYBOARD, 50)
  await expect.poll(() => caretLineBottom(page)).toBeLessThanOrEqual(PHONE.height - KEYBOARD + 50)
  expect((await page.locator('#status').boundingBox())!.y).toBeGreaterThanOrEqual(50)

  await keyboard(PHONE.height, 0)
  await expect.poll(async () => {
    const box = (await page.locator('#editor').boundingBox())!
    return box.y + box.height
  }).toBeGreaterThan(PHONE.height - 24)
})

test('the start page fits a phone, with a document in its list', async ({ context }) => {
  const page = await newTab(context)
  await page.goto(`/?doc=${newDocName()}`)
  await expectLive(page)
  await page.goto('/')
  await expect(page.locator('.doc-row')).toHaveCount(1)
  await fitsAcross(page)
  expect(await smallButtons(page)).toEqual([])
})
