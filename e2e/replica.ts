import { Doc } from '@dipper/core'
import { RELAY_PORT, newReplicaId } from '../packages/client/src/config.ts'
import { defaultOrdering } from '../packages/client/src/orderings.ts'
import { SyncClient } from '../packages/client/src/sync.ts'

/** Where `npm run dev` puts the relay. */
export const RELAY_URL = `ws://localhost:${RELAY_PORT}`

export interface Replica {
  readonly doc: Doc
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
  const sync = new SyncClient({
    url: relayUrl,
    docName,
    doc,
    onStatus: (status) => {
      if (status === 'live') reached()
    },
  })
  sync.start()
  await live
  return { doc, close: () => sync.stop() }
}
