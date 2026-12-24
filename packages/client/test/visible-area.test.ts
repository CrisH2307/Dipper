import { describe, expect, it } from 'vitest'
import { followVisibleArea } from '../src/visible-area.ts'

const setup = () => {
  const area = Object.assign(new EventTarget(), { height: 740, offsetTop: 0, scale: 1 })
  const css = new Map<string, string>()
  let changes = 0
  followVisibleArea(area, (name, value) => css.set(name, value), () => changes++)
  const move = (to: Partial<typeof area>, event = 'resize'): void => {
    Object.assign(area, to)
    area.dispatchEvent(new Event(event))
  }
  return { css, move, changes: () => changes }
}

describe('followVisibleArea', () => {
  it('says what a keyboard leaves free, and says it again when the keyboard goes', () => {
    const { css, move, changes } = setup()
    move({ height: 420, offsetTop: 50 })
    expect(Object.fromEntries(css)).toEqual({ '--visible-top': '50px', '--visible-height': '420px' })
    expect(changes()).toBe(1)
    move({ height: 740, offsetTop: 0 })
    expect(Object.fromEntries(css)).toEqual({ '--visible-top': '0px', '--visible-height': '740px' })
    expect(changes()).toBe(2)
  })

  it('follows a scroll without calling it a change of height', () => {
    const { css, move, changes } = setup()
    move({ offsetTop: 30 }, 'scroll')
    expect(css.get('--visible-top')).toBe('30px')
    expect(changes()).toBe(0)
  })

  it('leaves the layout alone while the page is zoomed', () => {
    const { css, move, changes } = setup()
    move({ height: 370, scale: 2 })
    expect(css.size).toBe(0)
    expect(changes()).toBe(0)
  })
})
