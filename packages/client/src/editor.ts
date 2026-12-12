import type { Doc } from '@dipper/core'
import type { Caret } from './cursors.ts'

export type EditorKind = 'codemirror' | 'textarea'

/** What the page needs from an editor, whichever one is in use. */
export interface Editor {
  readonly kind: EditorKind
  focus(): void
  /** Draw the carets of the other clients, replacing those drawn before. The textarea cannot draw any. */
  showCarets(carets: readonly Caret[]): void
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
}

/** Mount an editor in `parent`, showing `doc` and writing local edits into it. */
export type CreateEditor = (parent: HTMLElement, doc: Doc, hooks?: EditorHooks) => Editor

export const PLACEHOLDER = 'Type here. Open this page in a second tab and watch both stay the same.'
export const EDITOR_LABEL = 'Document text'

/**
 * True for the event a browser sends before it runs its own undo or redo,
 * whether a key, a menu or a gesture asked for it. Both editors cancel it:
 * there is no undo (docs/DESIGN.md, M5), and the browser's own would take
 * back some typing in some browsers without knowing what other tabs wrote.
 */
export const isHistoryInput = (event: Event): boolean => {
  const type = (event as InputEvent).inputType
  return type === 'historyUndo' || type === 'historyRedo'
}
