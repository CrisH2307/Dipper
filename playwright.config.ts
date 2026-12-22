import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineConfig, devices } from '@playwright/test'

const PAGES = 'http://localhost:5173'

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
    { name: 'chromium', use: { ...devices['Desktop Chrome'], channel: 'chromium' } },
    // The recorded walkthrough: slow on purpose, so it is a project of its own and `npm run e2e` stays fast.
    { name: 'walkthrough', testMatch: '**/*.walkthrough.ts', use: { ...devices['Desktop Chrome'], channel: 'chromium' } },
    // Timings of typing: they depend on the machine, so they run by hand (`npm run e2e:latency`) and never block a merge.
    { name: 'latency', testMatch: '**/*.latency.ts', timeout: 120_000, use: { ...devices['Desktop Chrome'], channel: 'chromium' } },
  ],
  webServer: {
    // The same command a person runs: the relay on 8787 and the pages on 5173.
    command: 'npm run dev',
    url: PAGES,
    // Locally a running `npm run dev` is used as it is. Its documents then land in its own data folder.
    reuseExistingServer: process.env.CI === undefined,
    env: { DATA_DIR: join(tmpdir(), 'dipper-e2e-data') },
    stdout: 'pipe',
    stderr: 'pipe',
  },
})
