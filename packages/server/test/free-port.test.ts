import { createServer } from 'node:net'
import type { AddressInfo, Server } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { freePort, portInUse } from '../src/free-port.ts'

const open: Server[] = []
/** Listen on `host`, on `port` or on any free port, and return the port. */
const listen = (host: string, port = 0): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(port, host, () => {
      open.push(server)
      resolve((server.address() as AddressInfo).port)
    })
  })

afterEach(async () => {
  await Promise.all(open.splice(0).map((server) => new Promise((done) => server.close(done))))
})

describe('finding a free port', () => {
  it('sees a listener on the loopback address and on every address', async () => {
    expect(await portInUse(await listen('127.0.0.1'))).toBe(true)
    expect(await portInUse(await listen('0.0.0.0'))).toBe(true)
  })

  it('says free once the listener is gone', async () => {
    const port = await listen('127.0.0.1')
    await new Promise((done) => open.pop()!.close(done))
    expect(await portInUse(port)).toBe(false)
  })

  it('steps over taken ports to the next free one', async () => {
    const first = await listen('127.0.0.1')
    // The port right behind it may be free or not on this machine. If it can be taken, it is taken too.
    const second = await listen('127.0.0.1', first + 1).catch(() => null)
    const found = await freePort(first)
    expect(found).not.toBeNull()
    expect(found).toBeGreaterThan(second ?? first)
    expect(await portInUse(found!)).toBe(false)
  })

  it('gives up when every port it may try is taken', async () => {
    const port = await listen('127.0.0.1')
    expect(await freePort(port, 1)).toBeNull()
  })
})
