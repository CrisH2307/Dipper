import { Doc, mayEdit } from '@dipper/core'
import type { PresenceState, Role } from '@dipper/core'
import { OWN_ORIGIN, RELAY_PORT, isStartPage, newReplicaId, readConfig, startAddress, tokenOf } from './config.ts'
import { Cursors, colorOf, shortName } from './cursors.ts'
import { byId, el, findId } from './dom.ts'
import { createCodeMirrorEditor } from './editor-cm.ts'
import { createTextareaEditor } from './editor-textarea.ts'
import type { Editor } from './editor.ts'
import { deleteOnRelay } from './delete-doc.ts'
import { DocList, rowAddress } from './doc-list.ts'
import { indexedDbCopy, indexedDbDocList, indexedDbStorage } from './indexeddb-storage.ts'
import { keepStorage, linkManifest, showInstallHint } from './install.ts'
import { LocalCopy } from './local-copy.ts'
import { OfflineQueue } from './offline-queue.ts'
import { defaultOrdering, orderings } from './orderings.ts'
import { pageRights } from './rights.ts'
import { registerShell } from './shell.ts'
import { showStartPage } from './start-page.ts'
import { STATUS_TEXT, copyText, deleteConfirmText, deleteNotSentText, goneText, loadingText, lostText, pendingText, peopleText, refusalText, restoredText, roleText, slowConnectText, storageText } from './status.ts'
import { LOST_LOG, SyncClient } from './sync.ts'
import { TitleBox, tabTitle } from './title.ts'
import type { SyncStatus } from './sync.ts'
import { followVisibleArea } from './visible-area.ts'

