import { EDITOR_LABEL, PLACEHOLDER } from './editor.ts'
import type { CreateEditor } from './editor.ts'
import { bindTextarea } from './textarea-binding.ts'

/**
 * The fallback editor: a plain textarea around the binding in
 * `textarea-binding.ts`, which holds all the logic. Chosen with
 * `?editor=textarea`.
 */
export const createTextareaEditor: CreateEditor = (parent, doc) => {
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
  const onInput = (): void => {
    binding.input()
  }
  area.addEventListener('input', onInput)

  return {
    kind: 'textarea',
    focus: () => area.focus(),
    destroy: () => {
      binding.destroy()
      area.removeEventListener('input', onInput)
      area.remove()
    },
  }
}
