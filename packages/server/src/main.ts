import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { readLimits } from './limits.ts'
import type { Limits } from './limits.ts'
import { HEALTH_PATH, WS_PATH, readOrigins, startServer } from './server.ts'

const port = Number(process.env.PORT || '8787')
const host = process.env.HOST || '127.0.0.1'
const dataDir = resolve(process.env.DATA_DIR || './data')
// The folder of the built page. Unset under `npm run dev`, where Vite serves the pages and this is only the relay.
const staticDir = process.env.STATIC_DIR ? resolve(process.env.STATIC_DIR) : undefined

if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`PORT must be a whole number from 0 to 65535, got ${JSON.stringify(process.env.PORT)}`)
  process.exit(1)
}

// The key that links are signed with. Read here and handed on: it is never printed and never written anywhere.
const key = process.env.DIPPER_KEY || undefined
let origins: string[] | undefined
let limits: Limits
try {
  origins = readOrigins(process.env.DIPPER_ORIGINS)
  // Always on here, with defaults for what the environment does not name. Only tests and benchmarks run without.
  limits = readLimits(process.env)
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}

// Better to stop here than to answer every page load with 404.
if (staticDir !== undefined && !existsSync(join(staticDir, 'index.html'))) {
  console.error(`STATIC_DIR has no index.html: ${staticDir}. Build the page first with "npm run build:client".`)
  process.exit(1)
}

try {
  // The one place a clock enters the relay: it stamps the record of a document when its title changes.
  const server = await startServer({
    port,
    host,
    dataDir,
    now: () => Date.now(),
    ...(staticDir === undefined ? {} : { staticDir }),
    ...(key === undefined ? {} : { key }),
    ...(origins === undefined ? {} : { origins }),
    limits,
  })
  const at = `${host.includes(':') ? `[${host}]` : host}:${server.port}`
  if (staticDir === undefined) console.log(`dipper relay listening on ws://${at} (data: ${dataDir})`)
  else console.log(`dipper listening on http://${at} (page: ${staticDir}, sockets: ${WS_PATH}, health: ${HEALTH_PATH}, data: ${dataDir})`)
  console.log(key === undefined ? 'no key: every document opens for everyone on this machine' : 'key set: a document opens only from a link made with it (scripts/make-link.mjs)')
  if (origins !== undefined) console.log(`pages that may open a socket: ${origins.join(', ')}`)
  const or = (value: number, unit: string): string => (value === 0 ? 'no limit' : `${value}${unit}`)
  console.log(
    `limits: sockets ${or(limits.maxSockets, '')}, per address ${or(limits.maxSocketsPerAddress, '')}, messages per socket ${
      limits.messagesPerSecond === 0 ? 'no limit' : `${limits.messagesPerSecond} a second after a burst of ${limits.messageBurst}`
    }, waiting for one client ${or(limits.maxWaitingBytes / (1024 * 1024), ' MB')}${limits.trustProxyHeader === null ? '' : `, client address from the header ${limits.trustProxyHeader}`}`,
  )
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
