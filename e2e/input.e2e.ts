import { expect, test } from '@playwright/test'
import { content, editorText, newDocName, openTab, pageErrors, sameText } from './helpers.ts'

test.afterEach(({ context }) => {
  expect(pageErrors.get(context) ?? [], 'uncaught errors in the pages').toEqual([])
})

const ACKED = 'Every local op is acknowledged by the relay.'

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

test('the undo and redo keys change nothing: there is no undo', async ({ context }) => {
  const docName = newDocName()
  const a = await openTab(context, docName)
  const b = await openTab(context, docName)

  await content(a).pressSequentially('hello')
  await expect.poll(() => editorText(b)).toBe('hello')
  // An edit from the other tab in between: an undo that took this back would undo somebody else's typing.
  for (let i = 0; i < 'hello'.length; i++) await content(b).press('ArrowRight')
  await content(b).pressSequentially(' world')
  await expect.poll(() => editorText(a)).toBe('hello world')

  for (const key of ['ControlOrMeta+Z', 'ControlOrMeta+Shift+Z', 'ControlOrMeta+Y']) {
    await content(a).press(key)
    await a.waitForTimeout(200)
    console.log(`after ${key}: A shows ${JSON.stringify(await editorText(a))}, B shows ${JSON.stringify(await editorText(b))}`)
  }
  expect(await sameText(a, b)).toBe('hello world')

  // The editor still takes edits afterwards.
  await content(a).pressSequentially('!')
  await expect.poll(() => editorText(b)).toContain('!')
  expect(await sameText(a, b)).toHaveLength('hello world!'.length)
  await expect(a.locator('#pending')).toHaveText(ACKED)
})
