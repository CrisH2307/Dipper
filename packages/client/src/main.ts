import { Doc } from '@dipper/core'
import { newReplicaId, readConfig } from './config.ts'
import { byId, el } from './dom.ts'
import { createCodeMirrorEditor } from './editor-cm.ts'
import { createTextareaEditor } from './editor-textarea.ts'
import { watchPending } from './pending.ts'
import { STATUS_TEXT, pendingText, refusalText, slowConnectText } from './status.ts'
import { SyncClient } from './sync.ts'
import type { SyncStatus } from './sync.ts'

const result = readConfig(location.search, location)

if (!result.ok) {
  const box = byId('problems')
  box.append('This page cannot start:', el('ul', {}, ...result.problems.map((p) => el('li', {}, p))))
  box.hidden = false
} else {
  const { docName, ordering, relayUrl, editor: editorKind } = result.config
  // A new ID on every load: see `newReplicaId`.
  const doc = new Doc(newReplicaId(), { integrate: ordering.integrate })

  const statusPill = byId('status')
  const pendingLabel = byId('pending')
  const notice = byId('notice')
  const offlineButton = byId<HTMLButtonElement>('offline')

  const showNotice = (text: string | null, info = false): void => {
    notice.textContent = text ?? ''
    notice.classList.toggle('info', info)
    notice.hidden = text === null
  }

  // The sync client says "connecting" for as long as it keeps retrying. Say what to check when that drags on.
  let slowTimer: ReturnType<typeof setTimeout> | undefined
  const showStatus = (status: SyncStatus, detail?: string): void => {
    clearTimeout(slowTimer)
    statusPill.dataset.status = status
    statusPill.textContent = STATUS_TEXT[status]
    if (status === 'refused') {
      showNotice(refusalText(detail))
    } else if (status === 'connecting') {
      slowTimer = setTimeout(() => showNotice(slowConnectText(relayUrl), true), 2500)
    } else {
      showNotice(null)
    }
  }

  const showPending = (count: number): void => {
    pendingLabel.textContent = pendingText(count)
  }

  const sync = new SyncClient({ url: relayUrl, docName, doc, onStatus: showStatus, onPending: () => pending.refresh() })
  // The count is read from the client, not taken from its callback: see `watchPending`.
  const pending = watchPending(doc, () => sync.pending, showPending)

  let online = true
  offlineButton.addEventListener('click', () => {
    online = !online
    sync.setOnline(online)
    offlineButton.setAttribute('aria-pressed', String(!online))
    offlineButton.textContent = online ? 'Go offline' : 'Go online'
  })

  const create = editorKind === 'textarea' ? createTextareaEditor : createCodeMirrorEditor
  const editor = create(byId('editor'), doc)

  byId('fact-doc').textContent = docName
  byId('fact-ordering').textContent = `${ordering.label} (${ordering.id})`
  byId('fact-replica').textContent = doc.agent
  byId('fact-relay').textContent = relayUrl
  byId('fact-editor').textContent = editor.kind === 'textarea' ? 'textarea (fallback)' : 'CodeMirror 6'
  byId<HTMLAnchorElement>('second-tab').href = location.href

  const other = new URL(location.href)
  other.searchParams.set('editor', editor.kind === 'textarea' ? 'codemirror' : 'textarea')
  const otherLink = byId<HTMLAnchorElement>('other-editor')
  otherLink.href = other.href
  otherLink.textContent = editor.kind === 'textarea' ? 'Switch to the CodeMirror editor.' : 'Switch to the textarea editor.'

  document.title = `Dipper: ${docName}`
  byId('app').hidden = false
  pending.refresh()
  sync.start()
  editor.focus()
}
