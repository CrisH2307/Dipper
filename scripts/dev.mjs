// Starts the relay and the Vite dev server together. Run with: npm run dev
// Every line they print gets a prefix naming its source. When either one
// exits, or on Ctrl-C, the other is stopped too, so no port stays taken.
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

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

const commands = [
  { name: 'relay', args: [RELAY_ENTRY] },
  { name: 'client', args: [viteBin, 'packages/client'] },
]

const width = Math.max(...commands.map((c) => c.name.length))
const say = (name, line) => console.log(`${`[${name}]`.padEnd(width + 2)} ${line}`)

let stopping = false
let exitCode = 0
let killTimer = null

const running = commands.map(({ name, args }) => {
  const child = spawn(process.execPath, args, { cwd: root, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] })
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
