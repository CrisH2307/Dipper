import { describe, expect, it, vi } from 'vitest'
import { keepStorage, wantsHint, wantsManifest } from '../src/install.ts'

const SAFARI = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1'
const CHROME_ON_IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/120.0.0.0 Mobile/15E148 Safari/604.1'
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36'

describe('which pages name the manifest', () => {
  it('leaves it out on a document page of an iPhone or iPad, whose icon would then open the start page without the key', () => {
    expect(wantsManifest({ userAgent: SAFARI, standalone: false }, true)).toBe(false)
    expect(wantsManifest({ userAgent: SAFARI, standalone: true }, true)).toBe(false)
  })

  it('names it on the start page, and on every page of any other device', () => {
    expect(wantsManifest({ userAgent: SAFARI, standalone: false }, false)).toBe(true)
    expect(wantsManifest({ userAgent: ANDROID }, true)).toBe(true)
    expect(wantsManifest({ userAgent: ANDROID }, false)).toBe(true)
  })
})

describe('who gets the hint about the Home Screen', () => {
  it('is for Safari on an iPhone or iPad, and not for an app that was already added', () => {
    expect(wantsHint({ userAgent: SAFARI, standalone: false })).toBe(true)
    expect(wantsHint({ userAgent: SAFARI, standalone: true })).toBe(false)
  })

  it('is not for another browser there, or for another device', () => {
    expect(wantsHint({ userAgent: CHROME_ON_IPHONE, standalone: false })).toBe(false)
    expect(wantsHint({ userAgent: ANDROID })).toBe(false)
  })
})

describe('asking the browser to keep the storage', () => {
  it('does not ask again when the storage is kept already', async () => {
    const persist = vi.fn(async () => true)
    expect(await keepStorage({ persisted: async () => true, persist })).toBe(true)
    expect(persist).not.toHaveBeenCalled()
  })

  it('asks once, and says what the browser answered', async () => {
    for (const answer of [true, false]) {
      const persist = vi.fn(async () => answer)
      expect(await keepStorage({ persisted: async () => false, persist })).toBe(answer)
      expect(persist).toHaveBeenCalledTimes(1)
    }
  })

  it('counts a browser that cannot be asked, or that fails, as one that may clear the storage', async () => {
    expect(await keepStorage(undefined)).toBe(false)
    expect(await keepStorage({ persisted: async () => { throw new Error('no') }, persist: async () => true })).toBe(false)
  })
})