// What Vite tells the page: `DEV` is true under `npm run dev` and false in the product build.
const env = (import.meta as { env?: { readonly DEV?: boolean; readonly VITE_RELAY_PORT?: string } }).env
// `npm run dev` moves the relay to another port when 8787 is taken, and tells the pages which one through Vite.
const devRelayPort = Number(env?.VITE_RELAY_PORT)
const devRelay = Number.isInteger(devRelayPort) && devRelayPort > 0 ? devRelayPort : RELAY_PORT
// The built page comes from the relay itself (`STATIC_DIR`), so its relay is its own address. The dev pages come
// from Vite, with the relay on a port next to them.
const defaultRelay = env?.DEV === true ? devRelay : OWN_ORIGIN
// The product runs one ordering. The second one is for study, with `npm run dev`.
const allowed = env?.DEV === true ? orderings : [defaultOrdering]
// The product build only: `npm run dev` has no worker, so nothing is cached under the pages being developed.
if (env?.DEV !== true) {
  registerShell()
  linkManifest(!isStartPage(location.search))
}
const result = readConfig(location.search, location, defaultRelay, allowed)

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
  // No document named: show the list, start no editor and no connection. A delete from a row opens one short
  // connection of its own, to the relay and under the ordering that the row's address names, and with the key
  // of the link the row was opened by. The start page's own address has no key.
  showStartPage(docList, location, (row) => {
    const address = new URL(rowAddress(row, location.href))
    const found = readConfig(address.search, { protocol: location.protocol, hostname: location.hostname, host: location.host, hash: address.hash }, defaultRelay, allowed)
    if (!found.ok) return Promise.resolve({ ok: false, why: 'refused', detail: found.problems.join(' ') })
    const { relayUrl, ordering, token } = found.config
    return deleteOnRelay({ url: relayUrl, docName: row.id, algorithm: ordering.id, agent: newReplicaId(), ...(token === null ? {} : { token }) })
  })
} else if (!result.ok) {
  const box = byId('problems')
  box.append('This page cannot start:', el('ul', {}, ...result.problems.map((p) => el('li', {}, p))))
  box.hidden = false
} else {
  const { docName, ordering, relayUrl, editor: editorKind, token } = result.config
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
  // The relay said the document was deleted. The notice then follows the count of edits that never got there.
  let gone = false
  let unsent = 0
  // What the relay's last welcome said this page's link may do, and whether there was a welcome yet. A copy from
  // an earlier visit brings both along, and `fromCopy` says that this visit has had no welcome of its own.
  let role: Role | undefined
  let welcomed = false
  let fromCopy = false
  // The stored text goes in first. Until it is there nobody types: an edit made before it would be in its way.
  let ready = false
  let live = false
  let wasLive = false
  const showStatus = (status: SyncStatus, detail?: string): void => {
    clearTimeout(slowTimer)
    statusPill.dataset.status = status
    statusPill.textContent = STATUS_TEXT[status]
    gone = status === 'gone'
    live = status === 'live'
    if (status === 'refused') {
      showNotice(refusalText(detail))
    } else if (status === 'gone') {
      showNotice(goneText(unsent))
    } else if (status === 'connecting') {
      // A reason comes with the status only when the relay answered and the client has to wait: show it at once.
      if (detail !== undefined) showNotice(detail === LOST_LOG ? lostText : `${detail}.`, true)
      else slowTimer = setTimeout(() => showNotice(fromCopy ? copyText(mayEdit(role)) : slowConnectText(relayUrl), true), 2500)
    } else {
      // A reader is told so for as long as the page is live. What an earlier visit left here is not sent for a
      // reader, so the line about sending it is not shown.
      showNotice(live ? (roleText(role, unsent) ?? restored) : null, true)
      if (live) restored = null
    }
  }

  const showPending = (count: number): void => {
    unsent = count
    pendingLabel.textContent = pendingText(count)
    pendingLabel.dataset.count = String(count)
    if (gone) showNotice(goneText(count))
    else if (live && role === 'read') showNotice(roleText(role, count), true)
  }

  // Edits the relay has not confirmed are kept in the browser, so they outlive a reload or a closed tab. One
  // range of keys per relay, document and ordering rule. Without IndexedDB the page still works, for this load only.
  // The text the relay did confirm is kept next to them as a copy, for a load with no connection.
  let queue: OfflineQueue | null = null
  let copy: LocalCopy | null = null
  // Nothing is saved before the relay has sent what it has, or after it refused, lost or deleted the document.
  let mayCopy = false
  try {
    const scope = `${relayUrl}|${docName}|${ordering.id}`
    copy = new LocalCopy(indexedDbCopy(docName, scope), {
      doc,
      token,
      state: () => ({ safe: mayCopy && sync.pending === 0, title: titleBox.title, role }),
      onError: (e) => console.warn('Dipper: the copy of this document in this browser was not used or not saved', e),
    })
    queue = new OfflineQueue(indexedDbStorage(scope), { onError: (e) => console.warn('Dipper: edits are not being saved in this browser', e) })
  } catch (e) {
    console.warn('Dipper: this browser has no storage for offline edits', e)
  }

  // The carets of the other tabs. They are placed again from the document after every change, once per tick.
  const cursors = new Cursors(doc)
  const people = byId('people')
  let editor: Editor | null = null
  // This page's own selection as the editor last reported it, by the IDs of the characters it sits after.
  let selection: PresenceState | null = null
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
    copy?.changed()
  }

  // Delete is for everyone and for good, as far as this page can do. The relay does it, so the button works only
  // while live, and it asks first, naming the title and the ID.
  const deleteButton = byId<HTMLButtonElement>('delete-doc')
  // True from this tab's own delete until the relay's answer. The tab that deleted goes back to the start page.
  let deleting = false

  // The page offers only what its link may do: see `pageRights`. The relay is what enforces it.
  const applyRights = (): void => {
    const rights = pageRights({ hasToken: token !== null, welcomed, role })
    editor?.setReadOnly(!ready || !rights.edit)
    // A rename needs the relay, so the field is open only while live. So does a delete.
    titleField.disabled = !live || !rights.edit
    deleteButton.hidden = !rights.showDelete
    deleteButton.disabled = !live
  }

  const sync: SyncClient = new SyncClient({
    url: relayUrl,
    docName,
    doc,
    ...(token === null ? {} : { token }),
    onRole: (granted) => {
      role = granted
      welcomed = true
      fromCopy = false
    },
    onStatus: (status, detail) => {
      if (status === 'live') {
        mayCopy = true
        copy?.changed()
      } else if (status === 'gone' || detail === LOST_LOG || detail?.startsWith('forbidden: ') === true) {
        // The copy would open again what the relay no longer has or no longer gives to this link, and after a loss
        // it would keep this page from ever opening what the relay does have.
        mayCopy = false
        copy?.forget()
        if (status === 'refused') welcomed = false
      } else if (status === 'connecting') {
        copy?.saveNow()
      }
      showStatus(status, detail)
      applyRights()
      if (status === 'gone') {
        // A deleted document is a dead link: off this device's list, whoever deleted it.
        const forgotten = docList === null ? Promise.resolve() : docList.remove(docName).catch(listFailed)
        if (deleting) void forgotten.then(() => location.assign(startAddress(location.href)))
      } else {
        // Any other news after a delete was sent means the relay did not do it.
        deleting = false
      }
      // Going live is what puts a document on this device's list, with the address it was opened by.
      if (status === 'live') {
        // The first time only: from here on there is something worth keeping, and worth a place on the home screen.
        if (!wasLive && env?.DEV !== true) {
          showInstallHint(byId('install-hint'))
          void keepStorage(navigator.storage).then((kept) => {
            const line = byId('storage')
            line.textContent = storageText
            line.hidden = kept
          })
        }
        wasLive = true
        docList?.opened(docName, location.href, titleBox.title).catch(listFailed)
      }
      // Nothing is heard about the others while the connection is down, so their carets are not shown as if it were.
      if (status !== 'live') {
        cursors.clear()
        showCarets()
      }
    },
    onPending: (count) => {
      showPending(count)
      if (count === 0) copy?.changed()
    },
    onAcked: (version) => queue?.acked(version),
    onPresence: (agent, state) => {
      cursors.receive(agent, state)
      showCarets()
    },
    onTitle: showTitle,
    // A large document comes in parts. The pill says how far it is, until the status changes to live.
    onLoading: (done, of) => {
      statusPill.textContent = loadingText(done, of)
    },
    onStartOver: () => {
      // The editor was handed the whole text anew, which leaves a caret at an edge. Every character is still in
      // the document under its ID, so the selection goes back to the characters it sat after.
      if (selection !== null) editor?.select(doc.posOfAnchor(selection.head) ?? 0, doc.posOfAnchor(selection.anchor) ?? 0)
    },
  })
  // A hidden tab gets slow timers, and a sleeping phone none, so the sync client does not judge a quiet link there.
  // Back in view, or back on a network, a link that is down connects at once, and one that died unseen is noticed
  // within the usual limit. A phone that wakes up sends several of these in a row.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') sync.resume()
    // A phone may close a hidden page without another word.
    else copy?.saveNow()
  })
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) sync.resume()
  })
  window.addEventListener('online', () => sync.resume())

  deleteButton.addEventListener('click', () => {
    if (!confirm(deleteConfirmText(titleBox.title, docName))) return
    // The connection may have dropped while the question was open.
    deleting = sync.deleteDocument()
    if (deleting) deleteButton.disabled = true
    else showNotice(deleteNotSentText)
  })
  // On a small screen the controls that are used least are behind this button. The stylesheet does the rest.
  const menuButton = byId('menu')
  menuButton.addEventListener('click', () => {
    const open = byId('app').classList.toggle('menu-open')
    menuButton.setAttribute('aria-expanded', String(open))
  })

  let online = true
  offlineButton?.addEventListener('click', () => {
    online = !online
    sync.setOnline(online)
    offlineButton.setAttribute('aria-pressed', String(!online))
    offlineButton.textContent = online ? 'Go offline' : 'Go online'
  })

  const undoButton = byId<HTMLButtonElement>('undo')
  const redoButton = byId<HTMLButtonElement>('redo')
  // A press must not take the focus from the editor: on a phone that closes the keyboard.
  byId('history').addEventListener('mousedown', (event) => event.preventDefault())
  undoButton.addEventListener('click', () => editor?.undo())
  redoButton.addEventListener('click', () => editor?.redo())

  const create = editorKind === 'textarea' ? createTextareaEditor : createCodeMirrorEditor
  const made = create(byId('editor'), doc, {
    onSelection: (head, anchor) => {
      selection = cursors.local(head, anchor)
      sync.setPresence(selection)
    },
    onHistory: (canUndo, canRedo) => {
      undoButton.disabled = !canUndo
      redoButton.disabled = !canRedo
    },
  })
  editor = made
  // A keyboard that opens takes away the lower half of the page, which is where the caret often is.
  if (window.visualViewport) {
    followVisibleArea(window.visualViewport, (name, value) => document.documentElement.style.setProperty(name, value), () => made.showOwnCaret())
  }
  applyRights()
  showCarets()
  // A link to the same document with another key changes only the part after "#", and a browser does not load
  // the page again for that. The key is read once at load, so load again.
  window.addEventListener('hashchange', () => {
    if (tokenOf(location.hash) !== token) location.reload()
  })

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
  // The copy and then the stored edits go into the document before the handshake, so the first hello counts them.
  const begin = async (): Promise<void> => {
    const kept = (await copy?.restore()) ?? null
    // All of the copy was confirmed by the relay, so none of it counts as unsent.
    const held = doc.version()
    if (kept !== null) {
      fromCopy = true
      welcomed = true
      role = kept.role
      showTitle(kept.title)
    }
    const found = (await queue?.restore(doc)) ?? 0
    if (found > 0) restored = restoredText(found)
    ready = true
    applyRights()
    sync.start(held)
    // The client reports the count only when it changes, so the first line is written here.
    showPending(sync.pending)
  }
  void begin()
}
