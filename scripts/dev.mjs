// Starts the relay and the Vite dev server together. Run with: npm run dev
// Every line they print gets a prefix naming its source. When either one
// exits, or on Ctrl-C, the other is stopped too, so no port stays taken.
//
// The relay wants port 8787 and the pages want 5173. When another program
// has one of them, the next free port is used, and the pages are told where
// the relay is. A port named in PORT (the relay) or PAGES_PORT (the pages) is
// used as given.
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { freePort } from '../packages/server/src/free-port.ts'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const RELAY_ENTRY = 'packages/server/src/main.ts'
// How long a process gets to stop on its own before it is killed.
const KILL_AFTER_MS = 3000

if (!existsSync(join(root, RELAY_ENTRY))) {
  console.error(`[dev] ${RELAY_ENTRY} is missing, so there is no relay to start.`)
  console.error('[dev] "npm run dev:client" starts the pages alone. The compare and lab pages need no relay.')
  process.exit(1)
}

// Both run as plain node processes, not through npm or a shell: the pid is
// then the program itself, and a signal sent to it cannot stop at a wrapper.
const vitePackage = createRequire(import.meta.url).resolve('vite/package.json')
const viteBin = join(dirname(vitePackage), JSON.parse(readFileSync(vitePackage, 'utf8')).bin.vite)

const width = 'client'.length
const say = (name, line) => console.log(`${`[${name}]`.padEnd(width + 2)} ${line}`)

// The port to use for `what`: `wanted`, or the next one no other program listens on.
const pickPort = async (what, wanted) => {
  const port = await freePort(wanted)
  if (port === null) {
    say('dev', `port ${wanted} and the 19 after it are all taken, so ${what} cannot start. Stop the program that uses port ${wanted}.`)
    process.exit(1)
  }
  if (port !== wanted) say('dev', `port ${wanted} is taken by another program, so ${what} on port ${port} instead`)
  return port
}
const relayPort = process.env.PORT || String(await pickPort('the relay runs', 8787))
const pagesPort = process.env.PAGES_PORT || String(await pickPort('the pages are', 5173))
say('dev', `open http://localhost:${pagesPort}/?doc=demo (relay on port ${relayPort})`)

const commands = [
  { name: 'relay', args: [RELAY_ENTRY], env: { PORT: relayPort } },
  // `--strictPort`: the port was just checked, and a silent move to yet another one would make the line above wrong.
  { name: 'client', args: [viteBin, 'packages/client', '--port', pagesPort, '--strictPort'], env: { VITE_RELAY_PORT: relayPort } },
]

let stopping = false
let exitCode = 0
let killTimer = null

const running = commands.map(({ name, args, env }) => {
  const child = spawn(process.execPath, args, { cwd: root, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  const entry = { name, child, done: false }
  for (const stream of [child.stdout, child.stderr]) {
    createInterface({ input: stream }).on('line', (line) => say(name, line))
  }
  const ended = (how, code) => {
    if (entry.done) return
    entry.done = true
    say('dev', `${name} ${how}`)
    // The first one to end on its own decides the exit code.
    if (!stopping) exitCode = code
    stopAll()
    if (running.every((r) => r.done)) finish()
  }
  child.on('error', (error) => ended(`could not start: ${error.message}`, 1))
  child.on('exit', (code, signal) => ended(signal === null ? `exited with code ${code}` : `stopped by ${signal}`, code ?? 1))
  return entry
})

function stopAll(force = false) {
  if (stopping && !force) return
  for (const { child, done } of running) {
    if (!done) child.kill(force ? 'SIGKILL' : 'SIGTERM')
  }
  if (stopping) return
  stopping = true
  // A process that ignores the first signal must not keep its port.
  killTimer = setTimeout(() => stopAll(true), KILL_AFTER_MS)
}

function finish() {
  clearTimeout(killTimer)
  // Give the last lines of output a moment to arrive before leaving.
  setTimeout(() => process.exit(exitCode), 100)
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    // Being asked to stop is not a failure. Ctrl-C reaches the children too,
    // and one of them may be seen ending before this handler runs.
    exitCode = 0
    // A second signal means "now".
    const again = stopping
    if (!again) say('dev', `${signal} received, stopping`)
    stopAll(again)
  })
}
