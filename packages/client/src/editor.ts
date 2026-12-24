import type { Doc } from '@dipper/core'
import type { Caret } from './cursors.ts'

export type EditorKind = 'codemirror' | 'textarea'

/** What the page needs from an editor, whichever one is in use. */
export interface Editor {
  readonly kind: EditorKind
  focus(): void
  /**
   * Put the selection at these code point positions, which must lie in the
   * text. `head` is the end that moves. Does not take the focus. The editor
   * reports the new selection through `onSelection`.
   */
  select(head: number, anchor: number): void
  /**
   * Scroll this page's own caret into view if the editor has the focus. For
   * when the editor became smaller. The textarea leaves this to the browser,
   * which has no call for it.
   */
  showOwnCaret(): void
  /** Draw the carets of the other clients, replacing those drawn before. The textarea cannot draw any. */
  showCarets(carets: readonly Caret[]): void
  /**
   * Take back this page's newest step, or put back the one `undo` took: the
   * same as the keys, also in the middle of a word an input method composes.
   */
  undo(): void
  redo(): void
  /**
   * Stop or allow edits by the person at this page: typing, paste, cut, undo
   * and redo. What the others write is still shown, and the text can still
   * be selected and copied. An editor starts out taking edits.
   */
  setReadOnly(on: boolean): void
  /** Stop following the document and remove the editor from the page. */
  destroy(): void
}

export interface EditorHooks {
  /**
   * Called with this page's selection as code point positions, when the user
   * moves it or edits, and once when the editor is made. Not called when the
   * selection only shifts because someone else's text arrived: the character
   * the caret sits after is still the same one.
   */
  readonly onSelection?: (head: number, anchor: number) => void
  /** Called when there is something to undo or redo where there was not, or the other way round. Both start as false. */
  readonly onHistory?: (canUndo: boolean, canRedo: boolean) => void
}

/** Mount an editor in `parent`, showing `doc` and writing local edits into it. */
export type CreateEditor = (parent: HTMLElement, doc: Doc, hooks?: EditorHooks) => Editor

export const PLACEHOLDER = 'Type here. Open this page in a second tab and watch both stay the same.'
export const EDITOR_LABEL = 'Document text'
