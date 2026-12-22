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

  it('keeps the editor itself', () => {
    const built = withoutLearning(editorPage)
    for (const part of ['class="brand"', 'id="editor"', 'id="status"', 'id="offline"', './src/main.ts']) expect(built, part).toContain(part)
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
