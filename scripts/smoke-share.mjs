// Tries the share start from end to end, on this machine, with nothing of
// the caller's: a folder made for this run, a key made for this run, a free
// port. Run with: npm run smoke:share
//
// 1. start `scripts/share.mjs` and wait for /healthz
// 2. / is the editor page
// 3. a socket with no link is refused
// 4. a socket with a link from `scripts/make-link.mjs` types a text
// 5. stop the relay, start it again, and read the text back
// 6. the log of both runs holds the expected lines, and never the text that
//    was typed, the token or the key
//
// It runs no tunnel and reaches nothing outside this machine. On a failure
// it prints the log with the key, the token and the text blanked out.
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Doc, PROTOCOL_VERSION, decode, packOps } from '../packages/core/src/index.ts'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const SITE = 'https://smoke.example.ts.net'
// The page is built at every start. A slow machine gets two minutes for it.
const START_MS = 120_000
const STEP_MS = 10_000

const key = randomBytes(32).toString('base64url')
const text = `smoke ${randomBytes(9).toString('hex')} typed`
const dataDir = mkdtempSync(join(tmpdir(), 'dipper-smoke-'))
/** Secrets of this run, blanked out of everything this script prints. The token joins them once it is made. */
const secrets = [
  [key, '<key>'],
  [text, '<text>'],
]
const blank = (value) => secrets.reduce((all, [secret, name]) => all.split(secret).join(name), String(value))

/** Everything the share start printed, both runs, stdout and stderr. This is the log that step 6 reads. */
let log = ''
let running = null

class Failed extends Error {}
const check = (ok, what) => {
  if (!ok) throw new Failed(what)
  console.log(`ok    ${what}`)
}

const within = (promise, ms, what) =>
  Promise.race([
    promise,
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Failed(`gave up after ${ms / 1000} s: ${what}`)), ms)
      promise.then(
        () => clearTimeout(timer),
        () => clearTimeout(timer),
      )
    }),
  ])

/** A port nothing listens on: taken for a moment, then let go. */
const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })

const port = await freePort()
const base = `http://127.0.0.1:${port}`

const start = async () => {
  const child = spawn(process.execPath, ['scripts/share.mjs'], {
    cwd: root,
    env: { ...process.env, DATA_DIR: dataDir, DIPPER_KEY: key, DIPPER_ORIGINS: SITE, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (chunk) => (log += String(chunk)))
  child.stderr.on('data', (chunk) => (log += String(chunk)))
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve(signal ?? code)))
  running = { child, exited }
  const up = (async () => {
    for (;;) {
      const early = await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve('still running'), 200))])
      if (early !== 'still running') throw new Failed(`the share start ended by itself with ${early}`)
      const res = await fetch(`${base}/healthz`).catch(() => null)
      if (res !== null && res.status === 200) return
    }
  })()
  await within(up, START_MS, 'the share start answers /healthz')
}

const stop = async () => {
  const { child, exited } = running
  running = null
  child.kill('SIGTERM')
  return within(exited, STEP_MS, 'the share start stops when asked')
}

