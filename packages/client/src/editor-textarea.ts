import { EDITOR_LABEL, PLACEHOLDER, isHistoryInput } from './editor.ts'
import type { CreateEditor } from './editor.ts'
import { utf16ToCodePoint } from './text/codepoints.ts'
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

  const binding = bindTextarea(doc, {
    read: () => ({ value: area.value, start: area.selectionStart, end: area.selectionEnd }),
    write: (value, start, end) => {
      // Assigning the value moves the caret to the end and may scroll, so both are put back.
      const { scrollTop, selectionDirection } = area
      area.value = value
      area.setSelectionRange(start, end, selectionDirection ?? 'none')
      area.scrollTop = scrollTop
    },
  })
  const reportSelection = (): void => {
    const { value, selectionStart, selectionEnd, selectionDirection } = area
    const start = utf16ToCodePoint(value, selectionStart)
    const end = utf16ToCodePoint(value, selectionEnd)
    if (selectionDirection === 'backward') hooks.onSelection?.(start, end)
    else hooks.onSelection?.(end, start)
  }
  const onInput = (): void => {
    binding.input()
    reportSelection()
  }
  // The browser reports a moved caret in a textarea on the document, not on the textarea.
  const onSelectionChange = (): void => {
    if (document.activeElement === area) reportSelection()
  }
  const onBeforeInput = (event: Event): void => {
    if (isHistoryInput(event)) event.preventDefault()
  }
  area.addEventListener('beforeinput', onBeforeInput)
  area.addEventListener('input', onInput)
  document.addEventListener('selectionchange', onSelectionChange)
  reportSelection()

  return {
    kind: 'textarea',
    focus: () => area.focus(),
    showCarets: () => {},
    destroy: () => {
      binding.destroy()
      area.removeEventListener('beforeinput', onBeforeInput)
      area.removeEventListener('input', onInput)
      document.removeEventListener('selectionchange', onSelectionChange)
      area.remove()
    },
  }
}
