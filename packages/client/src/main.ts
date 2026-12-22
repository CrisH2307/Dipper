import { Doc } from '@dipper/core'
import { RELAY_PORT, newReplicaId, readConfig } from './config.ts'
import { Cursors, colorOf, shortName } from './cursors.ts'
import { byId, el, findId } from './dom.ts'
import { createCodeMirrorEditor } from './editor-cm.ts'
import { createTextareaEditor } from './editor-textarea.ts'
import type { Editor } from './editor.ts'
import { DocList } from './doc-list.ts'
import { indexedDbDocList, indexedDbStorage } from './indexeddb-storage.ts'
import { OfflineQueue } from './offline-queue.ts'
import { defaultOrdering, orderings } from './orderings.ts'
import { showStartPage } from './start-page.ts'
import { STATUS_TEXT, pendingText, peopleText, refusalText, restoredText, slowConnectText } from './status.ts'
import { SyncClient } from './sync.ts'
import { TitleBox, tabTitle } from './title.ts'
import { isStartPage } from './config.ts'
import type { SyncStatus } from './sync.ts'

// What Vite tells the page: `DEV` is true under `npm run dev` and false in the product build.
const env = (import.meta as { env?: { readonly DEV?: boolean; readonly VITE_RELAY_PORT?: string } }).env
// `npm run dev` moves the relay to another port when 8787 is taken, and tells the pages which one through Vite.
const devRelayPort = Number(env?.VITE_RELAY_PORT)
const result = readConfig(
  location.search,
  location,
  Number.isInteger(devRelayPort) && devRelayPort > 0 ? devRelayPort : RELAY_PORT,
  // The product runs one ordering. The second one is for study, with `npm run dev`.
  env?.DEV === true ? orderings : [defaultOrdering],
)

// The documents opened on this device, for the start page. Kept in this browser. Without IndexedDB there is no
// list, and everything else works.
let docList: DocList | null = null
try {
  docList = new DocList(indexedDbDocList())
} catch (e) {
  console.warn('Dipper: this browser has no storage for the list of documents', e)
}
const listFailed = (e: unknown): void => console.warn('Dipper: the list of documents was not updated', e)

