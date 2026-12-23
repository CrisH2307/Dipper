import { isValidDocName } from '@dipper/core'
import type { Limits } from './limits.ts'

/**
 * Everything the relay writes a log line for. There is no field for free
 * text: a line holds names of documents, counts and codes, and nothing a
 * person typed. See docs/DESIGN.md, "Logs (B16)".
 */
export type LogEvent =
  | {
      readonly event: 'start'
      readonly host: string
      readonly port: number
      /** Whether this relay also serves the built page. */
      readonly page: boolean
      /** The folder of the documents. */
      readonly data: string
      /** Whether a key is set. The key itself has no place in a line. */
      readonly key: boolean
      /** Whether the relay was told that it is reachable from the internet (`DIPPER_PUBLIC=1`). */
      readonly public: boolean
      readonly origins: readonly string[]
      readonly limits: Limits
    }
  | { readonly event: 'stop' }
  /** A client opened a document. `room`: how many connections the document has now. */
  | { readonly event: 'join'; readonly doc: string; readonly room: number; readonly role: string | null }
  /** A client left a document. `room`: how many connections are left. */
  | { readonly event: 'leave'; readonly doc: string; readonly room: number }
  /** A document was deleted. `room`: how many connections that closed. */
  | { readonly event: 'delete'; readonly doc: string; readonly room: number }
  /**
   * Someone was turned away: before a socket existed (`connect`, with how many sockets the relay holds), or for a
   * message it sent (`message`, with the error code the client was told).
   */
  | { readonly event: 'refused'; readonly step: 'connect' | 'message'; readonly code: string; readonly doc: string | null; readonly sockets?: number }
  /** Something broke on the relay's side. Of `error` only its kind and its system code reach the line. */
  | { readonly event: 'failure'; readonly what: 'store' | 'snapshot' | 'cut' | 'server'; readonly doc: string | null; readonly error: unknown }

export type Log = (event: LogEvent) => void

/** A code as the protocol and this file write them: a short word of letters, digits and hyphens. */
const WORD = /^[A-Za-z0-9-]{1,40}$/
/** A code as the system writes them: `ENOSPC`, `EACCES`, `ERR_SOCKET_CLOSED`. */
const SYSTEM_CODE = /^[A-Z][A-Z0-9_]{1,39}$/
/** The name of an error class: `Error`, `RangeError`. */
const CLASS_NAME = /^[A-Za-z]{1,40}$/

// The types above already keep text out. These three check again as the line is written, so that a caller who
// passes the wrong value by mistake still cannot put text in a line.
const docOf = (doc: string | null): string | null => (isValidDocName(doc) ? doc : null)
const wordOf = (word: string): string => (WORD.test(word) ? word : 'other')
const countOf = (count: number): number => (Number.isInteger(count) && count >= 0 ? count : -1)

const codeOf = (error: unknown): string | null => {
  const code = error instanceof Error ? (error as { code?: unknown }).code : undefined
  return typeof code === 'string' && SYSTEM_CODE.test(code) ? code : null
}

/**
 * What a line says about an error: the name of its class, and the code of
 * the system when it or its cause has one. Never the message. A message
 * about a file that cannot be read may quote the file, and the file holds
 * what people typed.
 */
export const failureOf = (error: unknown): { error: string; code: string | null } => {
  if (!(error instanceof Error)) return { error: 'unknown', code: null }
  return { error: CLASS_NAME.test(error.name) ? error.name : 'Error', code: codeOf(error) ?? codeOf(error.cause) }
}

/** The line for `event` at `time` (milliseconds since 1970): one JSON object, the time and the event first. */
export const lineFor = (time: number, event: LogEvent): string => {
  const head = { time: new Date(time).toISOString(), event: event.event }
  switch (event.event) {
    case 'start':
      return JSON.stringify({ ...head, host: event.host, port: event.port, page: event.page, data: event.data, key: event.key, public: event.public, origins: event.origins, limits: event.limits })
    case 'stop':
      return JSON.stringify(head)
    case 'join':
      return JSON.stringify({ ...head, doc: docOf(event.doc), room: countOf(event.room), role: event.role === null ? null : wordOf(event.role) })
    case 'leave':
    case 'delete':
      return JSON.stringify({ ...head, doc: docOf(event.doc), room: countOf(event.room) })
    case 'refused':
      return JSON.stringify({ ...head, step: event.step, code: wordOf(event.code), doc: docOf(event.doc), ...(event.sockets === undefined ? {} : { sockets: countOf(event.sockets) }) })
    case 'failure':
      return JSON.stringify({ ...head, what: event.what, doc: docOf(event.doc), ...failureOf(event.error) })
  }
}

/**
 * A log that hands each line to `write`. A log that cannot be written must
 * not stop the relay, so a failing `write` is swallowed: there is nowhere
 * left to report it.
 */
export const logTo =
  (write: (line: string) => void, now: () => number): Log =>
  (event) => {
    try {
      write(lineFor(now(), event))
    } catch {
      // See above.
    }
  }
