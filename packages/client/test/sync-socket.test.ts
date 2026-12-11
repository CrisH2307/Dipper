import { createServer } from 'node:net'
import { describe, expect, it } from 'vitest'
import { Doc } from '@dipper/core'
import { SyncClient, platformSocket } from '../src/sync.ts'

/** A local port nothing listens on: bound once, then released. */
const deadPort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => resolve(port))
    })
  })

const waitFor = async (what: string, ok: () => boolean): Promise<void> => {
  const deadline = Date.now() + 4000
  while (!ok()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}

describe('platform socket', () => {
  it('reports a connection that cannot be opened as closed, exactly once', async () => {
    const port = await deadPort()
    const events: string[] = []
    const socket = platformSocket(`ws://127.0.0.1:${port}`, {
      open: () => events.push('open'),
      message: () => events.push('message'),
      close: () => events.push('close'),
    })
    await waitFor('the failed connection to be reported', () => events.length > 0)
    // Closing it afterwards, as the client does, must not report it a second time.
    socket.close()
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
    expect(events).toEqual(['close'])
  })

  it('lets the sync client retry when the relay cannot be reached', async () => {
    const port = await deadPort()
    const waits: number[] = []
    const client = new SyncClient({
      url: `ws://127.0.0.1:${port}`,
      docName: 'notes',
      doc: new Doc('ann'),
      retry: { baseMs: 1, maxMs: 4 },
      setTimer: (fn, ms) => {
        waits.push(ms)
        return setTimeout(fn, ms)
      },
    })
    client.start()
    await waitFor('three retries', () => waits.length >= 3)
    client.stop()
    expect(waits.slice(0, 3)).toEqual([1, 2, 4])
    expect(client.status).toBe('idle')
  })
})
