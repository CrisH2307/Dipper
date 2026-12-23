import { describe, expect, it } from 'vitest'
import { Doc } from '@dipper/core'
import type { Op, ServerMessage, WelcomeMessage, WelcomePartMessage } from '@dipper/core'
import { Relay } from '../src/relay.ts'
import type { RelayOptions } from '../src/relay.ts'
import { MemoryStores } from '../src/store/memory.ts'
import { Conn, frame, history } from './helpers.ts'

/** A relay that holds a document of a few hundred ops, with snapshots every 20 ops and parts of about 400 bytes. */
const setup = (options: RelayOptions = {}) => {
  const steps: Array<() => void> = []
  const relay = new Relay(new MemoryStores(), { snapshotEvery: 20, welcomePartBytes: 400, defer: (step) => steps.push(step), ...options })
  const { ops, reference } = history(3, 260)
  const writer = new Conn()
  relay.receive(writer, frame({ t: 'hello', doc: 'notes', agent: 'writer', version: {} }))
  for (let i = 0; i < ops.length; i += 15) relay.receive(writer, frame({ t: 'ops', ops: ops.slice(i, i + 15) }))
  writer.take()
  const hello = (agent: string, version: Record<string, number> = {}): Conn => {
    const conn = new Conn()
    relay.receive(conn, frame({ t: 'hello', doc: 'notes', agent, version }))
    return conn
  }
  /** Take every step that is waiting, and those they add. */
  const run = (): void => {
    while (steps.length > 0) steps.shift()!()
  }
  return { relay, steps, ops, reference, writer, hello, run }
}

/** The document a client ends with: the snapshot from the parts, then the ops of the welcome, then every ops frame. */
const rebuilt = (frames: readonly ServerMessage[]): Doc => {
  const welcome = frames[0] as WelcomeMessage
  const doc = new Doc('reader')
  const load = doc.beginLoad(welcome.snapshot!)
  for (const part of frames.filter((m): m is WelcomePartMessage => m.t === 'welcome-part')) load.add(part.runs)
  load.finish()
  doc.applyAll(welcome.ops)
  for (const m of frames) if (m.t === 'ops') doc.applyAll(m.ops)
  return doc
}