/** Open a socket on /ws and collect what the relay sends, decoded. */
const connect = async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`)
  const got = []
  const waiting = []
  let closed = false
  const wake = () => {
    for (const each of waiting.splice(0)) each()
  }
  ws.addEventListener('message', (event) => {
    got.push(decode(String(event.data)))
    wake()
  })
  ws.addEventListener('close', () => {
    closed = true
    wake()
  })
  await within(
    new Promise((resolve, reject) => {
      ws.addEventListener('open', () => resolve())
      ws.addEventListener('error', () => reject(new Failed('the socket on /ws did not open')))
    }),
    STEP_MS,
    'a socket opens on /ws',
  )
  return {
    send: (body) => ws.send(JSON.stringify({ v: PROTOCOL_VERSION, ...body })),
    /** The first message of kind `t`, waited for. */
    next: (t) =>
      within(
        (async () => {
          for (;;) {
            const found = got.find((message) => message.t === t)
            if (found !== undefined) return found
            if (closed) throw new Failed(`the socket closed before any "${t}" came`)
            await new Promise((resolve) => waiting.push(resolve))
          }
        })(),
        STEP_MS,
        `the relay sends "${t}"`,
      ),
    close: () => ws.close(),
  }
}

const hello = (agent, doc, token) => ({ algorithm: 'fuguemax', t: 'hello', doc, agent, version: {}, ...(token === undefined ? {} : { token }) })

let failed = null
try {
  await start()
  check(true, 'the share start builds the page and answers /healthz')

  const page = await fetch(`${base}/`)
  const html = await page.text()
  check(page.status === 200 && (page.headers.get('content-type') ?? '').startsWith('text/html'), '/ is a page')
  check(html.includes('<title>Dipper: editor</title>') && html.includes('id="app"'), '/ is the editor page')
  check(!html.includes('compare.html') && !html.includes('lab.html'), 'the page links to no learning page')

  // The link is made the way the runbook makes it: by the script, with the key in the environment.
  const made = spawnSync(process.execPath, ['scripts/make-link.mjs', '--new', '--role', 'write', '--base', base], {
    cwd: root,
    env: { PATH: process.env.PATH ?? '', DIPPER_KEY: key },
    encoding: 'utf8',
  })
  check(made.status === 0, 'scripts/make-link.mjs makes a link')
  const link = new URL(made.stdout.trim())
  const doc = link.searchParams.get('doc') ?? ''
  const token = new URLSearchParams(link.hash.slice(1)).get('t') ?? ''
  check(doc !== '' && token.includes('.'), 'the link names a document and carries a token')
  secrets.push([token, '<token>'], ...token.split('.').map((part, i) => [part, `<token part ${i + 1}>`]))

  const stranger = await connect()
  stranger.send(hello('smoke-stranger', doc))
  check((await stranger.next('error')).code === 'forbidden', 'a socket with no link is refused')

  const writer = await connect()
  writer.send(hello('smoke-writer', doc, token))
  check((await writer.next('welcome')).role === 'write', 'a socket with the link may write')
  writer.send({ t: 'ops', ops: packOps(new Doc('smoke-writer').insert(0, text)) })
  await writer.next('ack')
  check(true, 'the relay took the typed text')
  writer.close()

  check((await stop()) === 0, 'the relay stops cleanly when asked')
  check(existsSync(join(dataDir, `${doc}.jsonl`)), 'the document is a file in DATA_DIR')

  await start()
  const reader = await connect()
  reader.send(hello('smoke-reader', doc, token))
  const welcome = await reader.next('welcome')
  const copy = new Doc('smoke-reader')
  if (welcome.snapshot !== undefined) copy.loadSnapshot(welcome.snapshot)
  copy.applyAll(welcome.ops)
  check(copy.text() === text, 'after a restart the text is still there')
  reader.close()
  check((await stop()) === 0, 'the relay stops cleanly a second time')

  // Step 6. The log is what a person would keep, so every line of stdout that is JSON is read as a log line.
  const lines = []
  for (const line of log.split('\n')) {
    if (!line.startsWith('{')) continue
    lines.push(JSON.parse(line))
  }
  const count = (event, more = () => true) => lines.filter((line) => line.event === event && more(line)).length
  check(count('start', (line) => line.public === true && line.key === true && line.page === true && line.host === '127.0.0.1' && line.port === port) === 2, 'the log has a start line for each run: public, with a key, with the page')
  check(count('refused', (line) => line.code === 'forbidden' && line.doc === doc) === 1, 'the log has the refusal, with its code')
  check(count('join', (line) => line.doc === doc && line.role === 'write') === 2, 'the log has both joins, with the document and the role')
  check(count('leave', (line) => line.doc === doc && line.room === 0) === 2, 'the log has both leaves, with the room')
  check(count('stop') === 2, 'the log has a stop line for each run')
  check(count('failure') === 0, 'the log has no failure')
  check(!log.includes(text), 'the log does not hold the text that was typed')
  check(!log.includes(token) && token.split('.').every((part) => !log.includes(part)), 'the log does not hold the token, or a part of it')
  check(!log.includes(key), 'the log does not hold the key')
} catch (error) {
  failed = error
}

if (running !== null) running.child.kill('SIGKILL')
rmSync(dataDir, { recursive: true, force: true })

if (failed !== null) {
  console.log(`FAILED  ${blank(failed instanceof Failed ? failed.message : failed instanceof Error ? (failed.stack ?? failed.message) : failed)}`)
  console.log('--- what the share start printed, with the key, the token and the text blanked out ---')
  console.log(blank(log))
  process.exit(1)
}
console.log('smoke-share: all checks passed')
