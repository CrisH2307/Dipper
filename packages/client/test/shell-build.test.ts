import { describe, expect, it } from 'vitest'
import { SHELL_LINE, shellHash, shellOf, swSource, workerFile } from '../shell-build.ts'

const file = (path: string, text: string): { path: string; bytes: Uint8Array } => ({ path, bytes: new TextEncoder().encode(text) })

const built = [
  file('index.html', '<script src="./assets/index-1.js"></script>'),
  file('assets/index-1.js', 'console.log(1)'),
  file('assets/index-1.css', 'body{}'),
  file('manifest.webmanifest', '{"name":"Dipper"}'),
  file('icon-192.png', 'png-192'),
  file('icon.svg', '<svg/>'),
  file('compare.html', 'the comparison page'),
  file('lab.html', 'the fault lab'),
  file('sw.js', '// the worker itself'),
]

describe('the shell of a build', () => {
  it('lists the editor page, its hashed assets, the manifest and the icons, and no study page or worker', () => {
    const shell = shellOf(built)
    expect([...shell.files]).toEqual(['assets/index-1.css', 'assets/index-1.js', 'icon-192.png', 'icon.svg', 'index.html', 'manifest.webmanifest'])
  })

  it('gives the same hash for the same files, whatever the order they come in', () => {
    expect(shellHash(built)).toBe(shellHash([...built].reverse()))
    expect(shellHash(built)).toBe(shellHash(built))
  })

  it('changes the hash when one file of the shell changes, public files included', () => {
    const before = shellHash(built)
    for (const path of ['index.html', 'assets/index-1.js', 'manifest.webmanifest', 'icon-192.png']) {
      const changed = built.map((f) => (f.path === path ? file(path, 'changed') : f))
      expect(shellHash(changed), path).not.toBe(before)
    }
  })

  it('does not count compare.html, lab.html or sw.js in the hash', () => {
    const before = shellHash(built)
    for (const path of ['compare.html', 'lab.html', 'sw.js']) {
      expect(shellHash(built.map((f) => (f.path === path ? file(path, 'changed') : f))), path).toBe(before)
    }
  })

  it('moves a file to another path and the hash changes, so a renamed file is not taken for the same one', () => {
    const renamed = built.map((f) => (f.path === 'icon.svg' ? file('icon-old.svg', '<svg/>') : f))
    expect(shellHash(renamed)).not.toBe(shellHash(built))
  })
})

describe('the worker file of the build', () => {
  const source = `const x = 1\n${SHELL_LINE}\nexport {}\n`

  it('puts the hash and the file list into the one line the build replaces', () => {
    const shell = { hash: 'abc', files: ['index.html', 'icon.svg'] }
    const out = swSource(source, shell)
    expect(out).toContain(`const SHELL: Shell = {"hash":"abc","files":["index.html","icon.svg"]}`)
    expect(out).not.toContain(SHELL_LINE)
  })

  it('refuses a worker source whose line is gone, so the build cannot ship a worker with no list', () => {
    expect(() => swSource('const x = 1\n', { hash: 'abc', files: [] })).toThrow(/line/)
  })
})

describe('the worker file as the browser runs it', () => {
  it('is a plain script: no export, valid syntax, and the list inside', async () => {
    const source = `export const A = 1\nexport interface B { x: number }\n${SHELL_LINE}\nexport const c = SHELL.hash\n`
    const out = await workerFile(source, { hash: 'abc', files: ['index.html'] })
    expect(out).not.toMatch(/^export /m)
    expect(out).toMatch(/"hash":\s*"abc"/)
    expect(() => new Function(out)).not.toThrow()
  })
})
