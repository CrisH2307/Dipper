import { expect, test } from '@playwright/test'
import { content, editorText, expectLive, newDocName, openTab, pageErrors, remoteSelectionText, sameText, shortId, storedOps } from './helpers.ts'

test.afterEach(({ context }) => {
  expect(pageErrors.get(context) ?? [], 'uncaught errors in the pages').toEqual([])
})

test('tabs that type into one document end with the same text', async ({ context }) => {
  const docName = newDocName()
  const a = await openTab(context, docName)
  const b = await openTab(context, docName)

  await content(a).pressSequentially('hello ')
  await expect.poll(() => editorText(b)).toBe('hello ')

  await content(b).pressSequentially('world')
  await expect.poll(() => editorText(a)).toContain('world')
  expect(await sameText(a, b)).toHaveLength('hello world'.length)

  // Keys the browser edits the page for: there is no CodeMirror keymap package behind them.
  await content(b).press('Backspace')
  await expect.poll(() => editorText(a)).not.toContain('world')
  expect(await sameText(a, b)).toContain('worl')
  await content(b).press('Enter')
  await expect.poll(() => editorText(a)).toContain('\n')
  await sameText(a, b)

  // Text that arrives in one piece, as a paste or an input method sends it, with a character outside the BMP.
  await content(a).focus()
  await a.keyboard.insertText('one \u{1F600} piece')
  await content(a).pressSequentially('!')
  await expect.poll(() => editorText(b)).toContain('one \u{1F600} piece!')
  await sameText(a, b)

  // Both tabs type at once. Neither waits for the other, so the relay sees their edits interleaved.
  const before = (await sameText(a, b)).length
  await Promise.all([content(a).pressSequentially('aaaaaaaa'), content(b).pressSequentially('bbbbbbbb')])
  await expect.poll(async () => (await editorText(a)).length).toBe(before + 16)
  const merged = await sameText(a, b)
  expect(merged.replace(/[^a]/g, '')).toHaveLength(8)
  expect(merged.replace(/[^b]/g, '')).toHaveLength(8)

  // A tab that joins late gets the same text from the relay.
  const c = await openTab(context, docName)
  expect(await sameText(a, b, c)).toBe(merged)
})

test('a tab draws the caret and the selection of the other tab, and removes them when it closes', async ({ context }) => {
  const docName = newDocName()
  const a = await openTab(context, docName)
  const b = await openTab(context, docName)

  await content(a).pressSequentially('hello world')
  await expect.poll(() => editorText(b)).toBe('hello world')

  const caret = content(b).locator('.cm-remote-caret')
  await expect(caret).toHaveCount(1)
  await expect(caret.locator('.cm-remote-caret-label')).toHaveText(await shortId(a))
  await expect(b.locator('#people .person')).toHaveText([await shortId(a)])

  // Select "worl" in A: one step left of the end, then four more with Shift held.
  await content(a).press('ArrowLeft')
  for (let i = 0; i < 4; i++) await content(a).press('Shift+ArrowLeft')
  await expect.poll(() => remoteSelectionText(b)).toBe('worl')

  // B types somewhere outside the selection. The selection of A stays on its characters.
  await content(b).pressSequentially('XX')
  await expect.poll(() => editorText(a)).toContain('XX')
  await sameText(a, b)
  await expect.poll(() => remoteSelectionText(b)).toBe('worl')
  await expect(caret).toHaveCount(1)
  // B has a caret of its own now, and A lists and draws it.
  await expect(a.locator('#people .person')).toHaveText([await shortId(b)])
  await expect(content(a).locator('.cm-remote-caret-label')).toHaveText(await shortId(b))

  await a.close()
  await expect(caret).toHaveCount(0)
  await expect(b.locator('#people .person')).toHaveCount(0)
  await expect(b.locator('#people')).toHaveText('Nobody else has this document open.')
})

