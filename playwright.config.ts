import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineConfig, devices } from '@playwright/test'
import { PAGES_PORT_ENV, RELAY_PORT_ENV } from './e2e/ports.ts'
import { freePort } from './packages/server/src/free-port.ts'

/**
 * The port the tests use for `what`: `wanted`, or the next one no other program has.
 *
 * Picked once, by the first process that reads this file, and kept in the environment: Playwright reads this file
 * again in every test process, after the servers have started, and those must get the same answer.
 */
const pickPort = async (name: string, what: string, wanted: number): Promise<number> => {
  const picked = process.env[name]
  if (picked !== undefined) return Number(picked)
  const port = await freePort(wanted)
  if (port === null) throw new Error(`Port ${wanted} and the 19 after it are all taken, so ${what} cannot start for the browser tests.`)
  process.env[name] = String(port)
  return port
}

const pagesPort = await pickPort(PAGES_PORT_ENV, 'the pages', 5173)
const relayPort = await pickPort(RELAY_PORT_ENV, 'the relay', 8787)
const PAGES = `http://localhost:${pagesPort}`

export default defineConfig({
  testDir: 'e2e',
  // Not `*.test.ts`: those belong to vitest.
  testMatch: '**/*.e2e.ts',
  // One relay and one dev server serve every test, and each test opens several tabs. One at a time keeps a slow
  // runner from turning into timeouts.
  workers: 1,
  fullyParallel: false,
  forbidOnly: process.env.CI !== undefined,
  retries: 0,
  reporter: 'list',
  timeout: 30_000,
  expect: { timeout: 10_000 },
  use: { baseURL: PAGES },
  // `channel: 'chromium'` runs the full browser without a window, not the separate headless shell: the tests
  // exist to see what a person's browser does with keys, the DOM and IndexedDB.
  projects: [
    { name: 'chromium', testIgnore: '**/mobile.e2e.ts', use: { ...devices['Desktop Chrome'], channel: 'chromium' } },
    // A phone's size, touch and user agent. WebKit here is not iOS Safari: docs/PHONE-CHECKS.md is for real phones.
    { name: 'mobile-chrome', testMatch: '**/mobile.e2e.ts', use: { ...devices['Pixel 7'], channel: 'chromium' } },
    { name: 'mobile-webkit', testMatch: '**/mobile.e2e.ts', use: { ...devices['iPhone 15'] } },
    // The recorded walkthrough: slow on purpose, so it is a project of its own and `npm run e2e` stays fast.
    { name: 'walkthrough', testMatch: '**/*.walkthrough.ts', use: { ...devices['Desktop Chrome'], channel: 'chromium' } },
    // Timings of typing: they depend on the machine, so they run by hand (`npm run e2e:latency`) and never block a merge.
    { name: 'latency', testMatch: '**/*.latency.ts', timeout: 120_000, use: { ...devices['Desktop Chrome'], channel: 'chromium' } },
  ],
  webServer: {
    // The same command a person runs, on the two ports picked above.
    command: 'npm run dev',
    url: PAGES,
    // Never a server that is already there. Whatever answers on a port is not known to be Dipper: with another
    // program on 5173 the tests once opened that program's page and failed with "element not found".
    reuseExistingServer: false,
    env: { DATA_DIR: join(tmpdir(), 'dipper-e2e-data'), PORT: String(relayPort), PAGES_PORT: String(pagesPort) },
    stdout: 'pipe',
    stderr: 'pipe',
  },
})