if (isStartPage(location.search)) {
  // No document named: show the list, start no editor and no connection.
  showStartPage(docList)
} else if (!result.ok) {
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
  // A switch that plays a lost connection, for trying offline edits by hand. The product page has none:
  // there the connection is lost and found for real.
  const offlineButton = findId<HTMLButtonElement>('offline')

  const showNotice = (text: string | null, info = false): void => {
    notice.textContent = text ?? ''
    notice.classList.toggle('info', info)
    notice.hidden = text === null
  }

  // The sync client says "connecting" for as long as it keeps retrying. Say what to check when that drags on.
  let slowTimer: ReturnType<typeof setTimeout> | undefined
  // Set when edits from an earlier visit were found, and shown once the relay is reached.
  let restored: string | null = null
  const showStatus = (status: SyncStatus, detail?: string): void => {
    clearTimeout(slowTimer)
    statusPill.dataset.status = status
    statusPill.textContent = STATUS_TEXT[status]
    if (status === 'refused') {
      showNotice(refusalText(detail))
    } else if (status === 'connecting') {
      // A reason comes with the status only when the relay answered and the client has to wait: show it at once.
      if (detail !== undefined) showNotice(`${detail}.`, true)
      else slowTimer = setTimeout(() => showNotice(slowConnectText(relayUrl), true), 2500)
    } else {
      showNotice(status === 'live' ? restored : null, true)
      if (status === 'live') restored = null
    }
  }

  const showPending = (count: number): void => {
    pendingLabel.textContent = pendingText(count)
  }

  // Edits the relay has not confirmed are kept in the browser, so they outlive a reload or a closed tab. One
  // range of keys per relay, document and ordering rule. Without IndexedDB the page still works, for this load only.
  let queue: OfflineQueue | null = null
  try {
    const storage = indexedDbStorage(`${relayUrl}|${docName}|${ordering.id}`)
    queue = new OfflineQueue(storage, { onError: (e) => console.warn('Dipper: edits are not being saved in this browser', e) })
  } catch (e) {
    console.warn('Dipper: this browser has no storage for offline edits', e)
  }

  // The carets of the other tabs. They are placed again from the document after every change, once per tick.
  const cursors = new Cursors(doc)
  const people = byId('people')
  let editor: Editor | null = null
  let caretsQueued = false
  const showCarets = (): void => {
    if (caretsQueued) return
    caretsQueued = true
    queueMicrotask(() => {
      caretsQueued = false
      editor?.showCarets(cursors.carets())
      const agents = cursors.agents()
      people.replaceChildren(
        peopleText(agents.length),
        ...agents.map((agent) => el('span', { class: 'person', style: `--agent: ${colorOf(agent)}`, title: agent }, shortName(agent))),
      )
    })
  }
  doc.onChange(showCarets)
  setInterval(() => {
    if (cursors.expire()) showCarets()
  }, 5000)

  // The title above the editor. The relay holds it: the field shows what the relay said, and a rename counts
  // once the relay sends it back. Set through `value` and `document.title`, never as HTML.
  const titleField = byId<HTMLInputElement>('title')
  const titleBox = new TitleBox((title) => sync.rename(title))
  const showTitle = (title: string | null): void => {
    const show = titleBox.receive(title, titleField.value, document.activeElement === titleField)
    if (show !== null) titleField.value = show
    document.title = tabTitle(title)
    // Keeps the row of a listed document in step with a rename by anyone.
    docList?.titled(docName, title).catch(listFailed)
  }

  const sync: SyncClient = new SyncClient({
    url: relayUrl,
    docName,
    doc,
    onStatus: (status, detail) => {
      showStatus(status, detail)
      // A rename needs the relay, so the field is open only while live.
      titleField.disabled = status !== 'live'
      // Going live is what puts a document on this device's list, with the address it was opened by.
      if (status === 'live') docList?.opened(docName, location.href, titleBox.title).catch(listFailed)
      // Nothing is heard about the others while the connection is down, so their carets are not shown as if it were.
      if (status !== 'live') {
        cursors.clear()
        showCarets()
      }
    },
    onPending: showPending,
    onAcked: (version) => queue?.acked(version),
    onPresence: (agent, state) => {
      cursors.receive(agent, state)
      showCarets()
    },
    onTitle: showTitle,
  })
  let online = true
  offlineButton?.addEventListener('click', () => {
    online = !online
    sync.setOnline(online)
    offlineButton.setAttribute('aria-pressed', String(!online))
    offlineButton.textContent = online ? 'Go offline' : 'Go online'
  })

  const create = editorKind === 'textarea' ? createTextareaEditor : createCodeMirrorEditor
  const made = create(byId('editor'), doc, { onSelection: (head, anchor) => sync.setPresence(cursors.local(head, anchor)) })
  editor = made
  showCarets()

  titleField.addEventListener('blur', () => {
    titleField.value = titleBox.commit(titleField.value)
  })
  titleField.addEventListener('keydown', (event) => {
    // Enter while an input method is composing picks a candidate. It does not end the title.
    if (event.isComposing) return
    if (event.key === 'Enter') {
      event.preventDefault()
      // Moving to the editor leaves the field, and leaving it sends the rename.
      made.focus()
    } else if (event.key === 'Escape') {
      titleField.value = titleBox.title ?? ''
      made.focus()
    }
  })

  // What follows fills the box of facts and the hints under the editor. They are for the person building
  // Dipper: `npm run dev` shows them, the product page does not hold them, and each is skipped when missing.
  const show = (node: HTMLElement | null, text: string): void => {
    if (node !== null) node.textContent = text
  }
  show(findId('fact-doc'), docName)
  show(findId('fact-ordering'), `${ordering.label} (${ordering.id})`)
  show(findId('fact-replica'), doc.agent)
  show(findId('fact-relay'), relayUrl)
  show(findId('fact-editor'), made.kind === 'textarea' ? 'textarea (fallback)' : 'CodeMirror 6')
  const secondTab = findId<HTMLAnchorElement>('second-tab')
  if (secondTab !== null) secondTab.href = location.href
  const otherLink = findId<HTMLAnchorElement>('other-editor')
  if (otherLink !== null) {
    const other = new URL(location.href)
    other.searchParams.set('editor', made.kind === 'textarea' ? 'codemirror' : 'textarea')
    otherLink.href = other.href
    otherLink.textContent = made.kind === 'textarea' ? 'Switch to the CodeMirror editor.' : 'Switch to the textarea editor.'
  }

  document.title = `Dipper: ${docName}`
  byId('app').hidden = false
  made.focus()
  // Stored edits go into the document before the handshake, so the first hello already counts them.
  const begin = (found: number): void => {
    if (found > 0) restored = restoredText(found)
    // The client reports the count only when it changes, so the first line is written here.
    showPending(sync.pending)
    sync.start()
  }
  if (queue === null) begin(0)
  else void queue.restore(doc).then(begin, () => begin(0))
}
