import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts'],
    // Several tests run hundreds of fuzz seeds each and take 1 to 3 s on a laptop. The CI runner is two to three
    // times slower, and the default limit of 5 s failed one of them there. A hang still fails, only later.
    testTimeout: 30_000,
  },
})
