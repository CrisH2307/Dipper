import type { DocList, DocRow } from './doc-list.ts'
import { newDocId, rowAddress } from './doc-list.ts'
import { byId, el } from './dom.ts'
import { UNTITLED } from './title.ts'

/** When a row was last opened, in the words and the time zone of this browser. */
const whenText = (lastOpened: number): string => `Last opened ${new Date(lastOpened).toLocaleString()}`

/**
 * The start page: the documents opened on this device, newest first, and a
 * button for a new one. It needs no relay, because the list is kept in this
 * browser. Titles and IDs come from storage and go in as text, never as markup.
 */
export const showStartPage = (list: DocList | null, page: Location = location): void => {
  const rows = byId('doc-list')
  const empty = byId('doc-empty')

  const draw = (found: readonly DocRow[]): void => {
    rows.replaceChildren(
      ...found.map((row) => {
        const remove = el('button', { type: 'button', class: 'doc-remove', 'aria-label': `Remove ${row.title ?? UNTITLED} from this list` }, 'Remove from list')
        remove.addEventListener('click', () => {
          // Off the list at once, and from storage. The document itself stays on the relay.
          void list?.remove(row.id).then(refresh, refresh)
        })
        return el(
          'li',
          { class: 'doc-row', 'data-doc': row.id },
          el('a', { class: 'doc-link', href: rowAddress(row, page.href) }, row.title ?? UNTITLED),
          el('span', { class: 'muted doc-meta' }, `${row.id} · ${whenText(row.lastOpened)}`),
          remove,
        )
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
