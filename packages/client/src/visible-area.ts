/** The parts of `window.visualViewport` that are read here. */
export interface VisibleArea extends EventTarget {
  readonly height: number
  readonly offsetTop: number
  readonly scale: number
}

/**
 * Tell the stylesheet which part of the page can be seen, as `--visible-top`
 * and `--visible-height`, and call `changed` after its height changed.
 *
 * An on-screen keyboard on Android makes the page shorter, because the page
 * asks for that (`interactive-widget` in `index.html`). iOS has no such
 * setting: the page stays as tall as it was, half of it under the keyboard,
 * and only the visual viewport says so. Following the visual viewport covers both.
 *
 * A pinch zoom also makes the visual viewport smaller. It must not shrink
 * the layout the person is zooming into, so nothing changes until it is over.
 */
export const followVisibleArea = (area: VisibleArea, set: (name: string, value: string) => void, changed: () => void): void => {
  let height = area.height
  const update = (): void => {
    if (Math.abs(area.scale - 1) > 0.01) return
    set('--visible-top', `${area.offsetTop}px`)
    set('--visible-height', `${area.height}px`)
    if (area.height === height) return
    height = area.height
    changed()
  }
  area.addEventListener('resize', update)
  area.addEventListener('scroll', update)
}
