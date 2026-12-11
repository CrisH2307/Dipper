import { rm } from 'node:fs/promises'
import { expect, test } from '@playwright/test'
import type { FrameLocator } from '@playwright/test'
import { content, editorText, expectLive, newDocName, remoteSelectionText, sameText } from './helpers.ts'

/**
 * Not a test of its own: the checks are in the `*.e2e.ts` files. This plays
 * the main features slowly and records them, so a person can watch what the
 * tests check. Run it with `npm run walkthrough`. The video and the pictures
 * land in `walkthrough/`.
 *
 * One window shows two frames side by side, each with the editor page, so
 * one video holds both. Frames of one origin share IndexedDB and each has a
 * WebSocket of its own, as two tabs do. A window has one keyboard, so "both
 * type at once" is played as alternating keystrokes.
 */
const OUT = 'walkthrough'
const SIZE = { width: 1600, height: 900 }
/** Pause between keystrokes, and between steps, slow enough to follow. */
const KEY_MS = 70
const STEP_MS = 1800

const hostPage = (docName: string): string => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Dipper walkthrough</title>
    <style>
      body { margin: 0; height: 100vh; display: grid; grid-template-rows: auto 1fr; font: 16px system-ui, sans-serif; background: #111; }
      #caption { padding: 14px 20px; min-height: 30px; color: #fff; font-size: 24px; }
      #panes { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; min-height: 0; }
      .pane { display: grid; grid-template-rows: auto 1fr; background: #fff; min-height: 0; }
      .pane h2 { margin: 0; padding: 6px 14px; font-size: 15px; background: #dde3ea; }
      iframe { border: 0; width: 100%; height: 100%; }
    </style>
  </head>
  <body>
    <div id="caption"></div>
    <div id="panes">
      <div class="pane"><h2>Tab A</h2><iframe id="a" title="Tab A" src="/?doc=${docName}"></iframe></div>
      <div class="pane"><h2>Tab B</h2><iframe id="b" title="Tab B" src="/?doc=${docName}"></iframe></div>
    </div>
  </body>
</html>`

test('walkthrough: two tabs, carets, offline edits and a reload', async ({ browser, baseURL }) => {
  test.setTimeout(180_000)
  await rm(OUT, { recursive: true, force: true })
  const context = await browser.newContext({ ...(baseURL === undefined ? {} : { baseURL }), viewport: SIZE, recordVideo: { dir: OUT, size: SIZE } })
  const page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))

  try {
    const docName = newDocName()
    await page.route('**/walkthrough-host', (route) => route.fulfill({ contentType: 'text/html', body: hostPage(docName) }))
    await page.goto('/walkthrough-host')
    const a = page.frameLocator('#a')
    const b = page.frameLocator('#b')

    let shots = 0
    const step = async (caption: string): Promise<void> => {
      await page.locator('#caption').evaluate((node, text) => (node.textContent = text), caption)
      await page.waitForTimeout(STEP_MS)
    }
    const shot = async (name: string): Promise<void> => {
      shots += 1
      await page.screenshot({ path: `${OUT}/${shots}-${name}.png` })
    }
    const type = (tab: FrameLocator, text: string): Promise<void> => content(tab).pressSequentially(text, { delay: KEY_MS })

    await step('1. Two tabs open the same document through the relay.')
    await expectLive(a)
    await expectLive(b)

    await step('2. Tab A types. Tab B shows the text and the caret of tab A.')
    await type(a, 'Hello from tab A.')
    await expect.poll(() => editorText(b)).toBe('Hello from tab A.')
    await expect(content(b).locator('.cm-remote-caret')).toHaveCount(1)
    // Nobody reviews the video before it is handed over, so what it is meant to show must be on screen.
    await expect(content(a)).toBeInViewport()
    await expect(content(b)).toBeInViewport()
    await expect(content(b).locator('.cm-remote-caret')).toBeInViewport()
    await shot('tab-a-types')

    await step('3. Tab B types on a new line. Tab A shows it.')
    await content(b).press(process.platform === 'darwin' ? 'Meta+ArrowDown' : 'Control+End')
    await content(b).press('Enter')
    await type(b, 'Hello from tab B.')
    await expect.poll(() => editorText(a)).toBe('Hello from tab A.\nHello from tab B.')
    await shot('tab-b-types')

    await step('4. Tab B selects "tab B". Tab A draws that selection.')
    await content(b).press('ArrowLeft')
    for (let i = 0; i < 'tab B'.length; i++) await content(b).press('Shift+ArrowLeft', { delay: KEY_MS })
    await expect.poll(() => remoteSelectionText(a)).toBe('tab B')
    await expect(content(a).locator('.cm-remote-selection').first()).toBeInViewport()
    await page.waitForTimeout(STEP_MS)
    await shot('selection')

    await step('5. Both type in turns, one key each, at two different places.')
    await content(b).press('ArrowRight')
    await content(b).press('ArrowRight')
    await content(a).press('Enter')
    for (let i = 0; i < 12; i++) {
      await content(a).press('a', { delay: KEY_MS })
      await content(b).press('b', { delay: KEY_MS })
    }
    await expect.poll(() => editorText(a)).toContain('b'.repeat(12))
    const afterBoth = await sameText(a, b)
    expect(afterBoth).toContain('a'.repeat(12))
    await shot('both-type')

    await step('6. Tab B goes offline and types. Tab A does not get it.')
    await b.locator('#offline').click()
    await expect(b.locator('#status')).toHaveAttribute('data-status', 'offline')
    await expect(b.locator('#status')).toBeInViewport()
    await type(b, ' (typed offline)')
    await page.waitForTimeout(STEP_MS)
    expect(await editorText(a)).toBe(afterBoth)
    await shot('offline')

    await step('7. Tab A keeps typing while tab B is offline.')
    await type(a, ' (typed online)')
    await page.waitForTimeout(STEP_MS / 2)

    await step('8. Tab B is reloaded while offline. Its edits come back from IndexedDB and are sent.')
    await page.locator('#b').evaluate((frame) => (frame as HTMLIFrameElement).contentWindow?.location.reload())
    await expectLive(b)
    await expect(b.locator('#notice')).toContainText('edits from an earlier visit')
    await expect(b.locator('#notice')).toBeInViewport()
    await expect.poll(() => editorText(a)).toContain('(typed offline)')
    const merged = await sameText(a, b)
    expect(merged).toContain('(typed online)')
    await page.waitForTimeout(STEP_MS)
    await shot('after-reload')

    await step('9. Both tabs show the same text.')
    await shot('same-text')
  } finally {
    // The video is written when the context closes, also after a failed step: that is when it is wanted most.
    await context.close()
    const video = page.video()
    await video?.saveAs(`${OUT}/dipper-walkthrough.webm`)
    await video?.delete()
  }
  expect(errors, 'uncaught errors in the pages').toEqual([])
})
