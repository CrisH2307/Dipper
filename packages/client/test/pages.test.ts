import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// No browser runs in the tests, so this checks what can be checked from the files: each page script only looks
// up elements its page has, and the three pages link to each other as `npm run dev` serves them.
const root = fileURLToPath(new URL('..', import.meta.url))
const read = (path: string): string => readFileSync(`${root}/${path}`, 'utf8')

const pages = [
  { html: 'index.html', script: 'src/main.ts' },
  { html: 'compare.html', script: 'src/pages/compare.ts' },
  { html: 'lab.html', script: 'src/pages/lab.ts' },
]

describe('pages', () => {
  for (const { html, script } of pages) {
    const markup = read(html)

    it(`${html} loads ${script} and the shared stylesheet`, () => {
      expect(markup).toContain(`<script type="module" src="./${script}"></script>`)
      expect(markup).toContain('<link rel="stylesheet" href="./src/style.css" />')
      expect(existsSync(`${root}/${script}`)).toBe(true)
    })

    it(`${html} has every element ${script} looks up`, () => {
      const ids = new Set(Array.from(markup.matchAll(/\sid="([^"]+)"/g), (m) => m[1]))
      const wanted = Array.from(read(script).matchAll(/(?:byId|findId)(?:<[^>]+>)?\('([^']+)'\)/g), (m) => m[1])
      expect(wanted.length).toBeGreaterThan(3)
      expect(wanted.filter((id) => !ids.has(id))).toEqual([])
    })

    it(`${html} links to all three pages and marks itself as current`, () => {
      for (const href of ['./', './compare.html', './lab.html']) expect(markup).toContain(`<a href="${href}"`)
      expect(markup.match(/aria-current="page"/g)).toHaveLength(1)
      const current = html === 'index.html' ? './' : `./${html}`
      expect(markup).toContain(`<a href="${current}" aria-current="page">`)
    })
  }

  it('index.html has every element the start page looks up', () => {
    const markup = read('index.html')
    const ids = new Set(Array.from(markup.matchAll(/\sid="([^"]+)"/g), (m) => m[1]))
    const wanted = Array.from(read('src/start-page.ts').matchAll(/byId(?:<[^>]+>)?\('([^']+)'\)/g), (m) => m[1])
    expect(wanted.length).toBeGreaterThan(3)
    expect(wanted.filter((id) => !ids.has(id))).toEqual([])
  })

  it('the product build takes the editor page alone and cuts its links to the other two', () => {
    const config = read('vite.config.ts')
    // With no list of inputs Vite builds `index.html` and nothing else.
    expect(config).not.toContain('input')
    for (const { html } of pages.slice(1)) expect(config).not.toContain(html)
    expect(config).toContain("transformIndexHtml: (html: string) => withoutLearning(html)")
  })
})
