import { expect, test } from '@playwright/test'
import { content, editorText, expectLive, newDocName, newTab, openTab, pageErrors, shortId } from './helpers.ts'

test.afterEach(({ context }) => {
  expect(pageErrors.get(context) ?? [], 'uncaught errors in the pages').toEqual([])
})

test('the textarea editor and the CodeMirror editor share a document', async ({ context }) => {
  const docName = newDocName()
  const rich = await openTab(context, docName)
  const plain = await openTab(context, docName, '&editor=textarea')
  await expect(plain.locator('#fact-editor')).toHaveText('textarea (fallback)')
  await expect(rich.locator('#fact-editor')).toHaveText('CodeMirror 6')

  const area = plain.locator('#editor textarea')
  await area.pressSequentially('plain ')
  await expect.poll(() => editorText(rich)).toBe('plain ')

  await content(rich).pressSequentially('rich')
  await expect.poll(() => editorText(rich)).toContain('rich')
  await expect.poll(() => area.inputValue()).toBe(await editorText(rich))

  // A textarea cannot draw carets, but it reports its own and lists the other tab.
  await expect(content(rich).locator('.cm-remote-caret-label')).toHaveText(await shortId(plain))
  await expect(plain.locator('#people .person')).toHaveText([await shortId(rich)])
})

test('a wrong address is reported and no editor starts', async ({ context }) => {
  const page = await newTab(context)
  await page.goto('/?doc=notes&algorithm=nope')
  await expect(page.locator('#problems')).toContainText('"nope" is not an ordering')
  await expect(page.locator('#app')).toBeHidden()
})

for (const [path, heading] of [
  ['/compare.html', 'RGA and FugueMax'],
  ['/lab.html', 'Fault lab'],
] as const) {
  test(`${path} loads and steps through its run without an error`, async ({ context }) => {
    const page = await newTab(context)
    await page.goto(path)
    await expect(page.locator('h1')).toContainText(heading)

    const position = page.locator('#position')
    await expect(position).toHaveText(/^Step 0 of \d+$/)
    const last = Number(/of (\d+)$/.exec((await position.textContent()) ?? '')?.[1])
    expect(last).toBeGreaterThan(0)

    await page.locator('#next').click()
    await expect(position).toHaveText(`Step 1 of ${last}`)
    await page.locator('#last').click()
    await expect(position).toHaveText(`Step ${last} of ${last}`)
    await expect(page.locator('#next')).toBeDisabled()
    await page.locator('#back').click()
    await expect(position).toHaveText(`Step ${last - 1} of ${last}`)
    await page.locator('#first').click()
    await expect(position).toHaveText(`Step 0 of ${last}`)
    await expect(page.locator('#back')).toBeDisabled()
  })
}

test('the start page lists the documents opened on this device, opens one, and makes a new one', async ({ context }) => {
  // An address with no document is the start page. Nothing was opened in this browser yet.
  const start = await newTab(context)
  await start.goto('/')
  await expect(start.locator('h1')).toHaveText('Documents')
  await expect(start).toHaveTitle('Dipper: documents')
  await expect(start.locator('#doc-empty')).toBeVisible()
  await expect(start.locator('#app')).toBeHidden()

  // Open a document in another tab, name it and type in it.
  const docName = newDocName()
  const tab = await openTab(context, docName)
  await tab.locator('#title').fill('Listed title')
  await tab.locator('#title').press('Enter')
  await expect(tab).toHaveTitle('Dipper: Listed title')
  await content(tab).pressSequentially('kept text')

  // The list is read when the start page loads, and the row is written a moment after the rename: load until it is there.
  const row = start.locator(`#doc-list li[data-doc="${docName}"]`)
  await expect(async () => {
    await start.reload()
    await expect(row.locator('a')).toHaveText('Listed title', { timeout: 1000 })
  }).toPass()
  await expect(row).toContainText(docName)
  await expect(row).toContainText('Last opened')
  await expect(start.locator('#doc-empty')).toBeHidden()

  // A click on the row opens that document, with its title and its text.
  await row.locator('a').click()
  await expectLive(start)
  expect(new URL(start.url()).searchParams.get('doc')).toBe(docName)
  await expect(start.locator('#title')).toHaveValue('Listed title')
  await expect.poll(() => editorText(start)).toBe('kept text')

  // New document opens an empty document under a new random ID.
  await start.goto('/')
  await start.locator('#new-doc').click()
  await expectLive(start)
  const newId = new URL(start.url()).searchParams.get('doc') ?? ''
  expect(newId).toMatch(/^[a-z2-7]{16}$/)
  expect(newId).not.toBe('demo')
  await expect(start.locator('#title')).toHaveValue('')
  expect(await editorText(start)).toBe('')

  // Both are listed now, the newest first. A document nobody named is "Untitled".
  const rows = start.locator('#doc-list li')
  await expect(async () => {
    await start.goto('/')
    await expect(rows).toHaveCount(2, { timeout: 1000 })
  }).toPass()
  await expect(rows.first()).toHaveAttribute('data-doc', newId)
  await expect(rows.first().locator('a')).toHaveText('Untitled')

  // Removing a row takes it off this list for good. It deletes nothing: the address still opens the document.
  await rows.first().locator('button').click()
  await expect(rows).toHaveCount(1)
  await start.reload()
  await expect(rows).toHaveCount(1)
  await expect(rows.first()).toHaveAttribute('data-doc', docName)
  await start.goto(`/?doc=${newId}`)
  await expectLive(start)
})

