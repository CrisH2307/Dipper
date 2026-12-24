import { EditorState } from '@codemirror/state'
import { EditorView, keymap, placeholder } from '@codemirror/view'
import { bindDoc, bindingExtension, countCodePoints, fromDoc, offsetOfCodePoint, setReadOnly, toText } from './binding.ts'
import type { Binding } from './binding.ts'
import { caretExtension, placeCarets, setCarets } from './carets-cm.ts'
import { EDITOR_LABEL, PLACEHOLDER } from './editor.ts'
import type { CreateEditor } from './editor.ts'
import { History, historyInput, historyKey } from './history.ts'
import type { HistoryAction } from './history.ts'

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
  // The key is still taken in a read only editor, so the browser does not put a line break into the page itself.
  if (view.state.readOnly) return true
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
  const history: History = new History(doc, { onChange: () => hooks.onHistory?.(history.canUndo, history.canRedo) })
  // True while the transaction being handed to the binding comes from an input method that is still composing.
  let composing = false
  // Undo or redo by ID, then the caret goes to where the change was. The changed text reaches the view
  // through the binding, like any change of the document.
  const run = (view: EditorView, action: HistoryAction): void => {
    const caret = action === 'undo' ? history.undo() : history.redo()
    if (caret === null) return
    view.dispatch({ selection: { anchor: offsetOfCodePoint(view.state.doc, caret, binding?.pairs) }, scrollIntoView: true })
  }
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
          for (const tr of update.transactions) {
            composing = tr.isUserEvent('input.type.compose')
            binding?.handle(tr)
            // The user moved the caret without typing: the run of typed characters ends here.
            if (tr.selection !== undefined && !tr.docChanged && tr.annotation(fromDoc) !== true) history.settle()
          }
          const ownEdit = update.transactions.some((tr) => tr.docChanged && tr.annotation(fromDoc) !== true)
          if (update.selectionSet || ownEdit) reportSelection(update.state)
        }),
        keymap.of([{ key: 'Enter', run: insertNewline }]),
        EditorView.domEventHandlers({
          // The keys are taken here and cancelled, so the browser sends no `beforeinput` for them
          // and one key press is one step.
          keydown: (event, view) => {
            const action = historyKey(event)
            if (action === null) return false
            event.preventDefault()
            if (!view.composing) run(view, action)
            return true
          },
          // Undo from the Edit menu, the right click menu or a gesture has no key. The browser's own
          // undo is always cancelled: it knows nothing about what other tabs wrote.
          beforeinput: (event, view) => {
            const action = historyInput(event)
            if (action === null) return false
            event.preventDefault()
            run(view, action)
            return true
          },
          // What was typed before an input method starts is a step of its own.
          compositionstart: () => {
            history.settle()
            return false
          },
        }),
        EditorView.lineWrapping,
        EditorView.contentAttributes.of({ 'aria-label': EDITOR_LABEL }),
        placeholder(PLACEHOLDER),
        theme,
      ],
    }),
  })
  const bound = bindDoc(doc, { state: () => view.state, dispatch: (spec) => view.dispatch(spec) }, (ops, removed) =>
    history.record(ops, removed, composing),
  )
  binding = bound
  reportSelection(view.state)
  return {
    kind: 'codemirror',
    focus: () => view.focus(),
    select: (head, anchor) => {
      const at = (pos: number): number => offsetOfCodePoint(view.state.doc, pos, bound.pairs)
      view.dispatch({ selection: { anchor: at(anchor), head: at(head) } })
    },
    showOwnCaret: () => {
      if (view.hasFocus) view.dispatch({ effects: EditorView.scrollIntoView(view.state.selection.main.head) })
    },
    showCarets: (carets) => view.dispatch({ effects: setCarets.of(placeCarets(carets, view.state.doc, bound.pairs)) }),
    undo: () => run(view, 'undo'),
    redo: () => run(view, 'redo'),
    setReadOnly: (on) => {
      history.lock(on)
      view.dispatch({ effects: setReadOnly(on) })
    },
    destroy: () => {
      bound.destroy()
      view.destroy()
    },
  }
}
