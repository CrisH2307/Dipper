import { isValidDocName } from '@dipper/core'

/**
 * One document this device has opened. The list of these is the start page.
 * It lives in the browser and nowhere else: the relay cannot say which
 * documents exist, because a link is the only proof of access
 * (docs/SYSTEM-DESIGN.md, 6.11).
 */
export interface DocRow {
  readonly id: string
  /** As the relay last said it, or null for a document nobody named. */
  readonly title: string | null
  /** When the document last went live here, in milliseconds since 1970. */
  readonly lastOpened: number
  /** The address it was opened with, so whatever that address carried still opens it. */
  readonly link: string
}

/** Where the rows are kept. One row per document ID. */
export interface DocListStorage {
  all(): Promise<DocRow[]>
  put(row: DocRow): Promise<void>
  remove(id: string): Promise<void>
}

/** Rows in memory, for tests and for a browser without IndexedDB. */
export class MemoryDocListStorage implements DocListStorage {
  private readonly rows = new Map<string, DocRow>()

  all(): Promise<DocRow[]> {
    return Promise.resolve([...this.rows.values()])
  }

  put(row: DocRow): Promise<void> {
    this.rows.set(row.id, { ...row })
    return Promise.resolve()
  }

  remove(id: string): Promise<void> {
    this.rows.delete(id)
    return Promise.resolve()
  }
}

/**
 * The documents opened on this device. Every change waits for the one before
 * it, so an open followed at once by a rename ends with the new title
 * whatever the storage does in between.
 */
export class DocList {
  private readonly storage: DocListStorage
  private readonly now: () => number
  private last: Promise<void> = Promise.resolve()

  constructor(storage: DocListStorage, now: () => number = () => Date.now()) {
    this.storage = storage
    this.now = now
  }

  /** The document went live here: write its row, or move it to the top. */
  opened(id: string, link: string, title: string | null): Promise<void> {
    return this.next(() => this.storage.put({ id, title, lastOpened: this.now(), link }))
  }

  /** The relay said the title is now this. Changes the row of a listed document, and makes none. */
  titled(id: string, title: string | null): Promise<void> {
    return this.next(async () => {
      const row = (await this.storage.all()).find((r) => r.id === id)
      if (row !== undefined && row.title !== title) await this.storage.put({ ...row, title })
    })
  }

  /** Take a document off the list, with the address kept for it. The document itself is not touched. */
  remove(id: string): Promise<void> {
    return this.next(() => this.storage.remove(id))
  }

  /** Newest first. Two rows opened in the same millisecond are ordered by ID, so the order never flips. */
  async rows(): Promise<DocRow[]> {
    await this.last
    const rows = await this.storage.all()
    return rows.sort((a, b) => b.lastOpened - a.lastOpened || (a.id < b.id ? -1 : 1))
  }

  private next(step: () => Promise<void>): Promise<void> {
    const run = this.last.then(step)
    // A failed write must not stop the ones after it.
    this.last = run.catch(() => {})
    return run
  }
}

const ID_LETTERS = 'abcdefghijklmnopqrstuvwxyz234567'
const ID_LENGTH = 16

/**
 * A new document ID: 16 characters from `a` to `z` and `2` to `7`, which is 80
 * random bits. Made in the page and not in the core, which stays free of
 * randomness. 32 letters divide 256 evenly, so every letter is equally likely.
 */
export const newDocId = (fill: (bytes: Uint8Array) => unknown = (bytes) => crypto.getRandomValues(bytes)): string => {
  const bytes = new Uint8Array(ID_LENGTH)
  fill(bytes)
  let id = ''
  for (const byte of bytes) id += ID_LETTERS[byte % ID_LETTERS.length]
  return id
}

/**
 * The address a row opens. The stored one when it is an address of this site
 * that names this document, so anything it carried is kept. Otherwise a plain
 * one built from the ID: a row is data from storage, and the list must not
 * turn it into a link to somewhere else.
 */
export const rowAddress = (row: DocRow, page: string): string => {
  const plain = new URL(page)
  plain.search = `?doc=${encodeURIComponent(row.id)}`
  plain.hash = ''
  try {
    const stored = new URL(row.link)
    if (stored.origin === plain.origin && stored.pathname === plain.pathname && stored.searchParams.get('doc') === row.id) return stored.href
  } catch {
    // Not an address: use the plain one.
  }
  return plain.href
}

/** Whether a stored value is a row this page can show. Storage is shared by every version of the page. */
export const isDocRow = (v: unknown): v is DocRow => {
  if (typeof v !== 'object' || v === null) return false
  const r = v as Record<string, unknown>
  return isValidDocName(r.id) && (r.title === null || typeof r.title === 'string') && typeof r.lastOpened === 'number' && typeof r.link === 'string'
}
