import { Doc } from '@dipper/core'
import { newReplicaId } from '../packages/client/src/config.ts'
import { defaultOrdering } from '../packages/client/src/orderings.ts'
import { SyncClient } from '../packages/client/src/sync.ts'
import { relayPort } from './ports.ts'

/** The relay that the browser tests started. */
export const RELAY_URL = `ws://localhost:${relayPort()}`

export interface Replica {
  readonly doc: Doc
  /** Resolves when the relay has confirmed every op this replica holds. */
  sent(): Promise<void>
  close(): void
}

/**
 * A replica inside the test process: the client's own sync code over the
 * WebSocket of Node, with no page around it. A test reads the whole text of a
 * document from it. A page cannot show that: CodeMirror draws only the lines
 * in view.
 */
export const openReplica = async (docName: string, relayUrl = RELAY_URL): Promise<Replica> => {
  const doc = new Doc(newReplicaId(), { integrate: defaultOrdering.integrate })
  let reached = (): void => {}
  const live = new Promise<void>((resolve) => (reached = resolve))
  const waiting: (() => void)[] = []
  const sync: SyncClient = new SyncClient({
    url: relayUrl,
    docName,
    doc,
    onStatus: (status) => {
      if (status === 'live') reached()
    },
    onPending: (count) => {
      if (count === 0) for (const done of waiting.splice(0)) done()
    },
  })
  sync.start()
  await live
  return {
    doc,
    sent: () => (sync.pending === 0 ? Promise.resolve() : new Promise<void>((resolve) => waiting.push(resolve))),
    close: () => sync.stop(),
  }
}
