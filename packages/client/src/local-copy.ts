import { ROLES, nextSeq } from '@dipper/core'
import type { Doc, Role, Snapshot, Version } from '@dipper/core'

/** A save waits until the document has been quiet for this long. */
export const SAVE_IDLE_MS = 2_000
/** And until this long after the save before it. */
export const SAVE_EVERY_MS = 30_000

/** One document as this browser last had it, every op in it confirmed by the relay. */
export interface CopyRow {
  /** The key of the link it was opened with, or null for a link that had none. */
  readonly token: string | null
  readonly title: string | null
  /** What the relay last said that link may do, or null when it named no role. */
  readonly role: Role | null
  /** The version of the snapshot, to compare two copies without reading them. */
  readonly version: Version
  /** The snapshot as JSON: a string is stored several times faster than its thousands of objects. */
  readonly snapshot: string
}

/** Where the copy of one document under one relay and ordering rule is kept. */
export interface CopyStorage {
  /** Whatever is stored, unchecked, or undefined. */
  load(): Promise<unknown>
  /** Store `row`, unless the stored one is ahead of it (`isBehind`). */
  save(row: CopyRow): Promise<void>
  remove(): Promise<void>
}

/**
 * Whether `next` lacks something that `stored` holds, both saved with the same
 * key. Two tabs save to one place. An older copy put over a newer one would
 * leave unsent edits here that build on text the copy no longer has.
 */
export const isBehind = (next: CopyRow, stored: unknown): boolean => {
  const old = stored as Partial<CopyRow> | null | undefined
  if (typeof old !== 'object' || old === null || old.token !== next.token || typeof old.version !== 'object' || old.version === null) return false
  return Object.entries(old.version).some(([agent, seq]) => seq > nextSeq(next.version, agent))
}

/** A copy in memory, for tests. A second page on the same storage stands for the next load. */
export class MemoryCopyStorage implements CopyStorage {
  row: unknown = null
  writes = 0

  load(): Promise<unknown> {
    return Promise.resolve(this.row)
  }

  save(row: CopyRow): Promise<void> {
    if (!isBehind(row, this.row)) this.row = row
    this.writes++
    return Promise.resolve()
  }

  remove(): Promise<void> {
    this.row = null
    return Promise.resolve()
  }
}

/** Longest wait for a moment in which the browser has nothing better to do. */
const IDLE_LIMIT_MS = 1_000

/** Run `fn` in such a moment. Safari and Node have no way to ask for one: `otherwise` decides there. */
const whenIdle = (fn: () => void, otherwise: (fn: () => void) => void): void => {
  // Looked up by hand: this file also runs in tests without the browser's types.
  const ask = (globalThis as { requestIdleCallback?: (fn: () => void, options: { timeout: number }) => unknown }).requestIdleCallback
  if (ask !== undefined) ask(() => fn(), { timeout: IDLE_LIMIT_MS })
  else otherwise(fn)
}

/** What the copy has to know of the page at the moment it saves. */
export interface CopyState {
  /** The relay holds every op in the document. A copy cannot send again what it holds, so nothing else may go into one. */
  readonly safe: boolean
  readonly title: string | null
  readonly role: Role | undefined
}

export interface LocalCopyOptions {
  readonly doc: Doc
  readonly token: string | null
  readonly state: () => CopyState
  readonly onError?: (error: unknown) => void
  readonly now?: () => number
  readonly setTimer?: (fn: () => void, ms: number) => unknown
  readonly clearTimer?: (handle: unknown) => void
}

/**
 * Keeps a copy of the open document in this browser, so that the next load
 * can show it with no relay. The copy is a snapshot, the same thing the relay
 * sends to a page that joins, and like that one it is a cache: it can be
 * thrown away at any time, and a damaged one is. Edits the relay has not
 * confirmed are never in it. They are in the offline queue, which goes on top.
 */
export class LocalCopy {
  private readonly storage: CopyStorage
  private readonly options: LocalCopyOptions
  private readonly now: () => number
  private timer: unknown = null
  private touchedAt = 0
  private savedAt = -Infinity
  /** What was last saved or loaded, to not write the same again. */
  private savedMark = ''
  /** Storage calls run one after another, so a copy that was dropped is not written back by a save before it. */
  private tail: Promise<void> = Promise.resolve()

