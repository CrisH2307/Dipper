import { deleteFailedText } from './delete-doc.ts'
import type { DeleteOutcome } from './delete-doc.ts'
import type { DocList, DocRow } from './doc-list.ts'
import { newDocId, rowAddress } from './doc-list.ts'
import { byId, el } from './dom.ts'
import { deleteConfirmText, homeScreenEmptyText } from './status.ts'
import { UNTITLED } from './title.ts'

/** When a row was last opened, in the words and the time zone of this browser. */
const whenText = (lastOpened: number): string => `Last opened ${new Date(lastOpened).toLocaleString()}`

/**
 * The start page: the documents opened on this device, newest first, and a
 * button for a new one. It needs no relay, because the list is kept in this
 * browser. Titles and IDs come from storage and go in as text, never as markup.
 *
 * A row has two ways out. "Remove from list" forgets the row on this device
 * and touches nothing else. "Delete for everyone" asks the relay, through
 * `deleteRow`, to delete the document itself. It asks first, and the question
 * names the title and the ID. The row leaves the list only once the relay has
 * said the document is gone.
 */
export const showStartPage = (list: DocList | null, page: Location = location, deleteRow: ((row: DocRow) => Promise<DeleteOutcome>) | null = null): void => {
  const rows = byId('doc-list')
  const empty = byId('doc-empty')
  const notice = byId('start-notice')
  if ((navigator as { standalone?: boolean }).standalone === true) empty.textContent = homeScreenEmptyText

  const draw = (found: readonly DocRow[]): void => {
    rows.replaceChildren(
      ...found.map((row) => {
        const remove = el('button', { type: 'button', class: 'doc-remove', 'aria-label': `Remove ${row.title ?? UNTITLED} from this list` }, 'Remove from list')
        remove.addEventListener('click', () => {
          // Off the list at once, and from storage. The document itself stays on the relay.
          void list?.remove(row.id).then(refresh, refresh)
        })
        const item = el(
          'li',
          { class: 'doc-row', 'data-doc': row.id },
          el('a', { class: 'doc-link', href: rowAddress(row, page.href) }, row.title ?? UNTITLED),
          el('span', { class: 'muted doc-meta' }, `${row.id} · ${whenText(row.lastOpened)}`),
          remove,
        )
        if (deleteRow !== null) {
          const erase = el('button', { type: 'button', class: 'doc-delete danger', 'aria-label': `Delete ${row.title ?? UNTITLED} for everyone` }, 'Delete for everyone')
          erase.addEventListener('click', () => {
            if (!confirm(deleteConfirmText(row.title, row.id))) return
            erase.disabled = true
            notice.hidden = true
            const failed = (text: string): void => {
              notice.textContent = text
              notice.hidden = false
              erase.disabled = false
            }
            deleteRow(row).then(
              (outcome) => {
                if (!outcome.ok) failed(deleteFailedText(outcome))
                // Gone on the relay: now the row can go too.
                else void (list?.remove(row.id) ?? Promise.resolve()).then(refresh, refresh)
              },
              (e: unknown) => failed(`Nothing was deleted: ${e instanceof Error ? e.message : String(e)}.`),
            )
          })
          item.append(erase)
        }
        return item
      }),
    )
    rows.hidden = found.length === 0
    empty.hidden = found.length > 0
  }
  const refresh = (): void => {
    if (list === null) draw([])
    else void list.rows().then(draw, () => draw([]))
  }

  byId('new-doc').addEventListener('click', () => {
    const next = new URL(page.href)
    next.search = `?doc=${newDocId()}`
    next.hash = ''
    page.assign(next.href)
  })

  document.title = 'Dipper: documents'
  byId('heading').textContent = 'Documents'
  byId('start').hidden = false
  refresh()
}
