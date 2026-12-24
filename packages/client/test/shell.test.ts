import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerShell } from '../src/shell.ts'

const realNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')

/** Gives the test the navigator it names, or none with a service worker. */
const withNavigator = (value: object): void => {
  Object.defineProperty(globalThis, 'navigator', { value, configurable: true })
}

afterEach(() => {
  if (realNavigator !== undefined) Object.defineProperty(globalThis, 'navigator', realNavigator)
  vi.restoreAllMocks()
})

describe('registering the shell worker', () => {
  it('registers ./sw.js and asks the browser never to take the worker from its HTTP cache', async () => {
    const register = vi.fn(async () => ({}))
    withNavigator({ serviceWorker: { register } })
    registerShell()
    expect(register).toHaveBeenCalledWith('./sw.js', { updateViaCache: 'none' })
  })

  it('does nothing, and says nothing, where the browser has no service workers', () => {
    withNavigator({})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(() => registerShell()).not.toThrow()
    expect(warn).not.toHaveBeenCalled()
  })

  it('reports a failed registration as a warning that names no address and carries no error text', async () => {
    const register = vi.fn(async () => {
      throw new TypeError('the script at https://dipper.example/sw.js did not load')
    })
    withNavigator({ serviceWorker: { register } })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    registerShell()
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1))
    const text = JSON.stringify(warn.mock.calls)
    expect(text).not.toContain('http')
    expect(text).not.toContain('sw.js')
    expect(text).not.toContain('did not load')
  })
})
