import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { readLimits } from './limits.ts'
import type { Limits } from './limits.ts'
import { logTo } from './log.ts'
import { readOrigins, startServer } from './server.ts'

/** Why the relay does not start, for the person who started it, and the end. Plain words on stderr, not a log line. */
const stop: (why: string) => never = (why) => {
  console.error(why)
  process.exit(1)
}

const port = Number(process.env.PORT || '8787')
const host = process.env.HOST || '127.0.0.1'
const dataDir = resolve(process.env.DATA_DIR || './data')
// The folder of the built page. Unset under `npm run dev`, where Vite serves the pages and this is only the relay.
const staticDir = process.env.STATIC_DIR ? resolve(process.env.STATIC_DIR) : undefined

if (!Number.isInteger(port) || port < 0 || port > 65535) stop(`PORT must be a whole number from 0 to 65535, got ${JSON.stringify(process.env.PORT)}`)

// Whether this relay can be reached from the internet although it listens on this machine alone (`npm run share`).
// Anything but 1, 0 or nothing ends the start: "true" must never be read as "not public".
const publicText = process.env.DIPPER_PUBLIC ?? ''
if (publicText !== '' && publicText !== '0' && publicText !== '1') stop(`DIPPER_PUBLIC must be 1 or 0, got ${JSON.stringify(publicText)}`)
const isPublic = publicText === '1'

// The key that links are signed with. Read here and handed on: it is never printed and never written anywhere.
const key = process.env.DIPPER_KEY || undefined
let origins: string[] | undefined
let limits: Limits
try {
  origins = readOrigins(process.env.DIPPER_ORIGINS)
  // Always on here, with defaults for what the environment does not name. Only tests and benchmarks run without.
  limits = readLimits(process.env)
} catch (error) {
  stop(error instanceof Error ? error.message : String(error))
}

// Better to stop here than to answer every page load with 404.
if (staticDir !== undefined && !existsSync(join(staticDir, 'index.html'))) {
  stop(`STATIC_DIR has no index.html: ${staticDir}. Build the page first with "npm run build:client".`)
}

// One line of JSON per event, on stdout. The one place a clock enters the relay: it stamps these lines, and the
// record of a document when its title changes.
const log = logTo((line) => console.log(line), () => Date.now())

try {
  const server = await startServer({
    port,
    host,
    dataDir,
    now: () => Date.now(),
    log,
    // On this machine alone the terminal is the owner's, and the whole error helps to find a broken file. A public
    // relay prints no error: its message could quote a document, and the log has a line for it anyway.
    onError: isPublic ? () => {} : (error) => console.error(error),
    public: isPublic,
    ...(staticDir === undefined ? {} : { staticDir }),
    ...(key === undefined ? {} : { key }),
    ...(origins === undefined ? {} : { origins }),
    limits,
  })
  log({ event: 'start', host, port: server.port, page: staticDir !== undefined, data: dataDir, key: key !== undefined, public: isPublic, origins: origins ?? [], limits })
  // `once`: a second signal of the same kind while closing falls through to the default and ends the process.
  // One of each kind can arrive for one stop: Ctrl-C reaches the relay, and the script that started it then
  // passes its own signal on. So the stop is one line, however many signals asked for it.
  let closed: Promise<void> | null = null
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      closed ??= server.close().then(
        () => log({ event: 'stop' }),
        (error: unknown) => {
          log({ event: 'failure', what: 'server', doc: null, error })
          process.exitCode = 1
        },
      )
    })
  }
} catch (error) {
  stop(`dipper relay could not start: ${error instanceof Error ? error.message : String(error)}`)
}
