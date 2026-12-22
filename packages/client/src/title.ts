import { cleanTitle } from '@dipper/core'

/** What a document with no title is called. */
export const UNTITLED = 'Untitled'

/** The text of the browser tab for a document with this title. */
export const tabTitle = (title: string | null): string => `Dipper: ${title ?? UNTITLED}`

/**
 * Decides what the title field shows and when a rename is sent. It holds no
 * DOM, so it is tested without a browser: the page hands in what the field
 * holds and writes back what this returns.
 *
 * The relay is the authority. `title` is what it last said, and the field
 * goes back to it whenever what was typed is not sent.
 */
export class TitleBox {
  private readonly send: (title: string) => boolean
  private held: string | null = null

  /** `send` asks the relay for a rename and returns whether the request went out. */
  constructor(send: (title: string) => boolean) {
    this.send = send
  }

  /** The title as the relay last said it, or null for a document with none. */
  get title(): string | null {
    return this.held
  }

  /**
   * The relay says the title is `title`. Returns the text the field should
   * show, or null to leave the field alone: the person is in it and has typed
   * something else, which they may still send.
   */
  receive(title: string | null, typed: string, focused: boolean): string | null {
    const untouched = !focused || typed === (this.held ?? '')
    this.held = title
    return untouched ? (title ?? '') : null
  }

  /**
   * The person pressed Enter in the field or left it, with `typed` in it.
   * Sends a rename when `typed` is a title and not the one the document has.
   * Returns the text the field should show now.
   */
  commit(typed: string): string {
    const clean = cleanTitle(typed)
    if (clean === null || clean === this.held) return this.held ?? ''
    // Shown at once. The relay's answer then confirms it, or the next welcome puts the old title back.
    return this.send(clean) ? clean : (this.held ?? '')
  }
}