  constructor(storage: CopyStorage, options: LocalCopyOptions) {
    this.storage = storage
    this.options = options
    this.now = options.now ?? (() => Date.now())
  }

  /**
   * Fill the document, which must be empty, from the copy. Call once, before
   * the offline queue puts its ops in. Returns what else the copy says, or
   * null when there is none for this link. From here on changes are saved.
   */
  async restore(): Promise<{ readonly title: string | null; readonly role: Role | undefined } | null> {
    const { doc, token } = this.options
    let found: { title: string | null; role: Role | undefined } | null = null
    try {
      const stored = await this.storage.load()
      // Another link to the same document may do other things, or nothing any more. Only the relay can say.
      if (stored !== undefined && stored !== null && (stored as Partial<CopyRow>).token === token) {
        try {
          found = this.read(stored as CopyRow)
        } catch (e) {
          this.options.onError?.(e)
          this.forget()
        }
      } else if (typeof stored !== 'object') this.forget()
    } catch (e) {
      this.options.onError?.(e)
    }
    if (found !== null) this.savedMark = this.mark(found.title, found.role)
    doc.onChange(() => this.changed())
    return found
  }

  /** The document, its title or what the relay confirmed is news. Cheap: it runs for every op. */
  changed(): void {
    this.touchedAt = this.now()
    if (this.timer === null) this.wait(SAVE_IDLE_MS)
  }

  /** Save without waiting, when the page may not get another chance: it is hidden, or the connection went. */
  saveNow(): void {
    this.save(true)
  }

  /**
   * On a large document the snapshot and its JSON can together take longer
   * than a frame (docs/BENCHMARKS.md, "The copy in the browser"), so a save that is in no
   * hurry does them in two steps, with room for a key press in between.
   */
  private save(hurry: boolean): void {
    const { doc, state, token } = this.options
    const { safe, title, role } = state()
    if (!safe) return
    const mark = this.mark(title, role)
    if (mark === this.savedMark) return
    this.savedMark = mark
    this.savedAt = this.now()
    const snapshot = doc.snapshot()
    this.run(async () => {
      if (!hurry) await new Promise<void>((resolve) => whenIdle(resolve, (fn) => setTimeout(fn, 0)))
      await this.storage.save({ token, title, role: role ?? null, version: snapshot.version, snapshot: JSON.stringify(snapshot) })
    })
  }

  /** Remove the copy: the document is gone, or its relay will not have this page. A later save makes a new one. */
  forget(): void {
    if (this.timer !== null) (this.options.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>)))(this.timer)
    this.timer = null
    this.savedMark = ''
    this.run(() => this.storage.remove())
  }

  /** Resolves when every storage call asked for so far has finished. */
  settled(): Promise<void> {
    return this.tail
  }

  private read(row: CopyRow): { title: string | null; role: Role | undefined } {
    if (row.title !== null && typeof row.title !== 'string') throw new TypeError('the copy has a bad title')
    if (row.role !== null && !ROLES.includes(row.role)) throw new TypeError('the copy has an unknown role')
    // Checks the whole snapshot, and leaves the document empty if it throws.
    this.options.doc.loadSnapshot(JSON.parse(row.snapshot) as Snapshot)
    return { title: row.title, role: row.role ?? undefined }
  }

  private mark(title: string | null, role: Role | undefined): string {
    return JSON.stringify([title, role, this.options.doc.version()])
  }

  private wait(ms: number): void {
    this.timer = (this.options.setTimer ?? setTimeout)(() => {
      this.timer = null
      const left = Math.max(this.touchedAt + SAVE_IDLE_MS, this.savedAt + SAVE_EVERY_MS) - this.now()
      if (left > 0) this.wait(left)
      else
        whenIdle(
          () => this.save(false),
          (fn) => fn(),
        )
    }, ms)
  }

  private run(call: () => Promise<void>): void {
    this.tail = this.tail.then(call).catch((e: unknown) => this.options.onError?.(e))
  }
}
