import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

const page = (name: string): string => fileURLToPath(new URL(name, import.meta.url))

export default defineConfig({
  // Relative asset addresses, so the built pages work from any folder of a static host.
  base: './',
  // A fixed port that fails when taken, for `npm run dev:client`. `npm run dev` checks the port first and
  // passes the next free one when this one is taken (`scripts/dev.mjs`).
  server: { port: 5173, strictPort: true },
  build: {
    rolldownOptions: {
      input: { index: page('index.html'), compare: page('compare.html'), lab: page('lab.html') },
    },
  },
})
