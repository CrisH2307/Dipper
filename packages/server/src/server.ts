import { rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { WebSocketServer } from 'ws'
import type { RawData } from 'ws'
import { accessWith } from './auth.ts'
import { NO_LIMITS, Pace, SocketCounts, clientAddress, sendWithin } from './limits.ts'
import type { Limits } from './limits.ts'
import type { Log } from './log.ts'
import { Relay } from './relay.ts'
import type { Connection, RelayEvent } from './relay.ts'
import { forMethod, isRead, notAllowed, plain, serveStatic } from './static.ts'
import type { StaticResponse } from './static.ts'
import { FileStores } from './store/file.ts'

/**
 * Largest frame the relay reads, in bytes. The `ws` default is 100 MiB, and
 * with no authentication anyone who can connect could make the relay buffer
 * that much per connection. Clients send ops in batches far below 1 MiB.
 */
export const MAX_PAYLOAD = 1024 * 1024

/**
 * How often the relay asks every socket for a sign of life, in milliseconds.
 * A socket that showed none between two rounds is dropped, so a client that
 * vanished is gone within two rounds: about a minute.
 */
export const PING_INTERVAL_MS = 30_000

/** The one path a deployed relay takes sockets on. The page's `RELAY_PATH` is the same text. */
export const WS_PATH = '/ws'
/** Answers whether the relay is up and can write its documents. For a monitor, not for people. */
export const HEALTH_PATH = '/healthz'

export interface ServerOptions {
  /** 0 picks a free port. */
  readonly port: number
  /** Default `127.0.0.1`: the relay has no authentication, so it stays off the network unless asked. */
  readonly host?: string
  /** Directory of the op logs. Created if missing. */
  readonly dataDir: string
  /**
   * Called with failures of the store or the listener, with the error itself. Default `console.error`, or nothing
   * when `log` is set: the log then has a line for each, and a full error may quote a document.
   */
  readonly onError?: (error: unknown) => void
  /**
   * Gets one event for every join, leave, delete, refusal and failure (`log.ts`). Not set: no log, which is what
   * tests and benchmarks run with. `main.ts` always sets it.
   */
  readonly log?: Log
  /**
   * True when the relay can be reached from the internet although it listens on this machine alone, as behind a
   * tunnel (`DIPPER_PUBLIC=1`). It then starts only with a key and a list of sites.
   */
  readonly public?: boolean
  /** The clock for the records of documents, in milliseconds since 1970. Default `Date.now`. */
  readonly now?: () => number
  /** How long `close` waits for peers to answer the close frame before it cuts them off. Default 1000 ms. */
  readonly closeGraceMs?: number
  /** A snapshot larger than about this many bytes goes to a joining client in parts. Default: the relay's. */
  readonly welcomePartBytes?: number
  /**
   * Folder of the built page (`npm run build:client`). When set, the relay also serves its files, so a deployed
   * Dipper is one address. Unset under `npm run dev`, where Vite serves the pages.
   */
  readonly staticDir?: string
  /**
   * The key that links are signed with (`auth.ts`). When set, a document opens only for a hello with a good token.
   * Not set: every document opens for everyone, and the relay then starts only on this machine's own address.
   */
  readonly key?: string
  /**
   * The sites whose pages may open a socket, each as a browser names it: `https://dipper.example.com`. When set,
   * a socket from a page of any other site is refused. Not set: no page is refused for where it comes from.
   */
  readonly origins?: readonly string[]
  /**
   * Limits on sockets and messages (`limits.ts`). Not set: none, which is what tests and benchmarks run with.
   * `main.ts` always sets them, from the environment or its defaults.
   */
  readonly limits?: Limits
  /** Milliseconds from a clock that does not go back, for the pace of messages. Default `performance.now`. */
  readonly monotonic?: () => number
  /** How often every socket is asked for a sign of life. Default `PING_INTERVAL_MS`. 0: never, and no socket is dropped for silence. */
  readonly pingIntervalMs?: number
}

export interface RunningServer {
  readonly port: number
  readonly host: string
  /** Close every connection, stop listening and release the logs. */
  close(): Promise<void>
}

const toText = (data: RawData): string =>
  (Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data)).toString('utf8')

