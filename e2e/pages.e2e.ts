import { expect, test } from '@playwright/test'
import { content, editorText, newDocName, newTab, openTab, pageErrors, shortId } from './helpers.ts'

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
  await page.goto('/?algorithm=nope')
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
