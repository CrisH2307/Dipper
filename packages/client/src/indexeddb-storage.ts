import type { Op } from '@dipper/core'
import type { QueueStorage } from './offline-queue.ts'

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
