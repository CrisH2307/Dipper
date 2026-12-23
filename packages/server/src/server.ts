import { WebSocketServer } from 'ws'
import type { RawData } from 'ws'
import { Relay } from './relay.ts'
import type { Connection } from './relay.ts'
import { FileStores } from './store/file.ts'

/**
 * Largest frame the relay reads, in bytes. The `ws` default is 100 MiB, and
 * with no authentication anyone who can connect could make the relay buffer
 * that much per connection. Clients send ops in batches far below 1 MiB.
 */
export const MAX_PAYLOAD = 1024 * 1024


export interface ServerOptions {
  /** 0 picks a free port. */
  readonly port: number
  /** Default `127.0.0.1`: the relay has no authentication, so it stays off the network unless asked. */
  readonly host?: string
  /** Directory of the op logs. Created if missing. */
  readonly dataDir: string
  /** Called with failures of the store or the listener. Default `console.error`. */
  readonly onError?: (error: unknown) => void
  /** The clock for the records of documents, in milliseconds since 1970. Default `Date.now`. */
  readonly now?: () => number
  /** How long `close` waits for peers to answer the close frame before it cuts them off. Default 1000 ms. */
  readonly closeGraceMs?: number
  /** A snapshot larger than about this many bytes goes to a joining client in parts. Default: the relay's. */
  readonly welcomePartBytes?: number
}

export interface RunningServer {
  readonly port: number
  readonly host: string
  /** Close every connection, stop listening and release the logs. */
  close(): Promise<void>
}

const toText = (data: RawData): string =>
  (Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data)).toString('utf8')

/** Bind a relay to a WebSocket port. All protocol logic is in `Relay`: this file only moves frames. */
export const startServer = (options: ServerOptions): Promise<RunningServer> =>
  new Promise((resolve, reject) => {
    const host = options.host ?? '127.0.0.1'
    const report = options.onError ?? ((error: unknown) => console.error(error))
    const relay = new Relay(new FileStores(options.dataDir), {
      onSnapshotError: (docName, error) => report(new Error(`no snapshot of ${docName} was saved`, { cause: error })),
      onCutError: (docName, error) => report(new Error(`the log of ${docName} was not cut all the way`, { cause: error })),
      now: options.now ?? (() => Date.now()),
      ...(options.welcomePartBytes === undefined ? {} : { welcomePartBytes: options.welcomePartBytes }),
    })
    const wss = new WebSocketServer({ port: options.port, host, maxPayload: MAX_PAYLOAD })

    wss.on('connection', (ws) => {
      const conn: Connection = {
        send: (data) => ws.send(data),
        close: () => ws.close(),
        // CLOSING already when the peer's close frame has arrived, before the socket is gone.
        isOpen: () => ws.readyState === ws.OPEN,
      }
      ws.on('message', (data) => {
        try {
          relay.receive(conn, toText(data))
        } catch (error) {
          // Only a failing store gets here. 1011 tells the client it is not its fault.
          report(error)
          ws.close(1011, 'internal error')
        }
      })
      ws.on('close', () => relay.disconnect(conn))
      // Without a listener an oversized or broken frame would crash the process.
      // `ws` closes the socket itself, and the close event does the cleanup.
      ws.on('error', () => {})
    })

    let closing: Promise<void> | null = null
    const close = (): Promise<void> => {
      closing ??= new Promise<void>((done, failed) => {
        // 1001 is "going away". A client treats it like any drop and retries.
        for (const ws of wss.clients) ws.close(1001, 'relay shutting down')
        // A peer that never answers would otherwise hold the port for the 30 s `ws` allows.
        const cut = setTimeout(() => {
          for (const ws of wss.clients) ws.terminate()
        }, options.closeGraceMs ?? 1000)
        // Calls back once every socket is gone.
        wss.close((error) => {
          clearTimeout(cut)
          // Usually a no-op: each socket's close event has already released its document.
          relay.close()
          if (error === undefined) done()
          else failed(error)
        })
      })
      return closing
    }

    wss.once('error', reject)
    wss.once('listening', () => {
      wss.off('error', reject)
      wss.on('error', report)
      const address = wss.address()
      const port = typeof address === 'object' && address !== null ? address.port : options.port
      resolve({ port, host, close })
    })
  })
