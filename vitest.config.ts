import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts'],
    // Several tests run hundreds of fuzz seeds each and take 1 to 3 s on the CI runner. The sync fuzz test took
    // 5.6 s there, against 2.3 s where it was written, and failed the default limit of 5 s. A hang still fails,
    // only later.
    testTimeout: 30_000,
  },
})
