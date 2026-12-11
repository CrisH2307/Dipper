import type { Doc } from '@dipper/core'

export type EditorKind = 'codemirror' | 'textarea'

/** What the page needs from an editor, whichever one is in use. */
export interface Editor {
  readonly kind: EditorKind
  focus(): void
  /** Stop following the document and remove the editor from the page. */
  destroy(): void
}

/** Mount an editor in `parent`, showing `doc` and writing local edits into it. */
export type CreateEditor = (parent: HTMLElement, doc: Doc) => Editor

export const PLACEHOLDER = 'Type here. Open this page in a second tab and watch both stay the same.'
export const EDITOR_LABEL = 'Document text'