describe('a join to a large document', () => {
  it('gets a welcome that names the parts, then exactly that many parts in order, one per step', () => {
    const { hello, steps, run, reference } = setup()
    const bob = hello('bob')
    const first = bob.take()
    expect(first.map((m) => m.t)).toEqual(['welcome', 'welcome-part'])
    const welcome = first[0] as WelcomeMessage
    expect(welcome.parts).toBeGreaterThan(3)
    expect(welcome.snapshot?.runs).toEqual([])
    expect(welcome.startOver).toBeUndefined()
    expect(steps).toHaveLength(1)
    // One part per step.
    steps.shift()!()
    const second = bob.take()
    expect(second.map((m) => m.t)).toEqual(['welcome-part'])
    first.push(...second)
    run()
    const rest = bob.take()
    expect(rest.map((m) => m.t)).toEqual(Array.from({ length: welcome.parts! - 2 }, () => 'welcome-part'))
    const parts = [...first, ...rest].filter((m): m is WelcomePartMessage => m.t === 'welcome-part')
    expect(parts.map((p) => p.index)).toEqual(parts.map((_, i) => i))
    expect(parts).toHaveLength(welcome.parts!)
    expect(rebuilt([...first, ...rest]).text()).toBe(reference.text())
  })

  it('holds an op that another client sends during the parts until after the last part, and sends it once', () => {
    const { hello, steps, run, writer, relay, reference } = setup()
    const bob = hello('bob')
    const frames = bob.take()
    steps.shift()!()
    frames.push(...bob.take())
    // In the middle of the parts the writer adds to the document, and says where its caret is.
    const late = new Doc('late')
    const more: Op[] = late.insert(0, 'LATE')
    relay.receive(writer, frame({ t: 'ops', ops: more }))
    relay.receive(writer, frame({ t: 'presence', agent: 'writer', state: null }))
    expect(writer.take().map((m) => m.t)).toEqual(['ack'])
    expect(bob.take()).toEqual([])
    run()
    const rest = bob.take()
    frames.push(...rest)
    const kinds = rest.map((m) => m.t)
    // Every part first, then what was held, in the order it came.
    expect(kinds.slice(-2)).toEqual(['ops', 'presence'])
    expect(kinds.slice(0, -2).every((t) => t === 'welcome-part')).toBe(true)
    const welcome = frames[0] as WelcomeMessage
    expect(welcome.ops.some((op) => op.id.agent === 'late')).toBe(false)
    expect(frames.filter((m) => m.t === 'ops').flatMap((m) => (m.t === 'ops' ? m.ops : []))).toEqual(more)
    const doc = rebuilt(frames)
    reference.applyAll(more)
    expect(doc.text()).toBe(reference.text())
    expect(doc.snapshot()).toEqual({ ...reference.snapshot(), heads: doc.heads() })
    // From here on bob is like any other client.
    const again = late.insert(4, '!')
    relay.receive(writer, frame({ t: 'ops', ops: again }))
    expect(bob.take().map((m) => m.t)).toEqual(['ops'])
  })

  it('answers a ping at once during the parts', () => {
    const { hello, relay, run } = setup()
    const bob = hello('bob')
    bob.take()
    relay.receive(bob, frame({ t: 'ping' }))
    expect(bob.take().map((m) => m.t)).toEqual(['pong'])
    run()
    expect(bob.take().every((m) => m.t === 'welcome-part')).toBe(true)
  })

  it('stops when the client is gone, and gives the same client every part again when it comes back', () => {
    const { hello, relay, steps, run } = setup()
    const bob = hello('bob')
    const parts = (bob.take()[0] as WelcomeMessage).parts!
    relay.disconnect(bob)
    expect(steps).toHaveLength(1)
    // The step that was waiting finds the client gone: it sends nothing and asks for no further step.
    steps.shift()!()
    expect(steps).toEqual([])
    expect(bob.take()).toEqual([])
    const back = hello('bob')
    run()
    expect(back.take().filter((m) => m.t === 'welcome-part')).toHaveLength(parts)
  })

  it('sends an error at once and drops what was held, when the client breaks the protocol during the parts', () => {
    const { hello, relay, writer, run } = setup()
    const bob = hello('bob')
    bob.take()
    relay.receive(writer, frame({ t: 'ops', ops: new Doc('late').insert(0, 'x') }))
    relay.receive(bob, frame({ t: 'hello', doc: 'notes', agent: 'bob', version: {} }))
    expect(bob.take().map((m) => m.t)).toEqual(['error'])
    expect(bob.closed).toBe(true)
    run()
    expect(bob.take()).toEqual([])
  })

  it('tells a client that is behind to start over, in parts too', () => {
    const { hello, run, reference } = setup()
    // A version that names an agent at 0 holds nothing, but is not empty: after the cut it is behind the log.
    const old = hello('old', { nobody: 0 })
    run()
    const frames = old.take()
    const welcome = frames[0] as WelcomeMessage
    expect(welcome.startOver).toBe(true)
    expect(welcome.parts).toBe(frames.filter((m) => m.t === 'welcome-part').length)
    expect(rebuilt(frames).text()).toBe(reference.text())
  })

  it('sends a snapshot under the limit whole, and every snapshot whole when told to', () => {
    for (const welcomePartBytes of [undefined, Number.POSITIVE_INFINITY]) {
      const { hello, steps, reference } = setup(welcomePartBytes === undefined ? { welcomePartBytes: 1_000_000 } : { welcomePartBytes })
      const bob = hello('bob')
      const frames = bob.take()
      expect(frames.map((m) => m.t)).toEqual(['welcome'])
      const welcome = frames[0] as WelcomeMessage
      expect(welcome.parts).toBeUndefined()
      expect(steps).toEqual([])
      const doc = new Doc('reader')
      doc.loadSnapshot(welcome.snapshot!)
      doc.applyAll(welcome.ops)
      expect(doc.text()).toBe(reference.text())
    }
  })

  it('refuses a part size that no run fits in', () => {
    for (const welcomePartBytes of [0, -5, Number.NaN]) expect(() => new Relay(new MemoryStores(), { welcomePartBytes })).toThrow(RangeError)
  })

  it('sends the parts by itself when nobody hands it a way to wait', async () => {
    const relay = new Relay(new MemoryStores(), { snapshotEvery: 20, welcomePartBytes: 400 })
    const writer = new Conn()
    relay.receive(writer, frame({ t: 'hello', doc: 'notes', agent: 'writer', version: {} }))
    const { ops } = history(3, 260)
    for (let i = 0; i < ops.length; i += 15) relay.receive(writer, frame({ t: 'ops', ops: ops.slice(i, i + 15) }))
    const bob = new Conn()
    relay.receive(bob, frame({ t: 'hello', doc: 'notes', agent: 'bob', version: {} }))
    const parts = (bob.sent[0] as WelcomeMessage).parts!
    expect(parts).toBeGreaterThan(3)
    expect(bob.sent.filter((m) => m.t === 'welcome-part')).toHaveLength(1)
    for (let i = 0; i < parts + 2; i++) await new Promise((resolve) => setImmediate(resolve))
    expect(bob.take().filter((m) => m.t === 'welcome-part')).toHaveLength(parts)
  })
})
