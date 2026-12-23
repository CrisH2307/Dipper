import { PROTOCOL_VERSION, decode, encode, mayDelete } from '@dipper/core'
import type { ClientMessage, ServerMessage } from '@dipper/core'
import { platformSocket } from './sync.ts'
import type { SocketFactory, SocketLike } from './sync.ts'

export interface DeleteRequest {
  /** Relay address, for example `ws://localhost:8787`. */
  readonly url: string
  readonly docName: string
  /** The ordering the document uses. The relay refuses a hello under another one. */
  readonly algorithm: string
  /** A fresh replica ID for this one connection. */
  readonly agent: string
  /** The key of the link this document was opened from, when it had one. Only a link of the owner may delete. */
  readonly token?: string
  readonly createSocket?: SocketFactory
  /** How long to wait for the relay before giving up, in milliseconds. Default 8000. */
  readonly timeoutMs?: number
  readonly setTimer?: (fn: () => void, ms: number) => unknown
  readonly clearTimer?: (handle: unknown) => void
}

/**
 * How a delete ended. `unreachable`: the relay never answered, so nothing was
 * deleted that this page knows of. `refused`: the relay answered with
 * something other than a welcome or `gone`.
 */
export type DeleteOutcome = { readonly ok: true } | { readonly ok: false; readonly why: 'unreachable' | 'refused'; readonly detail: string }

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never
type Body = DistributiveOmit<ClientMessage, 'v' | 'algorithm'>

/** Why a delete was not asked for: the welcome named a role that may not delete. The relay's own words for it. */
const NOT_OWNER = 'only a link of the owner may delete the document'

/**
 * Delete a document that is not open in this page, for the start page. One
 * short connection: hello, then `delete` once the relay has let it in, then
 * wait for the error `gone`. The document counts as deleted only when the
 * relay says `gone`. A document that was already deleted answers the hello
 * with `gone`, which is the same good ending.
 *
 * The hello says this page holds nothing, so the relay answers with the
 * document before the delete can be sent. That answer is read and dropped. It
 * is the price of deleting through the same handshake as everything else: the
 * relay then knows one way in, which is where a check of who may delete goes
 * once links are signed.
 */
export const deleteOnRelay = (request: DeleteRequest): Promise<DeleteOutcome> =>
  new Promise((resolve) => {
    const setTimer = request.setTimer ?? setTimeout
    const clearTimer = request.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))
    let socket: SocketLike | null = null
    let done = false
    const finish = (outcome: DeleteOutcome): void => {
      if (done) return
      done = true
      clearTimer(timer)
      socket?.close()
      resolve(outcome)
    }
    const send = (body: Body): void => socket?.send(encode({ v: PROTOCOL_VERSION, algorithm: request.algorithm, ...body } as ClientMessage))
    const timer = setTimer(() => finish({ ok: false, why: 'unreachable', detail: 'the relay did not answer in time' }), request.timeoutMs ?? 8000)

    socket = (request.createSocket ?? platformSocket)(request.url, {
      open: () => {
        if (!done) send({ t: 'hello', doc: request.docName, agent: request.agent, version: {}, ...(request.token === undefined ? {} : { token: request.token }) })
      },
      message: (data) => {
        if (done) return
        let message: ServerMessage
        try {
          message = decode(data) as ServerMessage
        } catch {
          finish({ ok: false, why: 'refused', detail: 'the relay sent an answer this page cannot read' })
          return
        }
        if (message.t === 'welcome') {
          // Asking anyway would get the same words back as an error. Not asking keeps the answer out of the relay's refusals.
          if (mayDelete(message.role)) send({ t: 'delete' })
          else finish({ ok: false, why: 'refused', detail: NOT_OWNER })
        } else if (message.t === 'error') finish(message.code === 'gone' ? { ok: true } : { ok: false, why: 'refused', detail: `${message.code}: ${message.message}` })
        // Anything else is the document going on for the others: ops, carets, a rename. Not this connection's business.
      },
      close: () => finish({ ok: false, why: 'unreachable', detail: 'the connection closed before the relay answered' }),
    })
    // A socket that failed before `createSocket` returned has already finished: close what it handed back.
    if (done) socket.close()
  })

/** What the start page says when a delete did not happen. */
export const deleteFailedText = (outcome: Exclude<DeleteOutcome, { ok: true }>): string =>
  outcome.why === 'unreachable'
    ? `Nothing was deleted: ${outcome.detail}. Is the relay running?`
    : `Nothing was deleted. The relay refused: ${outcome.detail}.`
