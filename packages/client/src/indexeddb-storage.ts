import type { Op } from '@dipper/core'
import { isDocRow } from './doc-list.ts'
import type { DocListStorage, DocRow } from './doc-list.ts'
import { isBehind } from './local-copy.ts'
import type { CopyRow, CopyStorage } from './local-copy.ts'
import type { QueueStorage } from './offline-queue.ts'

const DB_NAME = 'dipper-offline'
/** 2 since the list of documents, 3 since the copies of documents: one more object store each time. */
const DB_VERSION = 3
const STORE = 'ops'
const DOCS = 'docs'
const COPIES = 'copies'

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
 * Open the one database of this site, shared by the offline queue, the list
 * of documents and the copies of them. Each caller keeps its own connection.
 *
 * A database made by an older page has only the stores of its time, so each
 * store is made if it is missing. A connection closes itself when a newer page
 * wants to upgrade, so an old tab never blocks a new one for longer than this.
 * A tab from before this rule has no such handler: while it stays open, a new
 * page gets "blocked", works without storage for that load, and a reload after
 * the old tab is closed puts it right.
 */
const openDatabase = (factory: IDBFactory): Promise<IDBDatabase> =>
  new Promise<IDBDatabase>((resolve, reject) => {
    const req = factory.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: ['scope', 'agent', 'seq'] })
      if (!db.objectStoreNames.contains(DOCS)) db.createObjectStore(DOCS, { keyPath: 'id' })
      if (!db.objectStoreNames.contains(COPIES)) db.createObjectStore(COPIES, { keyPath: ['doc', 'scope'] })
    }
    req.onsuccess = () => {
      const db = req.result
      db.onversionchange = () => db.close()
      resolve(db)
    }
    req.onerror = () => reject(req.error ?? new Error('IndexedDB could not be opened'))
    req.onblocked = () => reject(new Error('IndexedDB is blocked by another tab'))
  })

/**
 * The list of documents in the browser's IndexedDB: one record per document
 * ID. A record that is not a row, left by some other version of the page, is
 * skipped and not shown. A document that leaves the list takes its copy with
 * it, so its text does not stay on a device that no longer shows it.
 */
export const indexedDbDocList = (factory: IDBFactory = indexedDB): DocListStorage => {
  let opening: Promise<IDBDatabase> | null = null
  const open = (): Promise<IDBDatabase> => (opening ??= openDatabase(factory))
  return {
    all: async () => {
      const db = await open()
      const records = await request<unknown[]>(db.transaction(DOCS, 'readonly').objectStore(DOCS).getAll())
      return records.filter(isDocRow)
    },
    put: async (row: DocRow) => {
      const tx = (await open()).transaction(DOCS, 'readwrite')
      tx.objectStore(DOCS).put({ id: row.id, title: row.title, lastOpened: row.lastOpened, link: row.link })
      await done(tx)
    },
    remove: async (id: string) => {
      const tx = (await open()).transaction([DOCS, COPIES], 'readwrite')
      tx.objectStore(DOCS).delete(id)
      // Every copy of the document, whatever relay and ordering it is for.
      tx.objectStore(COPIES).delete(IDBKeyRange.bound([id], [id, []]))
      await done(tx)
    },
  }
}

/**
 * Storage in the browser's IndexedDB. Records are keyed by scope, agent and
 * seq, so every document and ordering rule on this origin has its own range
 * of keys in one object store. `scope` must be the same on every load of the
 * same document: the page builds it from the relay address, the document name
 * and the ordering rule.
 */
export const indexedDbStorage = (scope: string, factory: IDBFactory = indexedDB): QueueStorage => {
  let opening: Promise<IDBDatabase> | null = null
  const open = (): Promise<IDBDatabase> => (opening ??= openDatabase(factory))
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

/** The copy of the document `doc` in the browser's IndexedDB. `scope` is the one the offline queue has (`indexedDbStorage`). */
export const indexedDbCopy = (doc: string, scope: string, factory: IDBFactory = indexedDB): CopyStorage => {
  let opening: Promise<IDBDatabase> | null = null
  const open = (): Promise<IDBDatabase> => (opening ??= openDatabase(factory))
  return {
    load: async () => request<unknown>((await open()).transaction(COPIES, 'readonly').objectStore(COPIES).get([doc, scope])),
    save: async (row: CopyRow) => {
      const tx = (await open()).transaction(COPIES, 'readwrite')
      const store = tx.objectStore(COPIES)
      // Looked at and written in one transaction, so two tabs cannot both find the older one.
      const stored = store.get([doc, scope])
      stored.onsuccess = () => {
        if (!isBehind(row, stored.result)) store.put({ doc, scope, ...row })
      }
      await done(tx)
    },
    remove: async () => {
      const tx = (await open()).transaction(COPIES, 'readwrite')
      tx.objectStore(COPIES).delete([doc, scope])
      await done(tx)
    },
  }
}
