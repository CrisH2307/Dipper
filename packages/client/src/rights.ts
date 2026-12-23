import { mayDelete, mayEdit } from '@dipper/core'
import type { Role } from '@dipper/core'

/** What the page knows about its link and the relay's answer to it. */
export interface Access {
  /** The address carries a key (`#t=`). */
  readonly hasToken: boolean
  /** The relay has answered a hello of this page at least once. */
  readonly welcomed: boolean
  /** The role of the relay's last welcome. `undefined`: it named none, or has not answered yet. */
  readonly role: Role | undefined
}

/**
 * What the page lets the person do: `edit` covers the text and the title,
 * `showDelete` the Delete button. The relay is what enforces a role. This is
 * so the page does not offer what the relay would refuse: a refused edit
 * ends the connection.
 *
 * A page with a key in its link takes no edits until the relay has answered
 * once. Until then it cannot know whether the link may write, and what a
 * reader typed meanwhile would stay in that browser, shown as part of a
 * document that nobody else has. A page with no key is as it always was: it
 * takes edits at once, also with no connection.
 *
 * After an answer the relay's word counts, whatever the link holds: a key
 * sent to a relay that checks none gets no role back, and then nothing is
 * held back.
 */
export const pageRights = ({ hasToken, welcomed, role }: Access): { readonly edit: boolean; readonly showDelete: boolean } =>
  welcomed ? { edit: mayEdit(role), showDelete: mayDelete(role) } : { edit: !hasToken, showDelete: !hasToken }