/** The path of a request target, without its query. Not decoded: it is only compared with fixed paths. */
const pathOf = (target: string | undefined): string => (target ?? '/').split(/[?#]/, 1)[0] ?? '/'

/**
 * Whether the folder of the documents can be written right now: a file is
 * written there and removed. A relay that listens but cannot save would take
 * edits it then loses, so a monitor must see that as down.
 */
const canWrite = async (dataDir: string): Promise<boolean> => {
  // A name no document has: document files start with the document's name, which holds no dot.
  const probe = join(dataDir, `.healthz-${process.pid}`)
  try {
    await writeFile(probe, '')
    await rm(probe, { force: true })
    return true
  } catch {
    return false
  }
}

const health = async (dataDir: string): Promise<StaticResponse> => {
  const ok = await canWrite(dataDir)
  const body = Buffer.from(JSON.stringify({ ok }), 'utf8')
  return {
    status: ok ? 200 : 503,
    headers: { 'content-type': 'application/json; charset=utf-8', 'content-length': String(body.length), 'cache-control': 'no-store' },
    body,
  }
}

/** Why a socket was turned away before it existed, as the log names it, and the answer the client gets. */
const REFUSALS = {
  'wrong-path': '404 Not Found',
  'wrong-site': '403 Forbidden',
  'address-full': '429 Too Many Requests',
  'relay-full': '503 Service Unavailable',
} as const

/**
 * What a relay that is reachable from the internet lacks, as a sentence for
 * the person who starts it, or null when it lacks nothing. A relay behind a
 * tunnel listens on this machine alone, so the rule that a relay with no key
 * stays on this machine would let it through. This is the rule for that
 * case, and it is stricter: a key and a list of sites, both.
 */
export const missingForPublic = (settings: { readonly key: string | undefined; readonly origins: readonly string[] | undefined }): string | null => {
  const missing: string[] = []
  if (settings.key === undefined || settings.key === '') missing.push('DIPPER_KEY (the key that links are made with: without it anyone on the internet could open and delete every document)')
  if (settings.origins === undefined || settings.origins.length === 0) missing.push('DIPPER_ORIGINS (the https address people open, so that no page of another site can connect)')
  if (missing.length === 0) return null
  return `DIPPER_PUBLIC=1 says the relay can be reached from the internet, so it does not start without ${missing.join(' and ')}`
}

/**
 * Whether `host` is an address only this machine can reach: `localhost`,
 * `127.x.x.x` or `::1`. Anything else may be reachable by others, so a relay
 * with no key must not listen there.
 */
export const isLoopback = (host: string): boolean => {
  const name = host.toLowerCase().replace(/^\[(.*)\]$/, '$1')
  return name === 'localhost' || name === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(name)
}

/**
 * Read `DIPPER_ORIGINS`: sites separated by commas. Each comes back as a
 * browser writes it in the `Origin` header, so the check at the upgrade is
 * a plain comparison. Undefined for an empty list: no check. Throws on an
 * entry that is not a site, because a typo here would lock every page out
 * or, worse, be taken for "no list".
 */
export const readOrigins = (text: string | undefined): string[] | undefined => {
  const entries = (text ?? '').split(',').map((entry) => entry.trim()).filter((entry) => entry !== '')
  if (entries.length === 0) return undefined
  return entries.map((entry) => {
    let url: URL | null = null
    try {
      url = new URL(entry)
    } catch {
      // Reported below.
    }
    // The text must end where the site ends: `https://host/` is fine, `https://host/app` and `https://host/?x` are not.
    const site = url !== null && (url.protocol === 'https:' || url.protocol === 'http:') && url.pathname === '/' && url.search === '' && url.hash === ''
    if (url === null || !site) {
      throw new RangeError(`DIPPER_ORIGINS: "${entry}" is not a site. Write each one like https://dipper.example.com`)
    }
    return url.origin
  })
}

/**
 * Bind a relay to a port. One HTTP server takes everything: sockets on
 * `/ws`, the health check on `/healthz`, and the files of the built page
 * when `staticDir` is set. All protocol logic is in `Relay`: this file only
 * moves frames.
 */
export const startServer = (options: ServerOptions): Promise<RunningServer> =>
  new Promise((resolve, reject) => {
    const host = options.host ?? '127.0.0.1'
    const log = options.log
    const report = options.onError ?? (log === undefined ? (error: unknown) => console.error(error) : () => {})
    /** Something broke on the relay's side. The log gets its kind and the document, `onError` the error itself. */
    const failed = (what: 'store' | 'snapshot' | 'cut' | 'server', doc: string | null, error: unknown): void => {
      log?.({ event: 'failure', what, doc, error })
      report(error)
    }
    const now = options.now ?? (() => Date.now())
    // Checked here and not by the caller, so no way of starting a relay can skip it.
    if (options.key === undefined && !isLoopback(host)) {
      reject(new Error(`the relay has no key, so it listens only on this machine. To listen on ${host}, set DIPPER_KEY: without it anyone who reaches that address could open and delete every document`))
      return
    }
    if (options.public === true) {
      const missing = missingForPublic({ key: options.key, origins: options.origins })
      if (missing !== null) {
        reject(new Error(missing))
        return
      }
    }
    // Throws on a key that is too short, before anything listens.
    const access = options.key === undefined ? undefined : accessWith(options.key, now)
    const origins = options.origins === undefined ? null : new Set(options.origins)
    const limits = options.limits ?? NO_LIMITS
    const monotonic = options.monotonic ?? (() => performance.now())
    const counts = new SocketCounts(limits.maxSockets, limits.maxSocketsPerAddress)
    const relay = new Relay(new FileStores(options.dataDir), {
      onSnapshotError: (docName, error) => failed('snapshot', docName, new Error(`no snapshot of ${docName} was saved`, { cause: error })),
      onCutError: (docName, error) => failed('cut', docName, new Error(`the log of ${docName} was not cut all the way`, { cause: error })),
      now,
      ...(log === undefined
        ? {}
        : {
            onEvent: (event: RelayEvent) => {
              if (event.kind === 'refused') log({ event: 'refused', step: 'message', code: event.code, doc: event.doc })
              else if (event.kind === 'join') log({ event: 'join', doc: event.doc, room: event.room, role: event.role })
              else log({ event: event.kind, doc: event.doc, room: event.room })
            },
          }),
      ...(access === undefined ? {} : { access }),
      ...(options.welcomePartBytes === undefined ? {} : { welcomePartBytes: options.welcomePartBytes }),
    })
    const { staticDir, dataDir } = options

    const answer = async (req: IncomingMessage): Promise<StaticResponse> => {
      const method = req.method ?? 'GET'
      if (pathOf(req.url) === HEALTH_PATH) return isRead(method) ? forMethod(method, await health(dataDir)) : notAllowed()
      if (staticDir !== undefined) return serveStatic(staticDir, method, req.url ?? '/')
      // Under `npm run dev` Vite serves the pages, and this port is only the relay.
      return plain(404, 'This is the Dipper relay. It serves no page here.')
    }
    const http = createServer((req: IncomingMessage, res: ServerResponse) => {
      answer(req)
        .catch((error: unknown) => {
          failed('server', null, error)
          return plain(500, 'Internal error')
        })
        .then((response) => {
          res.writeHead(response.status, response.headers)
          res.end(response.body ?? undefined)
        })
    })

    // `noServer`: this file decides which paths may become sockets, and `ws` does the handshake.
    const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD })
    const refuseUpgrade = (socket: Duplex, why: keyof typeof REFUSALS): void => {
      log?.({ event: 'refused', step: 'connect', code: why, doc: null, sockets: wss.clients.size })
      socket.end(`HTTP/1.1 ${REFUSALS[why]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
    }
    http.on('upgrade', (req, socket, head) => {
      const path = pathOf(req.url)
      const origin = req.headers.origin
      // A relay that serves no page also takes the bare address, as `npm run dev` and the tests name it.
      if (path !== WS_PATH && !(path === '/' && staticDir === undefined)) refuseUpgrade(socket, 'wrong-path')
      // A browser always says which site the page is from, and a page cannot change that. A socket that names no
      // site comes from a program, which could name any site, so refusing it would stop nobody.
      else if (origins !== null && origin !== undefined && !origins.has(origin)) refuseUpgrade(socket, 'wrong-site')
      else {
        // Asked last, so a request that is refused for another reason tells nobody how full the relay is.
        const address = clientAddress(req.socket.remoteAddress, req.headers, limits.trustProxyHeader)
        const room = counts.verdict(address)
        // 503: the relay is full, for everyone. 429: this address has its share. A page tries again by itself, slowly.
        if (room === 'full') refuseUpgrade(socket, 'relay-full')
        else if (room === 'address-full') refuseUpgrade(socket, 'address-full')
        else {
          wss.handleUpgrade(req, socket, head, (ws) => {
            // Counted once the socket exists and until it closes. A handshake that fails on the way counts nothing.
            counts.add(address)
            ws.once('close', () => counts.remove(address))
            wss.emit('connection', ws, req)
          })
        }
      }
    })

    // Sockets that showed a sign of life since the last round of pings. A phone that fell asleep or lost its
    // signal leaves its socket open here, and its caret on everyone's screen. Nothing else would ever close it.
    const alive = new WeakSet<object>()
    const pingIntervalMs = options.pingIntervalMs ?? PING_INTERVAL_MS
    let rounds: ReturnType<typeof setInterval> | null = null
    const round = (): void => {
      for (const ws of wss.clients) {
        if (!alive.has(ws)) {
          // Not `close`: a goodbye to a peer that is gone waits 30 s for an answer. The `close` event does the cleanup.
          ws.terminate()
          continue
        }
        alive.delete(ws)
        // A browser answers a protocol ping by itself, so the page needs no code for this.
        if (ws.readyState === ws.OPEN) ws.ping()
      }
    }

    wss.on('connection', (ws) => {
      // A socket is not judged before it was asked once.
      alive.add(ws)
      ws.on('pong', () => alive.add(ws))
      // One bucket per socket. A socket over its pace is not closed: the relay stops reading from it for as long
      // as the debt takes to earn back, and TCP makes the sender wait. Why not close: DESIGN, "Limits (B14)".
      const pace = limits.messagesPerSecond > 0 ? new Pace(limits.messagesPerSecond, limits.messageBurst, monotonic()) : null
      let held: ReturnType<typeof setTimeout> | null = null
      const conn: Connection = {
        send: (data) => sendWithin(ws, data, limits.maxWaitingBytes),
        close: () => ws.close(),
        // CLOSING already when the peer's close frame has arrived, before the socket is gone.
        isOpen: () => ws.readyState === ws.OPEN,
      }
      ws.on('message', (data) => {
        // Anything that arrives is a sign of life, not only the answer to a ping: behind many frames of a
        // large paste, which the pace lets in slowly, that answer can be half a minute away.
        alive.add(ws)
        try {
          relay.receive(conn, toText(data))
        } catch (error) {
          // Only a failing store gets here. 1011 tells the client it is not its fault.
          failed('store', relay.docOf(conn), error)
          ws.close(1011, 'internal error')
        }
        if (pace === null) return
        const wait = pace.take(monotonic())
        if (wait === 0 || held !== null || ws.readyState !== ws.OPEN) return
        ws.pause()
        // Frames that were already read still arrive while paused. Each is counted, so when the wait is over
        // the debt is looked at again, and the socket is read only once nothing is owed.
        const release = (): void => {
          const more = pace.owed(monotonic())
          if (more > 0) {
            held = setTimeout(release, more)
          } else {
            held = null
            ws.resume()
          }
        }
        held = setTimeout(release, wait)
      })
      ws.on('close', () => {
        if (held !== null) clearTimeout(held)
        relay.disconnect(conn)
      })
      // Without a listener an oversized or broken frame would crash the process.
      // `ws` closes the socket itself, and the close event does the cleanup.
      ws.on('error', () => {})
    })

    let closing: Promise<void> | null = null
    const close = (): Promise<void> => {
      closing ??= new Promise<void>((done, failed) => {
        if (rounds !== null) clearInterval(rounds)
        // 1001 is "going away". A client treats it like any drop and retries.
        for (const ws of wss.clients) {
          // A socket held back for its pace would not read the peer's goodbye either.
          ws.resume()
          ws.close(1001, 'relay shutting down')
        }
        // A peer that never answers would otherwise hold the port for the 30 s `ws` allows.
        const cut = setTimeout(() => {
          for (const ws of wss.clients) ws.terminate()
          // A browser keeps its HTTP connection open between requests. Sockets are not touched by this call.
          http.closeAllConnections()
        }, options.closeGraceMs ?? 1000)
        // Stop listening. Calls back once every connection has ended, sockets included; idle ones are closed at once.
        const httpClosed = new Promise<void>((ended, notEnded) =>
          http.close((error) => {
            // Ends every session and closes the logs, at the moment the last connection has ended: the same moment
            // as before this file had an HTTP server of its own.
            relay.close()
            if (error === undefined) ended()
            else notEnded(error)
          }),
        )
        // Calls back once `ws` has let go of every socket.
        const socketsClosed = new Promise<void>((ended, notEnded) => wss.close((error) => (error === undefined ? ended() : notEnded(error))))
        Promise.all([httpClosed, socketsClosed])
          .finally(() => clearTimeout(cut))
          .then(() => done(), failed)
      })
      return closing
    }

    http.once('error', reject)
    http.once('listening', () => {
      http.off('error', reject)
      http.on('error', (error) => failed('server', null, error))
      wss.on('error', (error) => failed('server', null, error))
      // Started only once the relay listens, so a relay that could not start leaves no timer behind.
      if (pingIntervalMs > 0) rounds = setInterval(round, pingIntervalMs)
      const address = http.address()
      const port = typeof address === 'object' && address !== null ? address.port : options.port
      resolve({ port, host, close })
    })
    http.listen(options.port, host)
  })
