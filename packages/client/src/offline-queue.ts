import { assertOpShape, idKey, nextSeq } from '@dipper/core'
import type { Doc, Id, Op, Version } from '@dipper/core'

/**
 * Where queued ops are kept between page loads. One storage holds the ops of
 * one document under one ordering rule. Putting an op twice keeps one copy.
 */
export interface QueueStorage {
  /** Every stored op, in any order. */
  load(): Promise<Op[]>
  put(ops: readonly Op[]): Promise<void>
  remove(ids: readonly Id[]): Promise<void>
}

/** Storage in memory, for tests. A second queue on the same storage stands for the next page load. */
export class MemoryQueueStorage implements QueueStorage {
  private readonly ops = new Map<string, string>()

  get size(): number {
    return this.ops.size
  }

  load(): Promise<Op[]> {
    return Promise.resolve(Array.from(this.ops.values(), (json) => JSON.parse(json) as Op))
  }

  put(ops: readonly Op[]): Promise<void> {
    for (const op of ops) this.ops.set(idKey(op.id), JSON.stringify(op))
    return Promise.resolve()
  }

  remove(ids: readonly Id[]): Promise<void> {
    for (const id of ids) this.ops.delete(idKey(id))
    return Promise.resolve()
  }
}

const DB_NAME = 'dipper-offline'
const STORE = 'ops'

const request = <T>(req: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'))
  })

const done = (tx: IDBTransaction): Promise<void> =>
  new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'))
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'))
  })

/**
 * Storage in the browser's IndexedDB. Records are keyed by scope, agent and
 * seq, so every document and ordering rule on this origin has its own range
 * of keys in one object store. `scope` must be the same on every load of the
 * same document: the page builds it from the relay address, the document name
 * and the ordering rule.
 */
export const indexedDbStorage = (scope: string, factory: IDBFactory = indexedDB): QueueStorage => {
  let opening: Promise<IDBDatabase> | null = null
  const open = (): Promise<IDBDatabase> => {
    opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const req = factory.open(DB_NAME, 1)
      req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: ['scope', 'agent', 'seq'] })
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error ?? new Error('IndexedDB could not be opened'))
      req.onblocked = () => reject(new Error('IndexedDB is blocked by another tab'))
    })
    return opening
  }
  // In key order an array sorts after every string, so this range is every [scope, agent, seq].
  const all = (): IDBKeyRange => IDBKeyRange.bound([scope], [scope, []])
  return {
    load: async () => {
      const db = await open()
      const records = await request<{ op: Op }[]>(db.transaction(STORE, 'readonly').objectStore(STORE).getAll(all()))
      return records.map((record) => record.op)
    },
    put: async (ops) => {
      const tx = (await open()).transaction(STORE, 'readwrite')
      for (const op of ops) tx.objectStore(STORE).put({ scope, agent: op.id.agent, seq: op.id.seq, op })
      await done(tx)
    },
    remove: async (ids) => {
      const tx = (await open()).transaction(STORE, 'readwrite')
      for (const id of ids) tx.objectStore(STORE).delete([scope, id.agent, id.seq])
      await done(tx)
    },
  }
}

export interface OfflineQueueOptions {
  /** Told when storage fails. The queue carries on in memory, so this page still syncs. */
  readonly onError?: (error: unknown) => void
}

/**
 * Keeps the ops the relay has not confirmed in storage that outlives the page.
 *
 * Every page load edits under a new replica ID, so a queued op is never made
 * again: it is stored as it was, under the ID of the page that made it. The
 * next load puts the stored ops into its document as if they came from
 * another replica, and the usual handshake then sends the relay whatever it
 * lacks. Nothing here decides what to resend. An op is removed only when the
 * relay says it holds it, and an op that reaches the relay twice is ignored
 * there, so a page that dies between sending and the ack loses nothing and
 * repeats nothing.
 */
export class OfflineQueue {
  private readonly storage: QueueStorage
  private readonly onError: (error: unknown) => void
  /** Ops that storage should hold: stored or about to be, and not yet confirmed. */
  private readonly held = new Map<string, Id>()
  private adding: Op[] = []
  /** Storage calls run one after another, in the order they were asked for. */
  private tail: Promise<void> = Promise.resolve()
  private stopWatching: (() => void) | null = null

  constructor(storage: QueueStorage, options: OfflineQueueOptions = {}) {
    this.storage = storage
    this.onError = options.onError ?? (() => {})
  }

  /** Ops stored or about to be, and not yet confirmed by the relay. */
  get size(): number {
    return this.held.size
  }

  /**
   * Put what an earlier page load left behind into `doc`, then store every
   * edit made in `doc` from now on. Call once, before syncing starts. Returns
   * the number of ops found. An op that depends on text this page does not
   * have yet waits inside `doc` until the handshake brings that text.
   */
  async restore(doc: Doc): Promise<number> {
    if (this.stopWatching !== null) throw new Error('the queue is already attached to a document')
    this.stopWatching = doc.onChange((change) => {
      if (change.local) this.add(change.op)
    })
    let stored: Op[] = []
    try {
      stored = (await this.storage.load()).filter(isOp)
    } catch (e) {
      this.onError(e)
    }
    stored.sort((a, b) => (a.id.agent === b.id.agent ? a.id.seq - b.id.seq : a.id.agent < b.id.agent ? -1 : 1))
    for (const op of stored) this.held.set(idKey(op.id), op.id)
    doc.applyAll(stored)
    return stored.length
  }

  /** The relay holds every op below `version`: stop keeping those. */
  acked(version: Version): void {
    const covered = (id: Id): boolean => id.seq < nextSeq(version, id.agent)
    // An op confirmed before it was handed to storage is never stored at all.
    const unstored = new Set(this.adding.filter((op) => covered(op.id)).map((op) => idKey(op.id)))
    if (unstored.size > 0) this.adding = this.adding.filter((op) => !covered(op.id))
    const ids: Id[] = []
    for (const [key, id] of this.held) {
      if (!covered(id)) continue
      this.held.delete(key)
      if (!unstored.has(key)) ids.push(id)
    }
    if (ids.length > 0) this.run(() => this.storage.remove(ids))
  }

  /** Resolves when every storage call asked for so far has finished. */
  async flushed(): Promise<void> {
    // Local edits are handed to storage in a microtask. Wait for that first.
    await Promise.resolve()
    await this.tail
  }

  /** Stop storing new edits. What is stored stays for the next load. */
  detach(): void {
    this.stopWatching?.()
    this.stopWatching = null
  }

  private add(op: Op): void {
    this.held.set(idKey(op.id), op.id)
    this.adding.push(op)
    if (this.adding.length > 1) return
    // One storage call for the edits of one tick: a paste is hundreds of ops.
    queueMicrotask(() => {
      const ops = this.adding
      this.adding = []
      if (ops.length > 0) this.run(() => this.storage.put(ops))
    })
  }

  private run(call: () => Promise<void>): void {
    this.tail = this.tail.then(call).catch((e: unknown) => this.onError(e))
  }
}

const isOp = (value: unknown): value is Op => {
  try {
    assertOpShape(value)
    return true
  } catch {
    return false
  }
}
