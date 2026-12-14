import { StateEffect, StateField } from '@codemirror/state'
import type { EditorState, Extension, Range, Text } from '@codemirror/state'
import { Decoration, EditorView, WidgetType } from '@codemirror/view'
import type { DecorationSet } from '@codemirror/view'
import { offsetOfCodePoint } from './binding.ts'
import type { PairIndex } from './text/pairs.ts'
import { shortName } from './cursors.ts'
import type { Caret } from './cursors.ts'

/** A caret in the units CodeMirror counts in: UTF-16 offsets into the editor text. */
export interface PlacedCaret {
  readonly agent: string
  readonly color: string
  readonly head: number
  readonly anchor: number
}

/**
 * Carets from code point positions to editor offsets. A position past the end
 * of the editor text is put at the end: carets are drawn a moment after the
 * text they belong to, and must never stop the editor. `pairs` holds the pair
 * positions of `text`, when the caller has them.
 */
export const placeCarets = (carets: readonly Caret[], text: Text, pairs?: PairIndex): PlacedCaret[] => {
  const offset = (index: number): number => {
    try {
      return offsetOfCodePoint(text, index, pairs)
    } catch {
      return text.length
    }
  }
  return carets.map((c) => ({ agent: c.agent, color: c.color, head: offset(c.head), anchor: offset(c.anchor) }))
}

/** Replaces every drawn caret. */
export const setCarets = StateEffect.define<readonly PlacedCaret[]>()

class CaretWidget extends WidgetType {
  private readonly agent: string
  private readonly color: string

  constructor(agent: string, color: string) {
    super()
    this.agent = agent
    this.color = color
  }

  override eq(other: CaretWidget): boolean {
    return other.agent === this.agent && other.color === this.color
  }

  override toDOM(): HTMLElement {
    const caret = document.createElement('span')
    caret.className = 'cm-remote-caret'
    caret.style.borderLeftColor = this.color
    caret.setAttribute('aria-hidden', 'true')
    const label = document.createElement('span')
    label.className = 'cm-remote-caret-label'
    label.style.backgroundColor = this.color
    label.textContent = shortName(this.agent)
    caret.append(label)
    return caret
  }

  override ignoreEvent(): boolean {
    return true
  }
}

const decorate = (carets: readonly PlacedCaret[], length: number): DecorationSet => {
  const ranges: Range<Decoration>[] = []
  for (const caret of carets) {
    const head = Math.min(caret.head, length)
    const anchor = Math.min(caret.anchor, length)
    if (head !== anchor) {
      ranges.push(
        Decoration.mark({ class: 'cm-remote-selection', attributes: { style: `background-color: color-mix(in srgb, ${caret.color} 25%, transparent)` } }).range(
          Math.min(head, anchor),
          Math.max(head, anchor),
        ),
      )
    }
    // Side 1 puts the caret after text typed at the same offset by this page, as the remote client sees it.
    ranges.push(Decoration.widget({ widget: new CaretWidget(caret.agent, caret.color), side: 1 }).range(head))
  }
  return Decoration.set(ranges, true)
}

/**
 * The drawn carets. Between two `setCarets` effects they are moved through
 * every change, so they do not jump while the page waits to place them again
 * from the document. A caret inside deleted text is dropped until then.
 */
export const caretField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setCarets)) return decorate(effect.value, tr.newDoc.length)
    }
    return tr.docChanged ? value.map(tr.changes) : value
  },
  provide: (field) => EditorView.decorations.from(field),
})

const caretTheme = EditorView.baseTheme({
  '.cm-remote-caret': { position: 'relative', borderLeft: '2px solid', marginLeft: '-1px', marginRight: '-1px' },
  '.cm-remote-caret-label': {
    position: 'absolute',
    top: '-1.25em',
    left: '-2px',
    padding: '0 0.3em',
    borderRadius: '3px 3px 3px 0',
    color: '#fff',
    fontSize: '0.7em',
    lineHeight: '1.5',
    whiteSpace: 'nowrap',
    userSelect: 'none',
    pointerEvents: 'none',
  },
})

/** Everything an editor needs to draw the carets of other clients. */
export const caretExtension: Extension = [caretField, caretTheme]

/** Where each drawn caret is now, for tests: one entry per caret widget, in document order. */
export const drawnCarets = (state: EditorState): number[] => {
  const at: number[] = []
  const set = state.field(caretField)
  for (const cursor = set.iter(); cursor.value !== null; cursor.next()) {
    if (cursor.from === cursor.to) at.push(cursor.from)
  }
  return at
}
