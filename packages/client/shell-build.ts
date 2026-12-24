import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { transformWithOxc } from 'vite'
import type { Plugin } from 'vite'
import type { Shell } from './src/sw.ts'

/**
 * The build step of the shell worker. After the bundle is written, it lists
 * the shell files, hashes them, and writes `sw.js` with the hash and the list
 * put into `src/sw.ts`. Only the product build does this (`apply: 'build'`):
 * `npm run dev` has no worker, nothing is emitted and nothing is registered.
 */

/** Pages of the build that are not part of the shell. The product build ships none of them. */
const NOT_SHELL = new Set(['compare.html', 'lab.html', 'sw.js'])

/** The one line of `src/sw.ts` the build replaces. The worker keeps the same text, so the replacement can be checked. */
export const SHELL_LINE = "const SHELL: Shell = { hash: 'dev', files: [] }"

export interface BuiltFile {
  /** The path under the output folder, with `/` between the folders. */
  readonly path: string
  readonly bytes: Uint8Array
}

/** The shell of a build: every file but the study pages and the worker, sorted by path. */
export const shellOf = (files: readonly BuiltFile[]): Shell => {
  const shell = files
    .filter((f) => !NOT_SHELL.has(f.path))
    .map((f) => ({ path: f.path, digest: createHash('sha256').update(f.bytes).digest('hex') }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  // A hash over the path and the content of each file, in path order, so the same files always give the same hash.
  const hash = createHash('sha256')
  for (const f of shell) hash.update(`${f.path}\0${f.digest}\n`)
  return { hash: hash.digest('hex').slice(0, 16), files: shell.map((f) => f.path) }
}

export const shellHash = (files: readonly BuiltFile[]): string => shellOf(files).hash

/** The worker's source with its one line replaced by the build's hash and file list. */
export const swSource = (source: string, shell: Shell): string => {
  if (!source.includes(SHELL_LINE)) throw new Error('src/sw.ts has no SHELL line to fill in')
  return source.replace(SHELL_LINE, `const SHELL: Shell = ${JSON.stringify(shell)}`)
}

/**
 * The worker file that goes out: the TypeScript of `source` with the build's list filled in, as plain script.
 * A worker registered as a classic script cannot hold `export`, so the exports go and the script runs in its own
 * function, which keeps its names out of the worker's global scope.
 */
export const workerFile = async (source: string, shell: Shell): Promise<string> => {
  const { code } = await transformWithOxc(swSource(source, shell), 'sw.ts', { lang: 'ts' })
  return `(() => {\n${code.replace(/^export /gm, '')}})()\n`
}

const readTree = (dir: string, prefix = ''): BuiltFile[] =>
  readdirSync(join(dir, prefix), { withFileTypes: true }).flatMap((entry) => {
    const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) return readTree(dir, path)
    return [{ path, bytes: readFileSync(join(dir, path)) }]
  })

/**
 * Writes `sw.js` into the built folder, from the files in it now. Returns the hash of the shell. The build calls
 * it when the bundle is written; the install test calls it again after it changes one file.
 */
export const writeWorker = async (outDir: string): Promise<string> => {
  const shell = shellOf(readTree(outDir))
  const source = readFileSync(fileURLToPath(new URL('./src/sw.ts', import.meta.url)), 'utf8')
  writeFileSync(join(outDir, 'sw.js'), await workerFile(source, shell))
  return shell.hash
}

export const shellBuild = (): Plugin => {
  let outDir = ''
  return {
    name: 'dipper-shell-worker',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir)
    },
    async closeBundle() {
      await writeWorker(outDir)
    },
  }
}
