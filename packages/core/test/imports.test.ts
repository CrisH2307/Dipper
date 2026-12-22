import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { importsIn, importsUnder, isRelative, leaves, where } from './imports.ts'

const SRC = fileURLToPath(new URL('../src', import.meta.url))

/**
 * The core is the bottom of the dependency order: the client and the server
 * import it, and it imports neither, and no other package at all. So it runs
 * the same in a browser, in Node and in a test, with no clock, no network and
 * nothing to install. This test is what keeps that true, in place of habit.
 */
describe('imports of the core', () => {
  const found = importsUnder(SRC)

  it('finds the imports it is there to check', () => {
    // A search that found nothing would pass every check below.
    expect(found.length).toBeGreaterThan(40)
    expect(found.map((f) => f.file)).toContain('index.ts')
  })

  it('imports nothing but its own files: every import is a relative path', () => {
    expect(found.filter((f) => !isRelative(f.specifier)).map(where)).toEqual([])
  })

  it('never leaves its own folder through a relative path', () => {
    expect(found.filter((f) => leaves(SRC, f)).map(where)).toEqual([])
  })
})

describe('the search for imports', () => {
  it('sees every form of import, with its line', () => {
    const source = [
      "import { a } from './a.ts'",
      "import type { B } from '../b.ts'",
      "import '@dipper/server'",
      'export { c } from "./c.ts"',
      "export * from './d.ts'",
      "const e = await import('node:fs')",
      "const f = require('ws')",
      'import {',
      '  g,',
      "} from './g.ts'",
      ' * In a comment: undo takes the "q" from "apqs", and import(\'./never.ts\') is only talked about.',
      "// import './commented-out.ts'",
    ].join('\n')
    expect(importsIn(source)).toEqual([
      { line: 1, specifier: './a.ts' },
      { line: 2, specifier: '../b.ts' },
      { line: 3, specifier: '@dipper/server' },
      { line: 4, specifier: './c.ts' },
      { line: 5, specifier: './d.ts' },
      { line: 6, specifier: 'node:fs' },
      { line: 7, specifier: 'ws' },
      { line: 10, specifier: './g.ts' },
    ])
  })

  it('takes a name for a relative path only when it starts with a dot and a slash', () => {
    expect(['./x.ts', '../x.ts', '../../server/src/relay.ts'].every(isRelative)).toBe(true)
    expect(['@dipper/server', 'node:fs', 'ws', '.hidden', '/abs/x.ts'].some(isRelative)).toBe(false)
  })

  it('knows when a relative path ends up outside the folder', () => {
    const at = (file: string, specifier: string) => leaves('/repo/packages/core/src', { file, line: 1, specifier })
    expect(at('doc.ts', './id.ts')).toBe(false)
    expect(at('store/tree.ts', '../types.ts')).toBe(false)
    expect(at('doc.ts', '../test/helpers.ts')).toBe(true)
    expect(at('store/tree.ts', '../../../server/src/relay.ts')).toBe(true)
    // A folder whose name only starts the same is outside too.
    expect(at('doc.ts', '../src-old/doc.ts')).toBe(true)
    expect(at('doc.ts', '@dipper/server')).toBe(false)
  })
})
