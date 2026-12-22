import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { LEARNING_END, LEARNING_START, withoutLearning } from '../src/product.ts'

const editorPage = readFileSync(new URL('../index.html', import.meta.url), 'utf8')

describe('the product build of the editor page', () => {
  it('holds no link to the comparison page or the fault lab, and no marker', () => {
    // The page as `npm run dev` serves it does link to them.
    expect(editorPage).toContain('./compare.html')
    expect(editorPage).toContain('./lab.html')
    const built = withoutLearning(editorPage)
    expect(built).not.toContain('compare.html')
    expect(built).not.toContain('lab.html')
    expect(built).not.toContain('RGA')
    expect(built).not.toContain('Fault lab')
    expect(built).not.toContain('learning:')
  })

  it('holds none of the tools for the person building Dipper', () => {
    const built = withoutLearning(editorPage)
    for (const part of ['id="offline"', 'Go offline', 'class="facts', 'Replica ID', 'Ordering', 'class="lede"', 'CRDT', 'second-tab', 'other-editor']) {
      expect(editorPage, part).toContain(part)
      expect(built, part).not.toContain(part)
    }
  })

  it('still has every element the page script cannot do without, and the script only asks softly for the rest', () => {
    const built = withoutLearning(editorPage)
    const script = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8')
    const ids = (html: string): Set<string> => new Set(Array.from(html.matchAll(/\sid="([^"]+)"/g), (m) => m[1]!))
    const looked = (how: string): string[] => Array.from(script.matchAll(new RegExp(`${how}(?:<[^>]+>)?\\('([^']+)'\\)`, 'g')), (m) => m[1]!)
    const must = looked('byId')
    const may = looked('findId')
    expect(must.length).toBeGreaterThan(5)
    expect(may.length).toBeGreaterThan(5)
    // `byId` throws on a missing element, so each of these must survive the cut.
    expect(must.filter((id) => !ids(built).has(id))).toEqual([])
    // What the cut removed is exactly what the script looks up with `findId`.
    const cut = [...ids(editorPage)].filter((id) => !ids(built).has(id)).sort()
    expect(cut).toEqual([...may].sort())
  })

  it('keeps the editor itself', () => {
    const built = withoutLearning(editorPage)
    for (const part of ['class="brand"', 'id="title"', 'id="editor"', 'id="status"', 'id="pending"', 'id="people"', 'id="delete-doc"', 'id="start"', './src/main.ts']) expect(built, part).toContain(part)
  })

  it('cuts every marked part, with its lines, and nothing else', () => {
    const page = ['<a>', `  ${LEARNING_START}`, '  <b>', `  ${LEARNING_END}`, '<c>', LEARNING_START, '<d>', LEARNING_END, '<e>'].join('\n')
    expect(withoutLearning(page)).toBe('<a>\n<c>\n<e>')
    expect(withoutLearning('<a>\n<b>')).toBe('<a>\n<b>')
  })

  it('refuses a page whose markers do not pair up or do not stand on their own line', () => {
    expect(() => withoutLearning(`${LEARNING_START}\n<a>`)).toThrow(/no .* after/)
    expect(() => withoutLearning(`<a>\n${LEARNING_END}`)).toThrow(/no .* before/)
    expect(() => withoutLearning(`${LEARNING_START}\n${LEARNING_START}\n${LEARNING_END}`)).toThrow(/twice/)
    expect(() => withoutLearning(`<nav> ${LEARNING_START}\n<a>`)).toThrow(/line of its own/)
  })
})
