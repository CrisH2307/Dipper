// Shares Dipper from this machine. Run with: npm run share
//
// It builds the editor page, then starts the relay with that page on
// http://127.0.0.1:8787. The relay stays on this machine's own address: a
// tunnel (docs/DEPLOY-MAC.md) is what puts it on the internet. Because of
// that tunnel the relay is told that it is public (DIPPER_PUBLIC=1), and it
// then starts only with a key and a list of sites:
//
//   DIPPER_KEY      the key that links are made with (scripts/make-link.mjs)
//   DIPPER_ORIGINS  the https address people open
//
// Both come from the environment and from nowhere else. Optional: DATA_DIR
// (default: dipper-data in the home directory, never inside the repo) and
// PORT (default 8787).
//
// The relay's log goes to stdout, one line of JSON per event. Everything
// else this script says goes to stderr, so stdout can be kept as the log.
import { spawn, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { shareSettings } from '../packages/server/src/share.ts'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
// How long the relay gets to stop on its own before it is killed.
const KILL_AFTER_MS = 5000
const say = (line) => console.error(`[share] ${line}`)

const made = shareSettings(process.env, { home: homedir(), repo: root, cwd: process.cwd() })
if (!made.ok) {
  say(`not started: ${made.problem}`)
  say('The steps are in docs/DEPLOY-MAC.md.')
  process.exit(1)
}

// Run as plain node processes, not through npm or a shell: the pid is then
// the program itself, and a signal sent to it cannot stop at a wrapper.
const vitePackage = createRequire(import.meta.url).resolve('vite/package.json')
const viteBin = join(dirname(vitePackage), JSON.parse(readFileSync(vitePackage, 'utf8')).bin.vite)

say('building the page')
// What the build prints goes to stderr, with the rest of what this script says.
const build = spawnSync(process.execPath, [viteBin, 'build', 'packages/client'], { cwd: root, stdio: ['ignore', 2, 2] })
if (build.status !== 0) {
  say('not started: the page could not be built')
  process.exit(1)
}

say(`starting the relay on http://${made.env.HOST}:${made.env.PORT} (documents: ${made.env.DATA_DIR})`)
say('this machine only, until a tunnel is switched on. Ctrl-C stops it.')
const relay = spawn(process.execPath, ['packages/server/src/main.ts'], { cwd: root, env: { ...process.env, ...made.env }, stdio: ['ignore', 'inherit', 'inherit'] })

let stopping = false
let killTimer = null
relay.on('error', (error) => {
  say(`the relay could not start: ${error.message}`)
  process.exit(1)
})
relay.on('exit', (code, signal) => {
  clearTimeout(killTimer)
  // Being asked to stop is not a failure, however the relay ended after that.
  if (stopping) process.exit(code ?? 0)
  say(signal === null ? `the relay ended with code ${code}` : `the relay was stopped by ${signal}`)
  process.exit(code ?? 1)
})

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    // Ctrl-C reaches the relay too. A signal sent to this script alone does not, so it is passed on.
    // A second signal means "now".
    relay.kill(stopping ? 'SIGKILL' : 'SIGTERM')
    if (stopping) return
    stopping = true
    // A relay that does not stop must not keep the port.
    killTimer = setTimeout(() => relay.kill('SIGKILL'), KILL_AFTER_MS)
  })
}
