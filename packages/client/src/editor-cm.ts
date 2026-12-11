import { EditorState } from '@codemirror/state'
import { EditorView, keymap, placeholder } from '@codemirror/view'
import { bindDoc, bindingExtension, toText } from './binding.ts'
import type { Binding } from './binding.ts'
import { EDITOR_LABEL, PLACEHOLDER } from './editor.ts'
import type { CreateEditor } from './editor.ts'

// Colors come from the page stylesheet, so the editor follows light and dark with the rest of the page.
const theme = EditorView.theme({
  '&': { height: '100%', color: 'var(--fg)', backgroundColor: 'transparent', fontSize: '1rem' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'var(--mono)', lineHeight: '1.5' },
  '.cm-content': { padding: '0.9rem 1rem', caretColor: 'var(--accent)' },
  '.cm-placeholder': { color: 'var(--muted)' },
})

// Only the state and view packages are installed, so there is no default keymap. Enter is bound here so a new
// line does not depend on how each browser edits the DOM.
const insertNewline = (view: EditorView): boolean => {
  view.dispatch(view.state.replaceSelection('\n'), { scrollIntoView: true, userEvent: 'input' })
  return true
}

/**
 * The CodeMirror editor: a view around the binding in `binding.ts`, which
 * holds all the logic. The view reports every transaction it applied, and
 * changes from the document come back in as transactions.
 */
export const createCodeMirrorEditor: CreateEditor = (parent, doc) => {
  let binding: Binding | null = null
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: toText(doc.text()),
      extensions: [
        bindingExtension,
        EditorView.updateListener.of((update) => {
          for (const tr of update.transactions) binding?.handle(tr)
        }),
        keymap.of([{ key: 'Enter', run: insertNewline }]),
        EditorView.lineWrapping,
        EditorView.contentAttributes.of({ 'aria-label': EDITOR_LABEL }),
        placeholder(PLACEHOLDER),
        theme,
      ],
    }),
  })
  const bound = bindDoc(doc, { state: () => view.state, dispatch: (spec) => view.dispatch(spec) })
  binding = bound
  return {
    kind: 'codemirror',
    focus: () => view.focus(),
    destroy: () => {
      bound.destroy()
      view.destroy()
    },
  }
}
