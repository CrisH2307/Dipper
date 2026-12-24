import { expect } from '@playwright/test'
import type { BrowserContext, FrameLocator, Locator, Page } from '@playwright/test'

/** A tab of the editor: a page, or the editor page inside a frame of the walkthrough. */
export type Tab = Page | FrameLocator

/** A document name no other test and no earlier run has used, so the relay starts it empty. */
export const newDocName = (): string => `e2e-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`

/** Uncaught errors of every tab a test opened. A test fails when its list is not empty at the end. */
export const pageErrors = new WeakMap<BrowserContext, string[]>()

/**
 * Open the editor page on `docName` in a new tab of `context` and wait until
 * it is live. Tabs of one context share IndexedDB, as the tabs of one browser do.
 */
export const openTab = async (context: BrowserContext, docName: string, query = ''): Promise<Page> => {
  const page = await newTab(context)
  await page.goto(`/?doc=${docName}${query}`)
  await expectLive(page)
  return page
}

export const newTab = async (context: BrowserContext): Promise<Page> => {
  const page = await context.newPage()
  let errors = pageErrors.get(context)
  if (errors === undefined) pageErrors.set(context, (errors = []))
  const list = errors
  page.on('pageerror', (error) => list.push(`${page.url()}: ${error.message}`))
  return page
}

export const expectLive = (page: Tab): Promise<void> => expect(page.locator('#status')).toHaveAttribute('data-status', 'live')

/** The editable part of the CodeMirror editor. */
export const content = (page: Tab): Locator => page.locator('#editor .cm-content')

/**
 * The text in the CodeMirror editor, lines joined by a newline. Read from the
 * drawn lines without the things CodeMirror draws inside them that are not
 * text of the document: the carets of other tabs and the placeholder.
 */
export const editorText = (page: Tab): Promise<string> =>
  content(page).evaluate((node) =>
    Array.from(node.querySelectorAll('.cm-line'), (line) => {
      const copy = line.cloneNode(true) as HTMLElement
      for (const extra of copy.querySelectorAll('.cm-remote-caret, .cm-placeholder')) extra.remove()
      return copy.textContent ?? ''
    }).join('\n'),
  )

/** The text another tab has selected, as this tab draws it. */
export const remoteSelectionText = (page: Tab): Promise<string> =>
  content(page).evaluate((node) =>
    Array.from(node.querySelectorAll('.cm-remote-selection'), (mark) => {
      const copy = mark.cloneNode(true) as HTMLElement
      for (const extra of copy.querySelectorAll('.cm-remote-caret')) extra.remove()
      return copy.textContent ?? ''
    }).join(''),
  )

/** The first six characters of the tab's replica ID: the name its caret carries in other tabs. */
export const shortId = async (page: Tab): Promise<string> => ((await page.locator('#fact-replica').textContent()) ?? '').slice(0, 6)

/**
 * How many unconfirmed ops this origin holds in IndexedDB. Call it only on a
 * tab that is live: the page has then created the database, and opening it
 * here cannot create an empty one in its place.
 */
export const storedOps = (page: Page): Promise<number> =>
  page.evaluate(
    () =>
      new Promise<number>((resolve, reject) => {
        const open = indexedDB.open('dipper-offline')
        open.onerror = () => reject(new Error(String(open.error)))
        open.onsuccess = () => {
          const db = open.result
          const count = db.transaction('ops', 'readonly').objectStore('ops').count()
          count.onsuccess = () => {
            db.close()
            resolve(count.result)
          }
          count.onerror = () => {
            db.close()
            reject(new Error(String(count.error)))
          }
        }
      }),
  )

/**
 * The saved copies in this browser as one text: the records of the store
 * `copies`, written out. Empty when there is none, or no such store. Like
 * `storedOps`, only for a tab whose page has already made the database.
 */
export const savedCopies = (page: Page): Promise<string> =>
  page.evaluate(
    () =>
      new Promise<string>((resolve, reject) => {
        const open = indexedDB.open('dipper-offline')
        open.onerror = () => reject(new Error(String(open.error)))
        open.onsuccess = () => {
          const db = open.result
          if (!db.objectStoreNames.contains('copies')) {
            db.close()
            resolve('')
            return
          }
          const all = db.transaction('copies', 'readonly').objectStore('copies').getAll()
          all.onsuccess = () => {
            db.close()
            resolve(all.result.length === 0 ? '' : JSON.stringify(all.result))
          }
          all.onerror = () => {
            db.close()
            reject(new Error(String(all.error)))
          }
        }
      }),
  )

/** Wait until every tab shows the same text, and return it. */
export const sameText = async (...pages: Tab[]): Promise<string> => {
  let texts: string[] = []
  await expect
    .poll(
      async () => {
        texts = await Promise.all(pages.map(editorText))
        return new Set(texts).size
      },
      { message: 'every tab shows the same text' },
    )
    .toBe(1)
  return texts[0] ?? ''
}
