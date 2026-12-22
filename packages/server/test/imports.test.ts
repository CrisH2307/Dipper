import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { importsUnder, leaves, where } from '../../core/test/imports.ts'

const SRC = fileURLToPath(new URL('../src', import.meta.url))

/**
 * The relay and the pages meet only in the core: the wire messages are
 * defined there, and each side imports them from there. The relay must never
 * import the pages' code. See `packages/core/test/imports.test.ts` for the
 * rule on the core itself.
 */
describe('imports of the server', () => {
  const found = importsUnder(SRC)

  it('finds the imports it is there to check, the core among them', () => {
    expect(found.length).toBeGreaterThan(10)
    expect(found.some((f) => f.specifier === '@dipper/core')).toBe(true)
  })

  it('never imports the client package', () => {
    expect(found.filter((f) => f.specifier === '@dipper/client' || f.specifier.startsWith('@dipper/client/')).map(where)).toEqual([])
  })

  it('never leaves its own folder through a relative path, so it cannot reach the client that way either', () => {
    expect(found.filter((f) => leaves(SRC, f)).map(where)).toEqual([])
  })
})
