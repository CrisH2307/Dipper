import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { connect } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { PROTOCOL_VERSION } from '@dipper/core'
import { startServer } from '../src/server.ts'
import type { RunningServer } from '../src/server.ts'
import { fileFor, serveStatic } from '../src/static.ts'

const dirs: string[] = []
const servers: RunningServer[] = []

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close()
  for (const dir of dirs.splice(0)) {
    // A test may have made the folder read only.
    try {
      chmodSync(dir, 0o755)
    } catch {
      // Already gone.
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

/**
 * A folder shaped like `packages/client/dist`, inside a parent folder that
 * also holds a file the relay must never serve.
 */
const builtPage = (): { staticDir: string; parent: string } => {
  const parent = tempDir('dipper-static-')
  const staticDir = join(parent, 'dist')
  mkdirSync(join(staticDir, 'assets'), { recursive: true })
  writeFileSync(join(parent, 'package.json'), '{"secret":true}')
  writeFileSync(join(parent, 'dist-secret.txt'), 'a folder whose name starts like the served one')
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><title>Dipper</title>')
  writeFileSync(join(staticDir, 'assets', 'index-abc123.js'), 'console.log(1)')
  writeFileSync(join(staticDir, 'assets', 'index-abc123.css'), 'body{}')
  writeFileSync(join(staticDir, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
  writeFileSync(join(staticDir, 'icon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  writeFileSync(join(staticDir, 'app.webmanifest'), '{}')
  writeFileSync(join(staticDir, 'data.json'), '{}')
  writeFileSync(join(staticDir, 'notes.xyz'), 'unknown kind')
  writeFileSync(join(staticDir, 'two words.txt'), 'a name that needs decoding')
  mkdirSync(join(staticDir, 'icons', 'assets'), { recursive: true })
  writeFileSync(join(staticDir, 'icons', 'assets', 'list.json'), '[]')
  return { staticDir, parent }
}

interface Answer {
  readonly status: number
  readonly headers: Record<string, string | string[] | undefined>
  readonly body: string
}

/**
 * One HTTP request with the path sent exactly as written. `fetch` would tidy
 * `/../x` into `/x` before sending, and the test is about what happens when a
 * client does not.
 */
const ask = (port: number, path: string, method = 'GET'): Promise<Answer> =>
  new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, agent: false }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end()
  })

const start = async (options: { staticDir?: string; dataDir?: string } = {}): Promise<{ server: RunningServer; dataDir: string }> => {
  const dataDir = options.dataDir ?? tempDir('dipper-static-data-')
  const server = await startServer({ port: 0, dataDir, onError: () => {}, ...(options.staticDir === undefined ? {} : { staticDir: options.staticDir }) })
  servers.push(server)
  return { server, dataDir }
}

/** Open a socket on `path` and say hello. Resolves with the first frame, or with how the relay refused. */
const hello = (port: number, path: string): Promise<{ first: { t?: string } } | { refused: string }> =>
  new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`)
    ws.on('open', () => ws.send(JSON.stringify({ v: PROTOCOL_VERSION, algorithm: 'fuguemax', t: 'hello', doc: 'notes', agent: 'ann', version: {} })))
    ws.on('message', (data) => {
      resolve({ first: JSON.parse(String(data)) as { t?: string } })
      ws.close()
    })
    ws.on('unexpected-response', (_req, res) => {
      resolve({ refused: `HTTP ${res.statusCode}` })
      res.resume()
    })
    ws.on('error', (error) => resolve({ refused: error.message }))
  })

describe('files of the built page', () => {
  it('answers / with index.html, as html that is checked again on every load', async () => {
    const { staticDir } = builtPage()
    const res = await serveStatic(staticDir, 'GET', '/')
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('text/html; charset=utf-8')
    expect(res.headers['cache-control']).toBe('no-cache')
    expect(res.body?.toString('utf8')).toBe('<!doctype html><title>Dipper</title>')
    expect(res.headers['content-length']).toBe(String(res.body?.length))
    // The address of a document is `/?doc=...`: the query is not part of the file name.
    expect((await serveStatic(staticDir, 'GET', '/?doc=notes&editor=textarea')).status).toBe(200)
    expect((await serveStatic(staticDir, 'GET', '/index.html')).body?.toString('utf8')).toContain('Dipper')
  })

  it('answers a file under assets/ with its type and a cache time of one year', async () => {
    const { staticDir } = builtPage()
    const js = await serveStatic(staticDir, 'GET', '/assets/index-abc123.js')
    expect(js.status).toBe(200)
    expect(js.headers['content-type']).toBe('text/javascript; charset=utf-8')
    // The name holds a hash of the content, so the same name never means other content.
    expect(js.headers['cache-control']).toBe('public, max-age=31536000, immutable')
    expect(js.body?.toString('utf8')).toBe('console.log(1)')
    expect((await serveStatic(staticDir, 'GET', '/assets/index-abc123.css')).headers['content-type']).toBe('text/css; charset=utf-8')
  })

  it('knows the types a built page has, and calls the rest plain bytes', async () => {
    const { staticDir } = builtPage()
    const typeOf = async (path: string): Promise<string | undefined> => (await serveStatic(staticDir, 'GET', path)).headers['content-type']
    expect(await typeOf('/icon.svg')).toBe('image/svg+xml')
    expect(await typeOf('/icon.png')).toBe('image/png')
    expect(await typeOf('/app.webmanifest')).toBe('application/manifest+json')
    expect(await typeOf('/data.json')).toBe('application/json; charset=utf-8')
    expect(await typeOf('/notes.xyz')).toBe('application/octet-stream')
    // A file outside assets/ may change under the same name, so the browser asks again.
    expect((await serveStatic(staticDir, 'GET', '/icon.svg')).headers['cache-control']).toBe('no-cache')
    // Only the folder Vite fills with hashed names is kept for a year, not any path that holds the word.
    expect((await serveStatic(staticDir, 'GET', '/icons/assets/list.json')).headers['cache-control']).toBe('no-cache')
    // The browser must not guess another type than the one named.
    expect((await serveStatic(staticDir, 'GET', '/notes.xyz')).headers['x-content-type-options']).toBe('nosniff')
  })

  it('sends the worker, the manifest and the icons with their own types, and checks them again on every load', async () => {
    const dir = tempDir('dipper-install-')
    const files: [string, string, string][] = [
      ['sw.js', '(() => {})()', 'text/javascript; charset=utf-8'],
      ['manifest.webmanifest', '{}', 'application/manifest+json'],
      ['icon-192.png', 'png', 'image/png'],
      ['icon-maskable-512.png', 'png', 'image/png'],
      ['apple-touch-icon.png', 'png', 'image/png'],
      ['icon.svg', '<svg/>', 'image/svg+xml'],
    ]
    for (const [name, text] of files) writeFileSync(join(dir, name), text)
    for (const [name, , type] of files) {
      const res = await serveStatic(dir, 'GET', `/${name}`)
      expect(res.status, name).toBe(200)
      expect(res.headers['content-type'], name).toBe(type)
      // Not under assets/, so the name is kept while the bytes may change: the browser asks again every time.
      expect(res.headers['cache-control'], name).toBe('no-cache')
    }
  })

  it('decodes the path once, so a name with a space is found', async () => {
    const { staticDir } = builtPage()
    expect((await serveStatic(staticDir, 'GET', '/two%20words.txt')).body?.toString('utf8')).toBe('a name that needs decoding')
    // Decoded once and not twice: `%2520` is the name `%20`, which no file has.
    expect((await serveStatic(staticDir, 'GET', '/two%2520words.txt')).status).toBe(404)
  })

  it('answers HEAD with the headers of GET and no body', async () => {
    const { staticDir } = builtPage()
    const get = await serveStatic(staticDir, 'GET', '/assets/index-abc123.js')
    const head = await serveStatic(staticDir, 'HEAD', '/assets/index-abc123.js')
    expect(head.status).toBe(200)
    expect(head.body).toBeNull()
    expect(head.headers).toEqual(get.headers)
  })

  it('answers 404 for a path that names no file', async () => {
    const { staticDir } = builtPage()
    for (const path of ['/missing.js', '/assets', '/assets/', '/assets/missing.js', '/index.html/x', '//', '/%', '/%E0%A4%A', '/a%00b']) {
      const res = await serveStatic(staticDir, 'GET', path)
      expect(res.status, path).toBe(404)
      expect(res.headers['cache-control'], path).toBe('no-store')
    }
  })

  it('answers 404 for every path that leads out of the folder', async () => {
    const { staticDir } = builtPage()
    const outside = [
      '/../package.json',
      '/%2e%2e/package.json',
      '/%2E%2E%2Fpackage.json',
      '/assets/../../package.json',
      '/assets/..%2f..%2fpackage.json',
      '/./../package.json',
      '/..',
      // A file next to the served folder whose name starts with the folder's name.
      '/../dist-secret.txt',
      '/../dist-secret.txt?x=1',
      '/..%5cpackage.json',
    ]
    for (const path of outside) {
      const res = await serveStatic(staticDir, 'GET', path)
      expect(res.status, path).toBe(404)
      expect(res.body?.toString('utf8') ?? '', path).not.toContain('secret')
    }
    // A path with dots that stays inside is an ordinary path.
    expect((await serveStatic(staticDir, 'GET', '/assets/../index.html')).status).toBe(200)
  })

  it('names no file for a path out of the folder, before the disk is asked', () => {
    const { staticDir } = builtPage()
    expect(fileFor(staticDir, '/')).toBe(join(staticDir, 'index.html'))
    expect(fileFor(staticDir, '/assets/index-abc123.js?v=1')).toBe(join(staticDir, 'assets', 'index-abc123.js'))
    for (const path of ['/../package.json', '/%2e%2e/package.json', '/assets/../../package.json', '/..', '/../dist-secret.txt', '/../dist', 'index.html', '']) {
      expect(fileFor(staticDir, path), path).toBeNull()
    }
  })

  it('does not follow a link in the folder to a file outside it', async () => {
    const { staticDir, parent } = builtPage()
    symlinkSync(join(parent, 'package.json'), join(staticDir, 'link.json'))
    symlinkSync(parent, join(staticDir, 'up'))
    expect((await serveStatic(staticDir, 'GET', '/link.json')).status).toBe(404)
    expect((await serveStatic(staticDir, 'GET', '/up/package.json')).status).toBe(404)
    // A link to a file next to the folder whose name starts with the folder's name.
    symlinkSync(join(parent, 'dist-secret.txt'), join(staticDir, 'near.txt'))
    expect((await serveStatic(staticDir, 'GET', '/near.txt')).status).toBe(404)
    // A link that stays inside is served.
    symlinkSync(join(staticDir, 'index.html'), join(staticDir, 'home.html'))
    expect((await serveStatic(staticDir, 'GET', '/home.html')).status).toBe(200)
  })

  it('refuses every method but GET and HEAD', async () => {
    const { staticDir } = builtPage()
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
      const res = await serveStatic(staticDir, method, '/')
      expect(res.status, method).toBe(405)
      expect(res.headers['allow'], method).toBe('GET, HEAD')
    }
  })
})

describe('one port for the page, the relay and the health check', () => {
  it('serves the built page over HTTP when it is given a folder', async () => {
    const { staticDir } = builtPage()
    const { server } = await start({ staticDir })
    const page = await ask(server.port, '/')
    expect(page.status).toBe(200)
    expect(page.headers['content-type']).toBe('text/html; charset=utf-8')
    expect(page.body).toContain('<title>Dipper</title>')
    const asset = await ask(server.port, '/assets/index-abc123.js')
    expect(asset.headers['cache-control']).toBe('public, max-age=31536000, immutable')
    expect(asset.body).toBe('console.log(1)')
    const head = await ask(server.port, '/', 'HEAD')
    expect(head.status).toBe(200)
    expect(head.body).toBe('')
    expect(head.headers['content-length']).toBe(String('<!doctype html><title>Dipper</title>'.length))
    expect((await ask(server.port, '/', 'POST')).status).toBe(405)
  })

  it('answers 404 over HTTP for paths out of the folder, sent as written', async () => {
    const { staticDir } = builtPage()
    const { server } = await start({ staticDir })
    for (const path of ['/../package.json', '/%2e%2e/package.json', '/assets/../../package.json', '/assets/../../x', '/missing']) {
      const res = await ask(server.port, path)
      expect(res.status, path).toBe(404)
      expect(res.body, path).not.toContain('secret')
    }
  })

  it('serves no page when it has no folder, as under npm run dev', async () => {
    const { server } = await start()
    expect((await ask(server.port, '/')).status).toBe(404)
    expect((await ask(server.port, '/index.html')).status).toBe(404)
    // Not the folder the relay was started in either: that one holds this file.
    expect((await ask(server.port, '/package.json')).status).toBe(404)
  })

  it('listens on this machine alone unless it is given another host', async () => {
    const { server } = await start()
    expect(server.host).toBe('127.0.0.1')
    // Every other address this machine has: a relay that listened on all of them would answer there.
    const others = Object.values(networkInterfaces())
      .flatMap((list) => list ?? [])
      .filter((a) => a.address !== '127.0.0.1')
      .map((a) => a.address)
    for (const host of ['::1', ...others]) {
      const reached = await new Promise<boolean>((resolve) => {
        const socket = connect({ host, port: server.port })
        socket.setTimeout(1000, () => {
          socket.destroy()
          resolve(false)
        })
        socket.on('connect', () => {
          socket.destroy()
          resolve(true)
        })
        socket.on('error', () => resolve(false))
      })
      expect(reached, host).toBe(false)
    }
  })

  it('answers /healthz with 200 while the data folder can be written', async () => {
    const { server, dataDir } = await start()
    const res = await ask(server.port, '/healthz')
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('application/json; charset=utf-8')
    expect(res.headers['cache-control']).toBe('no-store')
    expect(JSON.parse(res.body)).toEqual({ ok: true })
    expect((await ask(server.port, '/healthz?from=monitor')).status).toBe(200)
    expect((await ask(server.port, '/healthz', 'HEAD')).status).toBe(200)
    expect((await ask(server.port, '/healthz', 'POST')).status).toBe(405)
    // The check leaves nothing behind in the folder of the documents.
    expect(readdirSync(dataDir)).toEqual([])
  })

  it('answers /healthz with 503 once the data folder is gone', async () => {
    const { server, dataDir } = await start()
    expect((await ask(server.port, '/healthz')).status).toBe(200)
    rmSync(dataDir, { recursive: true, force: true })
    const res = await ask(server.port, '/healthz')
    expect(res.status).toBe(503)
    expect(JSON.parse(res.body)).toEqual({ ok: false })
  })

  // The administrator may write anywhere, whatever the folder says, so this case can only be seen as another user.
  it.skipIf(process.getuid?.() === 0)('answers /healthz with 503 once the data folder is read only', async () => {
    const { server, dataDir } = await start()
    expect((await ask(server.port, '/healthz')).status).toBe(200)
    chmodSync(dataDir, 0o555)
    expect((await ask(server.port, '/healthz')).status).toBe(503)
    chmodSync(dataDir, 0o755)
    expect((await ask(server.port, '/healthz')).status).toBe(200)
  })

  it('takes a socket on /ws, with or without a page folder', async () => {
    const { staticDir } = builtPage()
    for (const options of [{ staticDir }, {}]) {
      const { server } = await start(options)
      expect(await hello(server.port, '/ws')).toMatchObject({ first: { t: 'welcome' } })
      expect(await hello(server.port, '/ws?x=1')).toMatchObject({ first: { t: 'welcome' } })
    }
  })

  it('refuses a socket on any other path', async () => {
    const { staticDir } = builtPage()
    const { server } = await start({ staticDir })
    for (const path of ['/other', '/ws/', '/ws/x', '/wsx', '/healthz', '/assets/index-abc123.js']) {
      expect(await hello(server.port, path), path).toEqual({ refused: 'HTTP 404' })
    }
  })

  it('takes a socket on the bare address only when it serves no page', async () => {
    // Under `npm run dev` the page and the tests name the relay as `ws://host:port`, with no path.
    const dev = await start()
    expect(await hello(dev.server.port, '/')).toMatchObject({ first: { t: 'welcome' } })
    expect(await hello(dev.server.port, '/other')).toEqual({ refused: 'HTTP 404' })
    // A deployed relay has one way in.
    const { staticDir } = builtPage()
    const deployed = await start({ staticDir })
    expect(await hello(deployed.server.port, '/')).toEqual({ refused: 'HTTP 404' })
  })

  it('still answers HTTP while sockets are open, and closes with both in use', async () => {
    const { staticDir } = builtPage()
    const { server } = await start({ staticDir })
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`)
    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => resolve())
      ws.on('error', reject)
    })
    expect((await ask(server.port, '/')).status).toBe(200)
    expect((await ask(server.port, '/healthz')).status).toBe(200)
    const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)))
    await server.close()
    expect(await closed).toBe(1001)
    await expect(ask(server.port, '/')).rejects.toThrow()
  })
})
