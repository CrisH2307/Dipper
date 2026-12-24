import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { content, editorText, newDocName, openTab, pageErrors, sameText, storedOps } from './helpers.ts'
import { openReplica } from './replica.ts'

test.afterEach(({ context }) => {
  expect(pageErrors.get(context) ?? [], 'uncaught errors in the pages').toEqual([])
})

const ACKED = 'Every local op is acknowledged by the relay.'

const copy = (page: Page, text: string): Promise<void> => page.evaluate((value) => navigator.clipboard.writeText(value), text)

test('keys that delete, and typing over a selection, make the same edits in the other tab', async ({ context }) => {
  const docName = newDocName()
  const a = await openTab(context, docName)
  const b = await openTab(context, docName)

  await content(a).pressSequentially('abcdef')
  await expect.poll(() => editorText(b)).toBe('abcdef')

  // Delete removes the character after the caret.
  await content(a).press('ArrowLeft')
  await content(a).press('ArrowLeft')
  await content(a).press('Delete')
  await expect.poll(() => editorText(b)).toBe('abcdf')

  // Backspace on a selection removes all of it.
  await content(a).press('Shift+ArrowLeft')
  await content(a).press('Shift+ArrowLeft')
  await content(a).press('Backspace')
  await expect.poll(() => editorText(b)).toBe('abf')

  // Typing over a selection replaces it.
  await content(a).press('Shift+ArrowLeft')
  await content(a).pressSequentially('XY')
  await expect.poll(() => editorText(b)).toBe('aXYf')

  // One Backspace removes a character that takes two UTF-16 units, as one character of the document.
  await a.keyboard.insertText('\u{1F600}')
  await expect.poll(() => editorText(b)).toBe('aXY\u{1F600}f')
  await content(a).press('Backspace')
  await expect.poll(() => editorText(b)).toBe('aXYf')

  expect(await sameText(a, b)).toBe('aXYf')
  await expect(a.locator('#pending')).toHaveText(ACKED)
})

test('the undo and redo keys take back and put back this tab\'s own typing, in both tabs', async ({ context }) => {
  const docName = newDocName()
  const a = await openTab(context, docName)
  const b = await openTab(context, docName)

  // A word typed without a pause is one step.
  await content(a).pressSequentially('hello')
  await expect.poll(() => editorText(b)).toBe('hello')
  await content(a).press('ControlOrMeta+z')
  await expect.poll(() => editorText(a)).toBe('')
  await expect.poll(() => editorText(b)).toBe('')
  await content(a).press('ControlOrMeta+Shift+z')
  await expect.poll(() => editorText(a)).toBe('hello')
  await expect.poll(() => editorText(b)).toBe('hello')
  // The other redo key.
  await content(a).press('ControlOrMeta+z')
  await expect.poll(() => editorText(b)).toBe('')
  await content(a).press('ControlOrMeta+y')
  await expect.poll(() => editorText(a)).toBe('hello')
  await expect.poll(() => editorText(b)).toBe('hello')

  // After a pause the next word is a step of its own, and one key press takes back one step, not two.
  await a.waitForTimeout(800)
  await content(a).pressSequentially(' world')
  await expect.poll(() => editorText(b)).toBe('hello world')
  await content(a).press('ControlOrMeta+z')
  await expect.poll(() => editorText(a)).toBe('hello')
  await a.waitForTimeout(300)
  expect(await editorText(a), 'one key press is one step').toBe('hello')
  expect(await editorText(b)).toBe('hello')

  // Undo from a menu or a gesture arrives with no key, as an input the browser announces. It takes the same path
  // and the browser's own undo is cancelled.
  const cancelled = await content(a).evaluate(
    (node) => !node.dispatchEvent(new InputEvent('beforeinput', { inputType: 'historyRedo', bubbles: true, cancelable: true })),
  )
  expect(cancelled, 'the browser was told not to run its own redo').toBe(true)
  await expect.poll(() => editorText(a)).toBe('hello world')
  await expect.poll(() => editorText(b)).toBe('hello world')

  // After undo the caret is where the change was, not at the end: the next character lands there.
  for (let i = 0; i < 'world'.length; i++) await content(a).press('ArrowLeft')
  await content(a).pressSequentially('XY')
  await expect.poll(() => editorText(b)).toBe('hello XYworld')
  await content(a).press('End')
  await content(a).press('ControlOrMeta+z')
  await expect.poll(() => editorText(a)).toBe('hello world')
  await content(a).pressSequentially('!')
  expect(await sameText(a, b)).toBe('hello !world')
  await expect(a.locator('#pending')).toHaveText(ACKED)

  // With the connection cut, undo still works here and reaches the other tab once the connection is back.
  await a.locator('#offline').click()
  await content(a).press('ControlOrMeta+z')
  await expect.poll(() => editorText(a)).toBe('hello world')
  await expect(a.locator('#pending')).toHaveText('1 local op not acknowledged yet.')
  expect(await editorText(b)).toBe('hello !world')
  await a.locator('#offline').click()
  await expect.poll(() => editorText(b)).toBe('hello world')
  await expect(a.locator('#pending')).toHaveText(ACKED)
})

