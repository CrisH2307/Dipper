import { defineConfig } from 'vite'
import { withoutLearning } from './src/product.ts'
import { shellBuild } from './shell-build.ts'

export default defineConfig({
  // Relative asset addresses, so the built page works from any folder of a static host.
  base: './',
  // A fixed port that fails when taken, for `npm run dev:client`. `npm run dev` checks the port first and
  // passes the next free one when this one is taken (`scripts/dev.mjs`).
  server: { port: 5173, strictPort: true },
  // The product build holds the editor and nothing else: `index.html` is the only page built, and the links to
  // the comparison page and the fault lab are cut from it. The dev server still serves all three pages.
  plugins: [{ name: 'dipper-editor-only', apply: 'build', transformIndexHtml: (html: string) => withoutLearning(html) }, shellBuild()],
})