test('edits made offline are kept in IndexedDB and sent after a reload', async ({ context }) => {
  const docName = newDocName()
  const a = await openTab(context, docName)
  const b = await openTab(context, docName)

  await content(a).pressSequentially('base ')
  await expect.poll(() => editorText(b)).toBe('base ')
  // Everything so far is confirmed by the relay, so nothing is left in storage.
  await expect.poll(() => storedOps(a)).toBe(0)
  await expect(a.locator('#pending')).toHaveText('Every local op is acknowledged by the relay.')

  await b.locator('#offline').click()
  await expect(b.locator('#status')).toHaveAttribute('data-status', 'offline')
  await content(b).pressSequentially('kept')
  await expect.poll(() => editorText(b)).toContain('kept')
  await expect.poll(() => storedOps(b)).toBe('kept'.length)
  await expect(b.locator('#pending')).toHaveText('4 local ops not acknowledged yet.')
  // The relay never saw them: the other tab still has the old text.
  await a.waitForTimeout(500)
  expect(await editorText(a)).toBe('base ')

  // The reloaded page is a new replica that is online again. Only IndexedDB can give it the four edits.
  await b.reload()
  await expectLive(b)
  await expect.poll(() => editorText(a)).toContain('kept')
  expect(await sameText(a, b)).toContain('base ')
  await expect(b.locator('#notice')).toContainText('4 edits from an earlier visit')
  await expect.poll(() => storedOps(b)).toBe(0)
  await expect(b.locator('#pending')).toHaveText('Every local op is acknowledged by the relay.')
})

test('a rename in one tab shows in the other, survives a reload, and changes no address', async ({ context }) => {
  const docName = newDocName()
  const a = await openTab(context, docName)
  const b = await openTab(context, docName)
  const addresses = [a.url(), b.url()]
  const titleA = a.locator('#title')
  const titleB = b.locator('#title')

  // A document nobody named: an empty field that says "Untitled", and a tab named the same.
  await expect(titleA).toBeEnabled()
  await expect(titleA).toHaveValue('')
  await expect(titleA).toHaveAttribute('placeholder', 'Untitled')
  await expect(a).toHaveTitle('Dipper: Untitled')

  // Enter sends the title, trimmed, and moves on to the editor. The other tab shows it without a reload.
  await titleA.fill('  Kế hoạch tuần này  ')
  await titleA.press('Enter')
  await expect(titleA).toHaveValue('Kế hoạch tuần này')
  await expect(titleB).toHaveValue('Kế hoạch tuần này')
  await expect(a).toHaveTitle('Dipper: Kế hoạch tuần này')
  await expect(b).toHaveTitle('Dipper: Kế hoạch tuần này')
  await expect(content(a)).toBeFocused()

  // Leaving the field sends it too. The last rename wins in both tabs.
  await titleB.fill('Second name')
  await content(b).click()
  await expect(titleA).toHaveValue('Second name')
  await expect(a).toHaveTitle('Dipper: Second name')

  // A title is text. Markup in it is shown as typed and never run.
  const markup = '<img src=x onerror="document.body.dataset.ran=1"> & <b>bold</b>'
  await titleA.fill(markup)
  await titleA.press('Enter')
  await expect(titleB).toHaveValue(markup)
  await expect(b).toHaveTitle(`Dipper: ${markup}`)
  expect(await b.evaluate(() => document.body.dataset.ran)).toBeUndefined()
  expect(await b.locator('b').count()).toBe(0)

  // Nothing but spaces is not a title, and Escape drops what was typed: the field goes back.
  await titleA.fill('   ')
  await titleA.press('Enter')
  await expect(titleA).toHaveValue(markup)
  await titleA.fill('never sent')
  await titleA.press('Escape')
  await expect(titleA).toHaveValue(markup)
  await titleB.fill('Final title')
  await titleB.press('Enter')
  await expect(titleA).toHaveValue('Final title')

  // A rename needs the relay, so the field is closed while offline.
  await a.locator('#offline').click()
  await expect(titleA).toBeDisabled()
  await a.locator('#offline').click()
  await expectLive(a)
  await expect(titleA).toBeEnabled()

  // The relay keeps the title: a reload of both tabs and a tab that joins late all show it.
  await a.reload()
  await b.reload()
  await expectLive(a)
  await expectLive(b)
  await expect(a.locator('#title')).toHaveValue('Final title')
  await expect(b.locator('#title')).toHaveValue('Final title')
  await expect(a).toHaveTitle('Dipper: Final title')
  const c = await openTab(context, docName)
  await expect(c.locator('#title')).toHaveValue('Final title')

  // The title is not part of the address: no link changed.
  expect([a.url(), b.url()]).toEqual(addresses)
  // Typing still works next to a title.
  await content(a).pressSequentially('text')
  await expect.poll(() => editorText(c)).toBe('text')
})

