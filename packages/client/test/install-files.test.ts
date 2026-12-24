import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const PUBLIC = fileURLToPath(new URL('../public/', import.meta.url))
const page = readFileSync(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8')
const manifest = JSON.parse(readFileSync(`${PUBLIC}manifest.webmanifest`, 'utf8')) as {
  id: string
  name: string
  short_name: string
  start_url: string
  scope: string
  display: string
  theme_color: string
  background_color: string
  icons: { src: string; sizes: string; type: string; purpose: string }[]
}

/** The width and height a PNG file states in its header. */
const pngSize = (file: string): { width: number; height: number } => {
  const bytes = readFileSync(`${PUBLIC}${file}`)
  expect(bytes.subarray(1, 4).toString('latin1'), file).toBe('PNG')
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
}

describe('the manifest', () => {
  it('names the app, opens it in its own window and at the start of its scope', () => {
    expect(manifest.name).toBe('Dipper')
    expect(manifest.short_name).toBe('Dipper')
    expect(manifest.display).toBe('standalone')
    expect(manifest.start_url).toBe('./')
    expect(manifest.scope).toBe('./')
    expect(manifest.id).toBe('./')
  })

  it('takes its colours from the style sheet', () => {
    const css = readFileSync(fileURLToPath(new URL('../src/style.css', import.meta.url)), 'utf8')
    const lightBg = /--bg:\s*(#[0-9a-f]{6})/i.exec(css)?.[1]
    expect(manifest.background_color).toBe(lightBg)
    expect(css.toLowerCase()).toContain(manifest.theme_color.toLowerCase())
  })

  it('lists a 192 and a 512 icon, and a maskable 512 one, and every one of them is a file of the build', () => {
    const want = [
      { sizes: '192x192', purpose: 'any', size: 192 },
      { sizes: '512x512', purpose: 'any', size: 512 },
      { sizes: '512x512', purpose: 'maskable', size: 512 },
    ]
    expect(manifest.icons.map((i) => [i.sizes, i.purpose, i.type])).toEqual(want.map((w) => [w.sizes, w.purpose, 'image/png']))
    for (const [i, w] of want.entries()) {
      const icon = manifest.icons[i]!
      expect(existsSync(`${PUBLIC}${icon.src}`), icon.src).toBe(true)
      expect(pngSize(icon.src), icon.src).toEqual({ width: w.size, height: w.size })
    }
  })
})

describe('the page links the install files', () => {
  it('has a theme colour, an Apple touch icon, a real favicon and the tag that makes an iPhone open it as an app', () => {
    // Not in the file: iOS reads a manifest named there even when a script takes the link out again (`install.ts`).
    expect(page).not.toContain('rel="manifest"')
    expect(page).toContain('<meta name="apple-mobile-web-app-capable" content="yes" />')
    expect(page).toContain(`<meta name="theme-color" content="${manifest.theme_color}" />`)
    expect(page).toContain('<link rel="apple-touch-icon" href="./apple-touch-icon.png" />')
    expect(page).toContain('<link rel="icon" href="./icon.svg" type="image/svg+xml" />')
    expect(page).not.toContain('data:,')
  })

  it('has the Apple touch icon, 180 pixels square, and the favicon file', () => {
    expect(pngSize('apple-touch-icon.png')).toEqual({ width: 180, height: 180 })
    expect(existsSync(`${PUBLIC}icon.svg`)).toBe(true)
  })
})
