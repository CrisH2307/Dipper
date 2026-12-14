import { EditorState } from '@codemirror/state'
import { EditorView, keymap, placeholder } from '@codemirror/view'
import { bindDoc, bindingExtension, countCodePoints, fromDoc, toText } from './binding.ts'
import type { Binding } from './binding.ts'
import { caretExtension, placeCarets, setCarets } from './carets-cm.ts'
import { EDITOR_LABEL, PLACEHOLDER, isHistoryInput } from './editor.ts'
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
export const createCodeMirrorEditor: CreateEditor = (parent, doc, hooks = {}) => {
  let binding: Binding | null = null
  // The binding's pair positions are in step with the editor text here. Before the binding exists the text is read.
  const reportSelection = (state: EditorState): void => {
    const { head, anchor } = state.selection.main
    hooks.onSelection?.(countCodePoints(state.doc, 0, head, binding?.pairs), countCodePoints(state.doc, 0, anchor, binding?.pairs))
  }
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: toText(doc.text()),
      extensions: [
        bindingExtension,
        caretExtension,
        EditorView.updateListener.of((update) => {
          // The document takes the edit first, so the selection is reported against text it already holds.
          for (const tr of update.transactions) binding?.handle(tr)
          const ownEdit = update.transactions.some((tr) => tr.docChanged && tr.annotation(fromDoc) !== true)
          if (update.selectionSet || ownEdit) reportSelection(update.state)
        }),
        keymap.of([{ key: 'Enter', run: insertNewline }]),
        EditorView.domEventHandlers({
          beforeinput: (event) => {
            if (!isHistoryInput(event)) return false
            event.preventDefault()
            return true
          },
        }),
        EditorView.lineWrapping,
        EditorView.contentAttributes.of({ 'aria-label': EDITOR_LABEL }),
        placeholder(PLACEHOLDER),
        theme,
      ],
    }),
  })
  const bound = bindDoc(doc, { state: () => view.state, dispatch: (spec) => view.dispatch(spec) })
  binding = bound
  reportSelection(view.state)
  return {
    kind: 'codemirror',
    focus: () => view.focus(),
    showCarets: (carets) => view.dispatch({ effects: setCarets.of(placeCarets(carets, view.state.doc, bound.pairs)) }),
    destroy: () => {
      bound.destroy()
      view.destroy()
    },
  }
}