test('undo takes back only what this tab typed, not what another tab typed in the middle of it', async ({ context }) => {
  const docName = newDocName()
  const a = await openTab(context, docName)
  const b = await openTab(context, docName)

  await content(a).pressSequentially('abc')
  await expect.poll(() => editorText(b)).toBe('abc')
  await content(b).press('ArrowRight')
  await content(b).pressSequentially('X')
  await expect.poll(() => editorText(a)).toBe('aXbc')

  await content(a).press('ControlOrMeta+z')
  expect(await sameText(a, b)).toBe('X')
  // The other tab has nothing of its neighbour's to take back, only its own X.
  await content(a).press('ControlOrMeta+Shift+z')
  expect(await sameText(a, b)).toBe('aXbc')
  await content(b).press('ControlOrMeta+z')
  expect(await sameText(a, b)).toBe('abc')
  await expect(a.locator('#pending')).toHaveText(ACKED)
  await expect(b.locator('#pending')).toHaveText(ACKED)
})

test('the undo and redo keys work in the textarea editor too', async ({ context }) => {
  const docName = newDocName()
  const a = await openTab(context, docName)
  const plain = await openTab(context, docName, '&editor=textarea')
  const area = plain.locator('#editor textarea')

  await content(a).pressSequentially('base')
  await expect(area).toHaveValue('base')
  // The caret of the textarea is at the start.
  await area.pressSequentially('abc')
  await expect.poll(() => editorText(a)).toBe('abcbase')

  await area.press('ControlOrMeta+z')
  await expect(area).toHaveValue('base')
  await expect.poll(() => editorText(a)).toBe('base')
  await plain.waitForTimeout(300)
  expect(await area.inputValue(), 'one key press is one step, and the text of the other tab stays').toBe('base')

  await area.press('ControlOrMeta+Shift+z')
  await expect(area).toHaveValue('abcbase')
  await expect.poll(() => editorText(a)).toBe('abcbase')
  await area.press('ControlOrMeta+z')
  await expect(area).toHaveValue('base')
  await area.press('ControlOrMeta+y')
  await expect(area).toHaveValue('abcbase')

  // The caret is behind the text that came back: the next character lands there.
  await area.pressSequentially('!')
  await expect(area).toHaveValue('abc!base')
  await expect.poll(() => editorText(a)).toBe('abc!base')

  // A deleted selection comes back with one undo.
  await area.press('ControlOrMeta+a')
  await area.press('Backspace')
  await expect.poll(() => editorText(a)).toBe('')
  await area.press('ControlOrMeta+z')
  await expect(area).toHaveValue('abc!base')
  await expect.poll(() => editorText(a)).toBe('abc!base')
  await expect(plain.locator('#pending')).toHaveText(ACKED)
})

test('text from the clipboard is pasted, cut and pasted again, and the other tab follows', async ({ context, browserName }) => {
  test.skip(browserName !== 'chromium', 'only Chromium lets a test read and write the clipboard')
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const docName = newDocName()
  const a = await openTab(context, docName)
  const b = await openTab(context, docName)

  // Several lines and a character outside the BMP, as one paste.
  const copied = 'first line\nsecond \u{1F600} line\nthird'
  await copy(a, copied)
  await content(a).pressSequentially('> ')
  await content(a).press('ControlOrMeta+V')
  await expect.poll(() => editorText(b)).toBe(`> ${copied}`)
  await sameText(a, b)

  // Select all and cut: both tabs are empty, and the clipboard holds what was cut.
  await content(a).press('ControlOrMeta+A')
  await content(a).press('ControlOrMeta+X')
  await expect.poll(() => editorText(b)).toBe('')
  expect(await sameText(a, b)).toBe('')
  expect(await a.evaluate(() => navigator.clipboard.readText())).toBe(`> ${copied}`)

  // Paste twice, then select all and type: the typed text replaces everything.
  await content(a).press('ControlOrMeta+V')
  await content(a).press('ControlOrMeta+V')
  await expect.poll(() => editorText(b)).toBe(`> ${copied}> ${copied}`)
  await content(a).press('ControlOrMeta+A')
  await content(a).pressSequentially('new')
  await expect.poll(() => editorText(b)).toBe('new')
  expect(await sameText(a, b)).toBe('new')
  await expect(a.locator('#pending')).toHaveText(ACKED)
})

