import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { importsUnder, leaves, where } from '../../core/test/imports.ts'

const SRC = fileURLToPath(new URL('../src', import.meta.url))

/**
 * The pages and the relay meet only in the core. The pages must never import
 * the relay's code: it needs Node, and a browser has none. See
 * `packages/core/test/imports.test.ts` for the rule on the core itself.
 */
describe('imports of the client', () => {
  const found = importsUnder(SRC)

  it('finds the imports it is there to check, the core among them', () => {
    expect(found.length).toBeGreaterThan(40)
    expect(found.some((f) => f.specifier === '@dipper/core')).toBe(true)
  })

  it('never imports the server package', () => {
    expect(found.filter((f) => f.specifier === '@dipper/server' || f.specifier.startsWith('@dipper/server/')).map(where)).toEqual([])
  })

  it('never leaves its own folder through a relative path, so it cannot reach the server that way either', () => {
    expect(found.filter((f) => leaves(SRC, f)).map(where)).toEqual([])
  })
})
