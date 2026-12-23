import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Doc, PROTOCOL_VERSION, decode, mulberry32, randInt, rgaIntegrate } from '@dipper/core'
import type { DocOptions, Op, ServerMessage, Version } from '@dipper/core'
import { deleteOnRelay } from '../../client/src/delete-doc.ts'
import { SyncClient, platformSocket } from '../../client/src/sync.ts'
import type { SocketFactory, SyncStatus } from '../../client/src/sync.ts'
import { MAX_PAYLOAD, startServer } from '../src/server.ts'
import type { RunningServer } from '../src/server.ts'
import { restoreDoc } from '../src/store/file.ts'
import { entriesOf, frame, linesIn } from './helpers.ts'

const WAIT_MS = 4000

/** Wait for a condition, never for a fixed time. Fails with what it was waiting for. */
const waitFor = async (what: string, ok: () => boolean): Promise<void> => {
  const deadline = Date.now() + WAIT_MS
  while (!ok()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}

/** A bare WebSocket that records what the relay sends, for asserting on exact messages. */
class RawClient {
  readonly messages: ServerMessage[] = []
  closed: { code: number; reason: string } | null = null
  private readonly ws: WebSocket
  private opened = false

  constructor(url: string) {
    this.ws = new WebSocket(url)
    this.ws.onopen = () => {
      this.opened = true
    }
    this.ws.onmessage = (event) => this.messages.push(decode(String(event.data)) as ServerMessage)
    this.ws.onclose = (event) => {
      this.closed = { code: event.code, reason: event.reason }
    }
    // Node 22 reports a connection that never opened with an error and no close.
    this.ws.onerror = () => {
      this.closed ??= { code: 1006, reason: 'connection failed' }
    }
  }

  async open(): Promise<this> {
    await waitFor('the raw socket to open', () => this.opened || this.closed !== null)
    if (!this.opened) throw new Error('the raw socket closed before it opened')
    return this
  }

  send(body: object, algorithm = 'fuguemax'): void {
    this.ws.send(frame(body, algorithm))
  }

  sendRaw(data: string | Uint8Array): void {
    this.ws.send(data)
  }

  hello(agent: string, options: { doc?: string; version?: Version; algorithm?: string } = {}): void {
    this.send({ t: 'hello', doc: options.doc ?? 'notes', agent, version: options.version ?? {} }, options.algorithm)
  }

  /** The message at `index`, once it has arrived. */
  async message(index: number): Promise<ServerMessage> {
    await waitFor(`message ${index} on a raw socket`, () => this.messages.length > index)
    return this.messages[index]!
  }

  async untilClosed(): Promise<{ code: number; reason: string }> {
    await waitFor('the relay to close a raw socket', () => this.closed !== null)
    return this.closed!
  }

  close(): void {
    this.ws.close()
  }
}

interface Peer {
  readonly doc: Doc
  readonly client: SyncClient
  readonly statuses: SyncStatus[]
}

const keys = (ops: readonly Op[]): string[] => ops.map((op) => `${op.id.agent}:${op.id.seq}`)

describe('relay over real WebSockets', () => {
  const servers: RunningServer[] = []
  const peers: Peer[] = []
  const raws: RawClient[] = []
  const dirs: string[] = []
  const serverErrors: unknown[] = []

  afterEach(async () => {
    for (const peer of peers.splice(0)) peer.client.stop()
    for (const raw of raws.splice(0)) raw.close()
    for (const server of servers.splice(0)) await server.close()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
    serverErrors.length = 0
  })

  const tempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'dipper-relay-'))
    dirs.push(dir)
    return dir
  }

  const start = async (dataDir = tempDir(), welcomePartBytes?: number): Promise<{ server: RunningServer; url: string; dataDir: string }> => {
    const server = await startServer({ port: 0, dataDir, onError: (error) => serverErrors.push(error), ...(welcomePartBytes === undefined ? {} : { welcomePartBytes }) })
    servers.push(server)
    return { server, url: `ws://127.0.0.1:${server.port}`, dataDir }
  }

  const raw = async (url: string): Promise<RawClient> => {
    const client = new RawClient(url)
    raws.push(client)
    return client.open()
  }

  /** A core document kept in step by the sync client, over the platform WebSocket unless told otherwise. */
  const peer = (url: string, agent: string, options: { doc?: DocOptions; createSocket?: SocketFactory; watch?: { pingMs: number; silenceMs: number } } = {}): Peer => {
    const doc = new Doc(agent, options.doc)
    const statuses: SyncStatus[] = []
    const client = new SyncClient({
      url,
      docName: 'notes',
      doc,
      retry: { baseMs: 5, maxMs: 40 },
      onStatus: (status) => statuses.push(status),
      ...(options.createSocket === undefined ? {} : { createSocket: options.createSocket }),
      ...(options.watch ?? {}),
    })
    const p: Peer = { doc, client, statuses }
    peers.push(p)
    return p
  }

  const live = async (...list: Peer[]): Promise<void> => {
    for (const p of list) if (p.client.status === 'idle') p.client.start()
    await waitFor('the clients to go live', () => list.every((p) => p.client.status === 'live'))
  }

  /** Every peer holds `total` ops and the relay has acknowledged all of them. */
  const settled = async (total: number, ...list: Peer[]): Promise<void> => {
    await waitFor(`${list.length} clients to hold ${total} ops`, () => list.every((p) => p.doc.allOps().length === total && p.client.pending === 0))
  }

  const expectSame = (...list: Peer[]): void => {
    for (const p of list.slice(1)) {
      expect(p.doc.text()).toBe(list[0]!.doc.text())
      expect(p.doc.itemIds()).toEqual(list[0]!.doc.itemIds())
      expect(p.doc.pendingCount).toBe(0)
    }
  }

  /** The whole log as the relay serves it to a client with an empty document. */
  const logOf = async (url: string, algorithm = 'fuguemax'): Promise<Op[]> => {
    const reader = await raw(url)
    reader.hello(`reader-${raws.length}`, { algorithm })
    const welcome = await reader.message(0)
    reader.close()
    await reader.untilClosed()
    if (welcome.t !== 'welcome') throw new Error(`expected a welcome, got ${JSON.stringify(welcome)}`)
    return [...welcome.ops]
  }

  it('sends a large document to a new client in parts over a real socket, and the client ends with all of it', async () => {
    // Parts of about 300 bytes, so a document of 40 runs comes in many parts.
    const { url, dataDir } = await start(tempDir(), 300)
    const writer = peer(url, 'writer')
    await live(writer)
    for (let i = 0; i < 40; i++) writer.doc.insert(0, `word${i} `)
    await waitFor('the relay to hold what the writer typed', () => writer.client.pending === 0)
    // The last client leaves, so the relay saves a snapshot. The next client to come gets it.
    writer.client.stop()
    await waitFor('the relay to save a snapshot', () => existsSync(join(dataDir, 'notes.snapshot.json')))
    const watcher = await raw(url)
    watcher.hello('watcher')
    const welcome = await watcher.message(0)
    if (welcome.t !== 'welcome') throw new Error(`expected a welcome, got ${JSON.stringify(welcome)}`)
    expect(welcome.parts).toBeGreaterThan(5)
    expect(welcome.snapshot?.runs).toEqual([])
    await waitFor('every part to arrive', () => watcher.messages.length === 1 + welcome.parts!)
    expect(watcher.messages.slice(1).map((m) => (m.t === 'welcome-part' ? m.index : m.t))).toEqual(Array.from({ length: welcome.parts! }, (_, i) => i))

    const loadings: [number, number][] = []
    const doc = new Doc('reader')
    const reader = new SyncClient({ url, docName: 'notes', doc, retry: { baseMs: 5, maxMs: 40 }, onLoading: (done, of) => loadings.push([done, of]) })
    peers.push({ doc, client: reader, statuses: [] })
    reader.start()
    await waitFor('the reader to go live', () => reader.status === 'live')
    expect(doc.text()).toBe(writer.doc.text())
    expect(doc.itemIds()).toEqual(writer.doc.itemIds())
    expect(loadings).toEqual(Array.from({ length: welcome.parts! + 1 }, (_, done) => [done, welcome.parts!]))
    // From here on it is a client like any other: what it types reaches the relay.
    doc.insert(0, 'more ')
    await waitFor('the relay to hold what the reader typed', () => reader.pending === 0)
    expect(serverErrors).toEqual([])
  })

  it('listens on loopback by default and answers a hello with a welcome', async () => {
    const { server, url } = await start()
    expect(server.host).toBe('127.0.0.1')
    expect(server.port).toBeGreaterThan(0)
    const c = await raw(url)
    c.hello('ann')
    expect(await c.message(0)).toEqual({ v: PROTOCOL_VERSION, algorithm: 'fuguemax', t: 'welcome', doc: 'notes', version: {}, ops: [], meta: { title: null } })
  })

  it('answers a ping with a pong before and after the handshake, to that socket only', async () => {
    const { url } = await start()
    const a = await raw(url)
    const b = await raw(url)
    const pong = { v: PROTOCOL_VERSION, t: 'pong' }
    a.send({ t: 'ping' })
    expect(await a.message(0)).toEqual(pong)
    a.hello('ann')
    b.hello('bob')
    expect(await a.message(1)).toMatchObject({ t: 'welcome' })
    expect(await b.message(0)).toMatchObject({ t: 'welcome' })
    a.send({ t: 'ping' })
    expect(await a.message(2)).toEqual(pong)
    // Bob hears of nothing: the next thing he gets is the answer to his own ping.
    b.send({ t: 'ping' })
    expect(await b.message(1)).toEqual(pong)
    expect(b.messages).toHaveLength(2)
  })

  it('a client keeps a quiet link alive with pings, and gives up a relay that stops answering', async () => {
    const { url } = await start()
    // A real relay and real time, with short limits: quiet for ten limits, and still live.
    const a = peer(url, 'ann', { watch: { pingMs: 10, silenceMs: 30 } })
    await live(a)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(a.statuses).toEqual(['connecting', 'syncing', 'live'])

    // A socket that opens, lets the handshake through, and then swallows everything in both directions.
    let muted = false
    const mute: SocketFactory = (to, handlers) => {
      const inner = platformSocket(to, { ...handlers, message: (data) => (muted ? undefined : handlers.message(data)) })
      return { send: (data) => (muted ? undefined : inner.send(data)), close: () => inner.close() }
    }
    const b = peer(url, 'bob', { createSocket: mute, watch: { pingMs: 10, silenceMs: 30 } })
    await live(b)
    muted = true
    await waitFor('the client to give the silent link up', () => b.statuses.includes('connecting', 3))
    muted = false
    await waitFor('the client to be live again on a new socket', () => b.statuses.at(-1) === 'live' && b.statuses.filter((s) => s === 'live').length === 2)
    expect(serverErrors).toEqual([])
  })

  it('keeps a title on disk, tells both sockets, and still has it after a restart', async () => {
    const first = await start()
    const a = await raw(first.url)
    const b = await raw(first.url)
    a.hello('ann')
    b.hello('bob')
    expect(await a.message(0)).toMatchObject({ t: 'welcome', meta: { title: null } })
    await b.message(0)

    const before = Date.now()
    a.send({ t: 'meta', title: '  Kế hoạch tuần này ' })
    const renamed = { v: PROTOCOL_VERSION, t: 'meta', title: 'Kế hoạch tuần này' }
    expect(await a.message(1)).toEqual(renamed)
    expect(await b.message(1)).toEqual(renamed)

    // On disk by the time anyone was told. Stamped with the real clock, which only `main.ts` and this default bring in.
    const file = JSON.parse(readFileSync(join(first.dataDir, 'notes.meta.json'), 'utf8')) as Record<string, unknown>
    expect(file).toMatchObject({ format: 'dipper-meta', version: 1, id: 'notes', title: 'Kế hoạch tuần này', deletedAt: null })
    expect(file.createdAt).toBeGreaterThanOrEqual(before)
    expect(file.updatedAt).toBe(file.createdAt)
    // A title alone starts no log.
    expect(existsSync(join(first.dataDir, 'notes.jsonl'))).toBe(false)

    await first.server.close()
    const second = await start(first.dataDir)
    const c = await raw(second.url)
    c.hello('cat')
    expect(await c.message(0)).toMatchObject({ t: 'welcome', meta: { title: 'Kế hoạch tuần này' } })
  })

  it('refuses a title it cannot keep and closes that socket only', async () => {
    const { url, dataDir } = await start()
    const a = await raw(url)
    const b = await raw(url)
    a.hello('ann')
    b.hello('bob')
    await a.message(0)
    await b.message(0)
    a.send({ t: 'meta', title: 'two\nlines' })
    expect(await a.message(1)).toMatchObject({ t: 'error', code: 'bad-message' })
    await a.untilClosed()
    expect(existsSync(join(dataDir, 'notes.meta.json'))).toBe(false)
    b.send({ t: 'meta', title: 'Fine' })
    expect(await b.message(1)).toMatchObject({ t: 'meta', title: 'Fine' })
  })

  it('deletes a document for both sockets, keeps its files, turns a new hello away, and serves it again after a restore', async () => {
    const { url, dataDir } = await start()
    const a = await raw(url)
    const b = await raw(url)
    a.hello('ann')
    b.hello('bob')
    await a.message(0)
    await b.message(0)
    const ops = new Doc('ann').insert(0, 'kept')
    a.send({ t: 'meta', title: 'Plan' })
    a.send({ t: 'ops', ops })
    await a.message(2)
    await b.message(2)

    const before = Date.now()
    b.send({ t: 'delete' })
    const gone = { v: PROTOCOL_VERSION, t: 'error', code: 'gone', message: 'document notes was deleted' }
    expect(await a.message(3)).toEqual(gone)
    expect(await b.message(3)).toEqual(gone)
    await a.untilClosed()
    await b.untilClosed()

    // Nothing was removed. The log is as it was, and the record says when the delete happened.
    const logPath = join(dataDir, 'notes.jsonl')
    const logBytes = readFileSync(logPath)
    expect(entriesOf(linesIn(logPath))).toHaveLength(ops.length)
    const file = JSON.parse(readFileSync(join(dataDir, 'notes.meta.json'), 'utf8')) as Record<string, unknown>
    expect(file).toMatchObject({ id: 'notes', title: 'Plan' })
    expect(file.deletedAt).toBeGreaterThanOrEqual(before)

    const late = await raw(url)
    late.hello('cat')
    expect(await late.message(0)).toEqual(gone)
    await late.untilClosed()
    // Turning someone away writes nothing: no snapshot is made for a document nobody may open.
    expect(readFileSync(logPath).equals(logBytes)).toBe(true)
    expect(existsSync(join(dataDir, 'notes.snapshot.json'))).toBe(false)

    // The restore runs beside a relay that keeps running.
    expect(restoreDoc(dataDir, 'notes', Date.now())).toMatchObject({ restored: true, record: { title: 'Plan', deletedAt: null } })
    const back = await raw(url)
    back.hello('dan')
    const welcome = await back.message(0)
    expect(welcome).toMatchObject({ t: 'welcome', meta: { title: 'Plan' } })
    if (welcome.t !== 'welcome') throw new Error('expected a welcome')
    const dan = new Doc('dan')
    if (welcome.snapshot !== undefined) dan.loadSnapshot(welcome.snapshot)
    dan.applyAll(welcome.ops)
    expect(dan.text()).toBe('kept')
    expect(serverErrors).toEqual([])
  })

  it('a delete from a page that does not have the document open stops a tab that does, and a restore lets it back in', async () => {
    const { url, dataDir } = await start()
    const a = peer(url, 'ann')
    await live(a)
    a.doc.insert(0, 'kept')
    await settled(4, a)

    // What the start page does for "Delete for everyone".
    expect(await deleteOnRelay({ url, docName: 'notes', algorithm: 'fuguemax', agent: 'start-page' })).toEqual({ ok: true })
    await waitFor('the open tab to hear the document is gone', () => a.client.status === 'gone')
    expect(a.statuses.at(-1)).toBe('gone')
    // Deleting it again is the same good ending, and a relay that is not there is reported as such.
    expect(await deleteOnRelay({ url, docName: 'notes', algorithm: 'fuguemax', agent: 'again' })).toEqual({ ok: true })
    expect(await deleteOnRelay({ url: 'ws://127.0.0.1:1', docName: 'notes', algorithm: 'fuguemax', agent: 'nobody' })).toMatchObject({ ok: false, why: 'unreachable' })

    // The tab does not come back by itself, however long it waits.
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(a.client.status).toBe('gone')

    restoreDoc(dataDir, 'notes', Date.now())
    const b = peer(url, 'bob')
    await live(b)
    expect(b.doc.text()).toBe('kept')
    expect(serverErrors).toEqual([])
  })

  it('two core clients send interleaved edits and both end with equal text', async () => {
    const { url, dataDir } = await start()
    const ann = peer(url, 'ann')
    const bob = peer(url, 'bob')
    await live(ann, bob)

    const rand = mulberry32(7)
    let total = 0
    let sawDifferentText = false
    for (let round = 0; round < 40; round++) {
      for (const p of [ann, bob]) {
        if (p.doc.length > 3 && rand() < 0.3) total += p.doc.delete(randInt(rand, p.doc.length), 1).length
        else total += p.doc.insert(randInt(rand, p.doc.length + 1), `${p.doc.agent[0]}${round % 10}`).length
      }
      sawDifferentText ||= ann.doc.text() !== bob.doc.text()
      // Let some frames cross between rounds, without waiting for the two to agree.
      if (round % 3 === 0) await new Promise((resolve) => setImmediate(resolve))
    }
    expect(sawDifferentText).toBe(true)

    await settled(total, ann, bob)
    expectSame(ann, bob)
    expect(ann.doc.text().length).toBeGreaterThan(40)
    // Concurrent edits happened: some op was made without having seen the other side's latest.
    const concurrent = ann.doc.allOps().some((op) => op.id.agent === 'ann' && op.id.seq > 0 && bob.doc.allOps().some((other) => other.id.agent === 'bob' && other.lamport === op.lamport))
    expect(concurrent).toBe(true)

    // The log on disk is the header, then lines that hold every op once, and replays to the same document.
    const logged = entriesOf(linesIn(join(dataDir, 'notes.jsonl')))
    expect(logged).toHaveLength(total)
    const replica = new Doc('replica')
    for (const { op } of logged) expect(replica.apply(op)).toBe(1)
    expect(replica.text()).toBe(ann.doc.text())
    expect(replica.itemIds()).toEqual(ann.doc.itemIds())
  })

  it('a client that connects late receives exactly the ops it lacks', async () => {
    const { url } = await start()
    const ann = peer(url, 'ann')
    await live(ann)
    ann.doc.insert(0, 'hello')
    ann.doc.delete(0, 1)
    await settled(6, ann)
    const all = ['ann:0', 'ann:1', 'ann:2', 'ann:3', 'ann:4', 'ann:5']

    const fresh = await raw(url)
    fresh.hello('fresh')
    const everything = await fresh.message(0)
    if (everything.t !== 'welcome') throw new Error('expected a welcome')
    expect(keys(everything.ops)).toEqual(all)
    expect(everything.ops).toEqual(ann.doc.allOps())
    expect(everything.version).toEqual({ ann: 6 })

    const behind = await raw(url)
    behind.hello('behind', { version: { ann: 4 } })
    const tail = await behind.message(0)
    if (tail.t !== 'welcome') throw new Error('expected a welcome')
    expect(keys(tail.ops)).toEqual(['ann:4', 'ann:5'])
    expect(tail.version).toEqual({ ann: 6 })

    const current = await raw(url)
    current.hello('current', { version: { ann: 6 } })
    expect(await current.message(0)).toMatchObject({ t: 'welcome', ops: [], version: { ann: 6 } })

    // Later edits reach each of them once, as live ops and not as another welcome.
    const more = ann.doc.insert(0, '!')
    for (const c of [fresh, behind, current]) expect(await c.message(1)).toMatchObject({ t: 'ops', ops: more })
  })

  it('a late client with edits of its own ends up equal to the others', async () => {
    const { url } = await start()
    const ann = peer(url, 'ann')
    const bob = peer(url, 'bob')
    const late = peer(url, 'cat')
    late.doc.insert(0, 'offline work')
    await live(ann, bob)
    ann.doc.insert(0, 'ann was here. ')
    bob.doc.insert(0, 'bob too. ')
    await live(late)
    await settled(12 + 14 + 9, ann, bob, late)
    expectSame(ann, bob, late)
  })

  it('a client with the wrong algorithm tag is refused', async () => {
    const { url } = await start()
    const ann = peer(url, 'ann')
    await live(ann)
    ann.doc.insert(0, 'fugue')
    await settled(5, ann)

    const wrong = await raw(url)
    wrong.hello('bob', { algorithm: 'rga' })
    expect(await wrong.message(0)).toMatchObject({ t: 'error', code: 'algorithm-mismatch', message: 'document notes uses fuguemax, not rga' })
    await wrong.untilClosed()
    expect(wrong.messages).toHaveLength(1)

    // The sync client reports it and stops, with its document untouched.
    const rga = peer(url, 'cat', { doc: { integrate: rgaIntegrate } })
    rga.doc.insert(0, 'rga')
    rga.client.start()
    await waitFor('the rga client to be refused', () => rga.client.status === 'refused')
    expect(rga.doc.text()).toBe('rga')
    expect(rga.statuses).toEqual(['connecting', 'syncing', 'refused'])

    // The document and its first client are unharmed.
    ann.doc.insert(5, '!')
    await settled(6, ann)
    expect(keys(await logOf(url))).toEqual(['ann:0', 'ann:1', 'ann:2', 'ann:3', 'ann:4', 'ann:5'])
  })

  it('a second connection with the same agent is refused', async () => {
    const { url } = await start()
    const first = await raw(url)
    first.hello('ann')
    await first.message(0)

    const second = await raw(url)
    second.hello('ann')
    expect(await second.message(0)).toMatchObject({ t: 'error', code: 'agent-in-use' })
    await second.untilClosed()

    const viaClient = peer(url, 'ann')
    viaClient.client.start()
    await waitFor('the second sync client to be refused', () => viaClient.client.status === 'refused')

    // The first connection still works.
    const ops = new Doc('ann').insert(0, 'ok')
    first.send({ t: 'ops', ops })
    expect(await first.message(1)).toEqual({ v: PROTOCOL_VERSION, t: 'ack', version: { ann: 2 } })
    expect(first.closed).toBe(null)

    // Once it is gone the agent may connect again.
    first.close()
    await first.untilClosed()
    const third = await raw(url)
    third.hello('ann', { version: { ann: 2 } })
    expect(await third.message(0)).toMatchObject({ t: 'welcome', ops: [], version: { ann: 2 } })
  })

  it('forgets an empty document once its last connection is gone', async () => {
    const { url } = await start()
    const first = await raw(url)
    first.hello('ann', { algorithm: 'rga' })
    expect(await first.message(0)).toMatchObject({ t: 'welcome', algorithm: 'rga' })
    first.close()
    await first.untilClosed()
    // The relay hears of the close a moment after the client does, so ask until it has.
    let answer: ServerMessage | undefined
    for (let attempt = 0; answer?.t !== 'welcome' && attempt < 200; attempt++) {
      const next = await raw(url)
      next.hello(`bob${attempt}`)
      answer = await next.message(0)
      next.close()
    }
    expect(answer).toMatchObject({ t: 'welcome', algorithm: 'fuguemax' })
  })

  it('a client that goes offline and straight back online is let in again', async () => {
    const { url } = await start()
    const ann = peer(url, 'ann')
    const bob = peer(url, 'bob')
    await live(ann, bob)
    for (let round = 0; round < 25; round++) {
      ann.client.setOnline(false)
      ann.doc.insert(ann.doc.length, 'x')
      bob.doc.insert(0, 'y')
      ann.client.setOnline(true)
      await waitFor(`round ${round}: ann to be live or refused`, () => ann.client.status === 'live' || ann.client.status === 'refused')
      expect(ann.client.status, `round ${round}`).toBe('live')
    }
    await settled(50, ann, bob)
    expectSame(ann, bob)
  })

  it('a relay closed and started again on the same data directory serves the same document', { timeout: 15000 }, async () => {
    const first = await start()
    let url = first.url
    // The second relay gets another port, so this client looks the address up on every attempt.
    const ann = peer(url, 'ann', { createSocket: (_url, handlers) => platformSocket(url, handlers) })
    await live(ann)
    ann.doc.insert(0, 'before')
    await settled(6, ann)
    const before = await logOf(url)
    expect(before).toEqual(ann.doc.allOps())

    await first.server.close()
    await waitFor('ann to notice the relay is gone', () => ann.client.status === 'connecting')
    ann.doc.insert(6, ' during')
    expect(ann.client.pending).toBe(7)

    const second = await start(first.dataDir)
    url = second.url
    await waitFor('ann to reconnect', () => ann.client.status === 'live')
    await settled(13, ann)

    // Same ops in the same order as before the restart, then the ones made while it was down.
    const after = await logOf(url)
    expect(after.slice(0, 6)).toEqual(before)
    expect(after).toEqual(ann.doc.allOps())
    const bob = peer(url, 'bob')
    await live(bob)
    await settled(13, bob)
    expectSame(ann, bob)
    expect(bob.doc.text()).toBe('before during')
  })

  it('a client started while the relay is down keeps retrying and syncs once it is up', async () => {
    // A port nothing listens on: taken from a relay that has been closed again.
    const gone = await start()
    await gone.server.close()
    let url = gone.url
    let attempts = 0
    const ann = peer(url, 'ann', {
      createSocket: (_url, handlers) => {
        attempts++
        return platformSocket(url, handlers)
      },
    })
    ann.doc.insert(0, 'early')
    ann.client.start()
    await waitFor('four connection attempts', () => attempts >= 4)
    expect(ann.client.status).toBe('connecting')

    const up = await start()
    url = up.url
    await live(ann)
    await settled(5, ann)
    expect(keys(await logOf(url))).toEqual(['ann:0', 'ann:1', 'ann:2', 'ann:3', 'ann:4'])
  })

  it('closes its clients with 1001 and stops accepting connections', async () => {
    const { server, url } = await start()
    const c = await raw(url)
    c.hello('ann')
    await c.message(0)
    await server.close()
    expect(await c.untilClosed()).toEqual({ code: 1001, reason: 'relay shutting down' })
    await server.close()

    const refused = new RawClient(url)
    raws.push(refused)
    await expect(refused.open()).rejects.toThrow(/closed before it opened/)
  })

  it('does not wait on a peer that never answers the close frame', async () => {
    const server = await startServer({ port: 0, dataDir: tempDir(), closeGraceMs: 20 })
    servers.push(server)
    // A hand made upgrade over plain TCP, so nothing on this side speaks WebSocket afterwards.
    const socket = connect(server.port, '127.0.0.1')
    let received = ''
    let gone = false
    socket.on('data', (chunk) => {
      received += chunk.toString('latin1')
    })
    socket.on('close', () => {
      gone = true
    })
    socket.on('error', () => {})
    const request = ['GET / HTTP/1.1', `Host: 127.0.0.1:${server.port}`, 'Upgrade: websocket', 'Connection: Upgrade', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13']
    socket.write(`${request.join('\r\n')}\r\n\r\n`)
    await waitFor('the upgrade to finish', () => received.includes('101 Switching Protocols'))

    await server.close()
    await waitFor('the silent socket to be cut', () => gone)
    socket.destroy()
  })

  it('fails to start on a port that is taken', async () => {
    const { server } = await start()
    await expect(startServer({ port: server.port, dataDir: tempDir() })).rejects.toThrow(/EADDRINUSE/)
  })

  it('closes a connection that sends a frame above the limit, and keeps serving the others', async () => {
    const { url } = await start()
    const other = await raw(url)
    other.hello('bob')
    await other.message(0)

    const big = await raw(url)
    big.hello('ann')
    await big.message(0)
    big.sendRaw(JSON.stringify({ v: PROTOCOL_VERSION, t: 'ops', ops: [], padding: 'x'.repeat(MAX_PAYLOAD) }))
    expect((await big.untilClosed()).code).toBe(1009)

    const ops = new Doc('bob').insert(0, 'ok')
    other.send({ t: 'ops', ops })
    expect(await other.message(1)).toMatchObject({ t: 'ack', version: { bob: 2 } })
    expect(serverErrors).toEqual([])
  })

  it('reads a binary frame as text', async () => {
    const { url } = await start()
    const c = await raw(url)
    c.sendRaw(new TextEncoder().encode(JSON.stringify({ v: PROTOCOL_VERSION, algorithm: 'fuguemax', t: 'hello', doc: 'notes', agent: 'ann', version: {} })))
    expect(await c.message(0)).toMatchObject({ t: 'welcome' })
  })

  it('reports a damaged log, closes that connection with 1011, and keeps serving other documents', async () => {
    const { url, dataDir } = await start()
    writeFileSync(join(dataDir, 'broken.jsonl'), 'not a log\n')
    const c = await raw(url)
    c.hello('ann', { doc: 'broken' })
    expect(await c.untilClosed()).toEqual({ code: 1011, reason: 'internal error' })
    expect(c.messages).toEqual([])
    expect(serverErrors).toHaveLength(1)
    expect(String(serverErrors[0])).toMatch(/corrupt log .*broken\.jsonl/)

    const ok = await raw(url)
    ok.hello('ann')
    expect(await ok.message(0)).toMatchObject({ t: 'welcome' })
  })
})
