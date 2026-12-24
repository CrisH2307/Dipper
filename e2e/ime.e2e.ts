import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { content, editorText, newDocName, openTab, pageErrors } from './helpers.ts'

test.afterEach(({ context }) => {
  expect(pageErrors.get(context) ?? [], 'uncaught errors in the pages').toEqual([])
})

// The two editors of the page. `?editor=textarea` is the fallback.
const EDITORS = [
  { name: 'CodeMirror', query: '' },
  { name: 'textarea', query: '&editor=textarea' },
] as const

const editable = (page: Page, name: string) => (name === 'textarea' ? page.locator('#editor textarea') : content(page))

const textOf = (page: Page, name: string): Promise<string> =>
  name === 'textarea' ? editable(page, name).inputValue() : editorText(page)

for (const { name, query } of EDITORS) {
  test(`${name}: a composition keeps the text a friend inserts while it composes`, async ({ context }) => {
    const docName = newDocName()
    const a = await openTab(context, docName, query)
    const b = await openTab(context, docName, query)

    // The text before and after the caret: the caret goes to the space after "one".
    await editable(a, name).focus()
    await a.keyboard.type('one  two')
    await expect.poll(() => textOf(b, name)).toBe('one  two')
    for (let i = 0; i < 4; i++) await a.keyboard.press('ArrowLeft')

    // Telex steps: each one replaces the composition text, as an input method does.
    const cdp = await context.newCDPSession(a)
    const compose = (text: string) => cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length })
    await compose('V')
    await compose('Vi')
    // B sees the letters form while A is still composing.
    await expect.poll(() => textOf(b, name)).toBe('one Vi two')

    // B inserts at the start of the document while A composes. A may show that text only after its composition ends.
    await editable(b, name).focus()
    await b.keyboard.press('Control+Home')
    await b.keyboard.insertText('B: ')
    await expect.poll(() => textOf(b, name)).toBe('B: one Vi two')

    await compose('Vie')
    await expect.poll(() => textOf(b, name)).toBe('B: one Vie two')
    await compose('Viê')
    await compose('Việ')
    await compose('Việt')
    await cdp.send('Input.insertText', { text: 'Việt' })

    await expect.poll(() => textOf(a, name)).toBe('B: one Việt two')
    await expect.poll(() => textOf(b, name)).toBe('B: one Việt two')
  })

  test(`${name}: Undo in the middle of a composition keeps the text a friend inserted`, async ({ context }) => {
    const docName = newDocName()
    const a = await openTab(context, docName, query)
    const b = await openTab(context, docName, query)
    await editable(a, name).focus()
    await a.keyboard.type('one ')
    const cdp = await context.newCDPSession(a)
    for (const text of ['V', 'Vi']) await cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length })
    await expect.poll(() => textOf(b, name)).toBe('one Vi')
    await editable(b, name).focus()
    await b.keyboard.press('Control+Home')
    await b.keyboard.insertText('B: ')
    await expect.poll(() => textOf(b, name)).toBe('B: one Vi')

    await a.locator('#undo').click()
    await expect.poll(() => textOf(a, name)).toBe('B: one ')
    await expect.poll(() => textOf(b, name)).toBe('B: one ')
    // The caret is where the word was, so typing goes on there.
    await a.keyboard.type('two')
    await expect.poll(() => textOf(a, name)).toBe('B: one two')
    await expect.poll(() => textOf(b, name)).toBe('B: one two')
  })
}
