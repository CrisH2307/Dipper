import { connect } from 'node:net'

/**
 * True when a program on this machine accepts connections on `port`, over
 * IPv4 or IPv6.
 *
 * Asked by connecting, not by trying to listen. Whether a second listener is
 * refused depends on the system and on which addresses the first one took,
 * so a listen that works proves nothing everywhere. A connection that is
 * accepted is proof on every system. No answer within `timeoutMs` counts as
 * taken: the port is then not one to hand out.
 */
export const portInUse = async (port: number, timeoutMs = 300): Promise<boolean> => {
  for (const host of ['127.0.0.1', '::1']) if (await accepts(host, port, timeoutMs)) return true
  return false
}

const accepts = (host: string, port: number, timeoutMs: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = connect({ host, port })
    const done = (answer: boolean): void => {
      socket.destroy()
      resolve(answer)
    }
    socket.setTimeout(timeoutMs, () => done(true))
    socket.once('connect', () => done(true))
    // Refused: nothing listens there. An address family this machine lacks ends here too.
    socket.once('error', () => done(false))
  })

/** The first port from `from` on that nothing listens on, or null when the next `tries` ports are all taken. */
export const freePort = async (from: number, tries = 20): Promise<number | null> => {
  for (let port = from; port < from + tries && port <= 65535; port++) if (!(await portInUse(port))) return port
  return null
}
