import { EDITOR_LABEL, PLACEHOLDER } from './editor.ts'
import type { CreateEditor } from './editor.ts'
import { History, historyInput, historyKey } from './history.ts'
import type { HistoryAction } from './history.ts'
import { codePointToUtf16, utf16ToCodePoint } from './text/codepoints.ts'
import { bindTextarea } from './textarea-binding.ts'

/**
 * The fallback editor: a plain textarea around the binding in
 * `textarea-binding.ts`, which holds all the logic. Chosen with
 * `?editor=textarea`. It tells the others where its caret is, but a textarea
 * has no way to draw theirs inside its text.
 */
export const createTextareaEditor: CreateEditor = (parent, doc, hooks = {}) => {
  const area = document.createElement('textarea')
  area.className = 'editor-textarea'
  area.spellcheck = false
  area.placeholder = PLACEHOLDER
  area.setAttribute('aria-label', EDITOR_LABEL)
  parent.append(area)

  const history: History = new History(doc, { onChange: () => hooks.onHistory?.(history.canUndo, history.canRedo) })
  // True while an input method is composing.
  let composing = false
  // Where typing or text from others last left the caret. A caret found anywhere else was moved by the user.
  let caretLeftAt = -1
  const binding = bindTextarea(
    doc,
    {
      read: () => ({ value: area.value, start: area.selectionStart, end: area.selectionEnd }),
      write: (value, start, end) => {
        // Assigning the value moves the caret to the end and may scroll, so both are put back.
        const { scrollTop, selectionDirection } = area
        area.value = value
        area.setSelectionRange(start, end, selectionDirection ?? 'none')
        area.scrollTop = scrollTop
        caretLeftAt = start === end ? start : -1
      },
    },
    (ops, removed) => history.record(ops, removed, composing),
  )
  const reportSelection = (): void => {
    const { value, selectionStart, selectionEnd, selectionDirection } = area
    const start = utf16ToCodePoint(value, selectionStart)
    const end = utf16ToCodePoint(value, selectionEnd)
    if (selectionDirection === 'backward') hooks.onSelection?.(start, end)
    else hooks.onSelection?.(end, start)
  }
  const onInput = (): void => {
    binding.input()
    caretLeftAt = area.selectionStart === area.selectionEnd ? area.selectionStart : -1
    reportSelection()
  }
  // The browser reports a moved caret in a textarea on the document, not on the textarea. It also
  // reports the caret that typing moved, which is no reason to end a run of typed characters.
  const onSelectionChange = (): void => {
    if (document.activeElement !== area) return
    if (area.selectionStart !== area.selectionEnd || area.selectionStart !== caretLeftAt) {
      history.settle()
      caretLeftAt = area.selectionStart === area.selectionEnd ? area.selectionStart : -1
    }
    reportSelection()
  }
  // The end of a composition, waiting one task. Dropped when the next composition starts before it runs.
  let endTimer: ReturnType<typeof setTimeout> | undefined
  const endComposition = (): void => {
    clearTimeout(endTimer)
    endTimer = undefined
    // Before `composing` falls, so the last input still belongs to the composition's undo step.
    binding.compositionEnd()
    composing = false
  }
  // Undo or redo by ID. The binding writes the changed text into the textarea, then the caret goes to where the change was.
  const run = (action: HistoryAction): void => {
    if (action === 'undo' ? !history.canUndo : !history.canRedo) return
    // The binding holds changes of the document while it composes, and an undo is one: it would not show.
    endComposition()
    const caret = action === 'undo' ? history.undo() : history.redo()
    if (caret === null) return
    const at = codePointToUtf16(area.value, caret)
    area.setSelectionRange(at, at)
    caretLeftAt = at
    reportSelection()
  }
  // The keys are taken here and cancelled, so the browser sends no `beforeinput` for them and one key press is one step.
  const onKeyDown = (event: KeyboardEvent): void => {
    const action = historyKey(event)
    if (action === null) return
    event.preventDefault()
    if (!event.isComposing) run(action)
  }
  // Undo from the Edit menu, the right click menu or a gesture has no key. The browser's own undo
  // is always cancelled: it knows nothing about what other tabs wrote.
  const onBeforeInput = (event: Event): void => {
    const action = historyInput(event as InputEvent)
    if (action === null) return
    event.preventDefault()
    run(action)
  }
  // What was typed before an input method starts is a step of its own.
  const onCompositionStart = (): void => {
    history.settle()
    clearTimeout(endTimer)
    endTimer = undefined
    composing = true
    binding.compositionStart()
  }
  // Some browsers send the last input of a composition after this event, so the composition ends one task later.
  const onCompositionEnd = (): void => {
    endTimer = setTimeout(endComposition, 0)
  }
  area.addEventListener('keydown', onKeyDown)
  area.addEventListener('beforeinput', onBeforeInput)
  area.addEventListener('compositionstart', onCompositionStart)
  area.addEventListener('compositionend', onCompositionEnd)
  area.addEventListener('input', onInput)
  document.addEventListener('selectionchange', onSelectionChange)
  reportSelection()

  return {
    kind: 'textarea',
    focus: () => area.focus(),
    select: (head, anchor) => {
      const from = codePointToUtf16(area.value, Math.min(head, anchor))
      const to = codePointToUtf16(area.value, Math.max(head, anchor))
      area.setSelectionRange(from, to, head < anchor ? 'backward' : 'forward')
      caretLeftAt = from === to ? from : -1
      reportSelection()
    },
    showOwnCaret: () => {},
    showCarets: () => {},
    undo: () => run('undo'),
    redo: () => run('redo'),
    setReadOnly: (on) => {
      history.lock(on)
      // The browser then takes no typing, paste or cut, and still lets the text be selected and copied.
      area.readOnly = on
    },
    destroy: () => {
      clearTimeout(endTimer)
      binding.destroy()
      area.removeEventListener('keydown', onKeyDown)
      area.removeEventListener('beforeinput', onBeforeInput)
      area.removeEventListener('compositionstart', onCompositionStart)
      area.removeEventListener('compositionend', onCompositionEnd)
      area.removeEventListener('input', onInput)
      document.removeEventListener('selectionchange', onSelectionChange)
      area.remove()
    },
  }
}