test('a paste of 130,000 characters reaches the relay and the other tab whole', async ({ context, browserName }) => {
  test.skip(browserName !== 'chromium', 'only Chromium lets a test read and write the clipboard')
  test.setTimeout(240_000)
  const slow = { timeout: 180_000 }
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const docName = newDocName()
  const a = await openTab(context, docName)
  const b = await openTab(context, docName)
  // The whole text, read with no page: a page draws only the lines in view.
  const reader = await openReplica(docName)
  try {
    // 1,625 lines of 79 characters. More than the 120,000 or so characters at which one paste used to fail.
    const lines = Array.from({ length: 1625 }, (_, i) => `${String(i).padStart(5, '0')} ${'abcdefghij'.repeat(8).slice(0, 73)}`)
    const big = lines.join('\n')
    expect(big.length).toBeGreaterThan(125_000)
    const first = lines[0] ?? ''
    const last = lines[lines.length - 1] ?? ''

    await copy(a, big)
    const started = Date.now()
    await content(a).press('ControlOrMeta+V')

    await expect.poll(() => reader.doc.length, slow).toBe(big.length)
    const atRelay = Date.now() - started
    // Compared as a boolean: a failed comparison of the texts themselves would print both.
    expect(reader.doc.text() === big, 'the relay sends out exactly the pasted text').toBe(true)

    // The other tab drew the first lines, and after scrolling down, the last.
    await expect.poll(() => editorText(b), slow).toContain(first)
    const scroller = b.locator('#editor .cm-scroller')
    await expect
      .poll(async () => {
        await scroller.evaluate((node) => (node.scrollTop = node.scrollHeight))
        return (await editorText(b)).endsWith(last)
      }, slow)
      .toBe(true)
    console.log(`paste of ${big.length} characters: at the relay and back after ${atRelay} ms, end drawn in the other tab after ${Date.now() - started} ms`)

    // Nothing is left unconfirmed in the pasting tab, on the page or in IndexedDB.
    await expect(a.locator('#pending')).toHaveText(ACKED, slow)
    await expect.poll(() => storedOps(a), slow).toBe(0)

    // The other tab can still edit the large document: one character typed into its first line.
    await scroller.evaluate((node) => (node.scrollTop = 0))
    await content(b).locator('.cm-line').first().click()
    await content(b).pressSequentially('Z')
    await expect.poll(() => reader.doc.length, slow).toBe(big.length + 1)
    const edited = reader.doc.text()
    expect(edited.slice(0, 80)).toContain('Z')
    expect(edited.replace('Z', '') === big, 'only the typed character was added').toBe(true)
  } finally {
    reader.close()
  }
})

for (const query of ['', '&editor=textarea']) {
  test(`the Undo button works in the middle of a word that is being composed${query === '' ? '' : ', in the textarea editor too'}`, async ({ context }) => {
    // Android keyboards compose plain words, so on a phone this is the usual moment to press Undo.
    const docName = newDocName()
    const a = await openTab(context, docName, query)
    const b = await openTab(context, docName)
    const field = a.locator('#editor .cm-content, #editor textarea')
    await field.click()
    await a.keyboard.type('one ')
    const keyboard = await context.newCDPSession(a)
    for (const text of ['t', 'tw', 'two']) await keyboard.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length })
    await expect.poll(() => editorText(b)).toBe('one two')

    await a.locator('#undo').click()
    await expect.poll(() => editorText(b)).toBe('one ')
    await expect(field).toBeFocused()
    await a.keyboard.type('three')
    await expect.poll(() => editorText(b)).toBe('one three')
    if (query === '') expect(await editorText(a)).toBe('one three')
    else await expect(field).toHaveValue('one three')
  })
}
