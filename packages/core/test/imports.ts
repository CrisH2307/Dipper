import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'

/** One import found in a source file. `specifier` is the text between the quotes. */
export interface FoundImport {
  /** Path of the file, relative to the folder that was scanned. */
  readonly file: string
  readonly line: number
  readonly specifier: string
}

/** A statement that names a module in its first or its last line: `import … from '…'`, `export … from '…'`, `} from '…'`, `import '…'`. */
const STATEMENT = [/^\s*(?:import|export)\b[^'"]*?\bfrom\s*(['"])([^'"]+)\1/, /^\s*\}\s*from\s*(['"])([^'"]+)\1/, /^\s*import\s*(['"])([^'"]+)\1/]
/** A module named in the middle of a line: `import('…')` and `require('…')`. */
const CALL = /\b(?:import|require)\s*\(\s*(['"])([^'"]+)\1/g

/**
 * The imports in one source text. A search line by line, not a parser: it
 * knows the forms above and skips lines that are comments, so "from" in a
 * sentence is not taken for an import. The tests that use it also check that
 * it found a fair number, because a search that finds nothing proves nothing.
 */
export const importsIn = (source: string): { line: number; specifier: string }[] => {
  const found: { line: number; specifier: string }[] = []
  source.split('\n').forEach((text, index) => {
    if (/^\s*(?:\*|\/\/|\/\*)/.test(text)) return
    const statement = STATEMENT.map((pattern) => pattern.exec(text)).find((match) => match !== null)
    if (statement !== undefined && statement !== null) found.push({ line: index + 1, specifier: statement[2]! })
    else for (const call of text.matchAll(CALL)) found.push({ line: index + 1, specifier: call[2]! })
  })
  return found
}

/** The imports of every TypeScript and JavaScript file under `dir`, folders inside it included. */
export const importsUnder = (dir: string): FoundImport[] => {
  const found: FoundImport[] = []
  const walk = (folder: string): void => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (/\.(ts|mts|js|mjs)$/.test(entry.name)) {
        for (const each of importsIn(readFileSync(path, 'utf8'))) found.push({ file: relative(dir, path), ...each })
      }
    }
  }
  walk(dir)
  return found
}

export const isRelative = (specifier: string): boolean => specifier.startsWith('./') || specifier.startsWith('../')

/** True for a relative import that ends up outside `dir`, the folder that was scanned. */
export const leaves = (dir: string, found: FoundImport): boolean => {
  if (!isRelative(found.specifier)) return false
  const target = resolve(dirname(join(dir, found.file)), found.specifier)
  return target !== dir && !target.startsWith(dir + sep)
}

/** How a failing test names an import: file, line and what was imported. */
export const where = (found: FoundImport): string => `${found.file}:${found.line} imports '${found.specifier}'`
