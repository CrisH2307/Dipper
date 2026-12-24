import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

/** Build the product page into `outDir`: the same build as `npm run build:client`, into a folder of the test. */
export const buildPage = (outDir: string): void => {
  const vitePackage = createRequire(import.meta.url).resolve('vite/package.json')
  const viteBin = join(dirname(vitePackage), (JSON.parse(readFileSync(vitePackage, 'utf8')) as { bin: { vite: string } }).bin.vite)
  execFileSync(process.execPath, [viteBin, 'build', 'packages/client', '--outDir', outDir, '--emptyOutDir', '--logLevel', 'error'], { stdio: 'inherit' })
}
