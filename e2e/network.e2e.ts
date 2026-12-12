import { expect, test } from '@playwright/test'
import { RELAY_PORT } from '../packages/client/src/config.ts'
import { content, editorText, expectLive, newDocName, openTab, pageErrors, sameText, shortId, storedOps } from './helpers.ts'
import { openLink } from './link.ts'

test.afterEach(({ context }) => {
  expect(pageErrors.get(context) ?? [], 'uncaught errors in the pages').toEqual([])
})

test('a tab whose connection drops keeps its edits, keeps retrying, and catches up when the relay answers again', async ({ context }) => {
  const link = await openLink(RELAY_PORT)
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
