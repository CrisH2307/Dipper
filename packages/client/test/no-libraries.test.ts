import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { describe, expect, it } from 'vitest'
import { importsUnder, where } from '../../core/test/imports.ts'

const PACKAGES = fileURLToPath(new URL('../..', import.meta.url))
const CLIENT = join(PACKAGES, 'client')
/** What ships: the core, the pages and the relay. `packages/yardstick` is for measuring only. */
const SHIPPED = ['core', 'client', 'server']
/** The CRDT libraries that `packages/yardstick` measures Dipper against, and that package itself. */
const NOT_SHIPPED = ['yjs', 'loro-crdt', '@dipper/yardstick']

const filesUnder = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? filesUnder(join(dir, entry.name)) : [join(dir, entry.name)]))

/**
 * Dipper's CRDT is its own. Yjs and Loro are installed for one purpose, the comparison in `packages/yardstick`
 * (AGENTS.md, "Code"). These tests keep them out of everything that ships.
 */
describe('no CRDT library in what ships', () => {
  it('no shipped package imports one, or the package that measures them', () => {
    for (const name of SHIPPED) {
      const found = importsUnder(join(PACKAGES, name, 'src'))
      expect(found.length, name).toBeGreaterThan(10)
      const banned = found.filter((f) => NOT_SHIPPED.some((lib) => f.specifier === lib || f.specifier.startsWith(`${lib}/`)))
      expect(banned.map(where), name).toEqual([])
    }
  })

  it('no shipped package lists one as a dependency', () => {
    for (const name of SHIPPED) {
      const manifest = JSON.parse(readFileSync(join(PACKAGES, name, 'package.json'), 'utf8')) as Record<string, Record<string, string> | undefined>
      const listed = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].flatMap((kind) => Object.keys(manifest[kind] ?? {}))
      expect(listed.filter((dep) => NOT_SHIPPED.includes(dep)), name).toEqual([])
    }
  })

  it('the product build holds neither name in any file', async () => {
    const out = mkdtempSync(join(tmpdir(), 'dipper-product-'))
    try {
      await build({ root: CLIENT, configFile: join(CLIENT, 'vite.config.ts'), logLevel: 'silent', build: { outDir: out, emptyOutDir: true } })
      const files = filesUnder(out)
      // The page, its script and its style sheet at least.
      expect(files.length).toBeGreaterThanOrEqual(3)
      for (const file of files) {
        const text = readFileSync(file, 'utf8').toLowerCase()
        expect(text.includes('yjs'), file).toBe(false)
        expect(text.includes('loro'), file).toBe(false)
      }
    } finally {
      rmSync(out, { recursive: true, force: true })
    }
  })
})
