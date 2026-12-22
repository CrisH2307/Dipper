import { resolve } from 'node:path'
import { startServer } from './server.ts'

const port = Number(process.env.PORT || '8787')
const host = process.env.HOST || '127.0.0.1'
const dataDir = resolve(process.env.DATA_DIR || './data')

if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`PORT must be a whole number from 0 to 65535, got ${JSON.stringify(process.env.PORT)}`)
  process.exit(1)
}

try {
  // The one place a clock enters the relay: it stamps the record of a document when its title changes.
  const server = await startServer({ port, host, dataDir, now: () => Date.now() })
  console.log(`dipper relay listening on ws://${host.includes(':') ? `[${host}]` : host}:${server.port} (data: ${dataDir})`)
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
