import { connect, createServer } from 'node:net'
import type { AddressInfo, Server, Socket } from 'node:net'

export interface Link {
  /** The address a tab uses in place of the relay's own: pass it as `?relay=`. */
  readonly url: string
  /** End every open connection and refuse new ones. */
  cut(): Promise<void>
  /** Accept connections again, on the same port. */
  restore(): Promise<void>
}

/**
 * A TCP link between a tab and the relay that a test can cut. A cut ends the
 * open connections with no WebSocket close frame and refuses new ones. That
 * is what the browser's own WebSocket sees when the network drops or the
 * relay goes down, which the page's "Go offline" button does not exercise.
 */
export const openLink = async (relayPort: number): Promise<Link> => {
  const sockets = new Set<Socket>()
  let server: Server | null = null
  let port = 0

  const track = (socket: Socket, other: Socket): void => {
    sockets.add(socket)
    // A reset connection reports an error. The close event that follows does the cleanup.
    socket.on('error', () => {})
    socket.on('close', () => {
      sockets.delete(socket)
      other.destroy()
    })
  }

  const restore = (): Promise<void> =>
    new Promise((resolve, reject) => {
      const next = createServer((fromTab) => {
        const toRelay = connect({ port: relayPort, host: 'localhost' })
        track(fromTab, toRelay)
        track(toRelay, fromTab)
        fromTab.pipe(toRelay)
        toRelay.pipe(fromTab)
      })
      next.once('error', reject)
      // Port 0 the first time, so the system picks a free one. The same port after a cut.
      next.listen(port, '127.0.0.1', () => {
        port = (next.address() as AddressInfo).port
        server = next
        resolve()
      })
    })

  const cut = (): Promise<void> =>
    new Promise((resolve) => {
      const closing = server
      server = null
      if (closing === null) resolve()
      else closing.close(() => resolve())
      for (const socket of sockets) socket.destroy()
    })

  await restore()
  return {
    get url() {
      return `ws://127.0.0.1:${port}`
    },
    cut,
    restore,
  }
}
