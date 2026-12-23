import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { HEALTH_PATH, WS_PATH, startServer } from './server.ts'

const port = Number(process.env.PORT || '8787')
const host = process.env.HOST || '127.0.0.1'
const dataDir = resolve(process.env.DATA_DIR || './data')
// The folder of the built page. Unset under `npm run dev`, where Vite serves the pages and this is only the relay.
const staticDir = process.env.STATIC_DIR ? resolve(process.env.STATIC_DIR) : undefined

if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`PORT must be a whole number from 0 to 65535, got ${JSON.stringify(process.env.PORT)}`)
  process.exit(1)
}

// Better to stop here than to answer every page load with 404.
if (staticDir !== undefined && !existsSync(join(staticDir, 'index.html'))) {
  console.error(`STATIC_DIR has no index.html: ${staticDir}. Build the page first with "npm run build:client".`)
  process.exit(1)
}

try {
  // The one place a clock enters the relay: it stamps the record of a document when its title changes.
  const server = await startServer({ port, host, dataDir, now: () => Date.now(), ...(staticDir === undefined ? {} : { staticDir }) })
  const at = `${host.includes(':') ? `[${host}]` : host}:${server.port}`
  if (staticDir === undefined) console.log(`dipper relay listening on ws://${at} (data: ${dataDir})`)
  else console.log(`dipper listening on http://${at} (page: ${staticDir}, sockets: ${WS_PATH}, health: ${HEALTH_PATH}, data: ${dataDir})`)
  // `once`: a second signal while closing falls through to the default and ends the process.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      server.close().catch((error: unknown) => {
        console.error(error)
        process.exitCode = 1
      })
    })
  }
} catch (error) {
  console.error(`dipper relay could not start: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
