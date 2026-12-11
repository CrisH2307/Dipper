import { scenarios } from '@dipper/core'
import { byId, el } from '../dom.ts'
import { DEFAULT_SCENARIO, compare, displayName, explain, scenarioKeys, verdictOf } from './compare-model.ts'
import type { Char, Comparison } from './compare-model.ts'
import { Stepper } from './stepper.ts'

const select = byId<HTMLSelectElement>('scenario')
const buttons = {
  first: byId<HTMLButtonElement>('first'),
  back: byId<HTMLButtonElement>('back'),
  next: byId<HTMLButtonElement>('next'),
  last: byId<HTMLButtonElement>('last'),
}

let comparison: Comparison
let stepper: Stepper

const charSpans = (chars: readonly Char[]): HTMLElement[] =>
  chars.map(({ ch, author }) => el('span', author < 0 ? {} : { class: 'char', 'data-agent': String(author) }, ch))

const render = (): void => {
  const step = comparison.steps[stepper.index]!
  const merged = stepper.atEnd

  byId('position').textContent = `Step ${stepper.index} of ${stepper.count - 1}`
  byId('steps').replaceChildren(
    ...comparison.steps.map((s, i) =>
      el('li', i === stepper.index ? { class: 'current', 'aria-current': 'step' } : i < stepper.index ? { class: 'done' } : {}, s.label),
    ),
  )

  byId('columns').replaceChildren(
    ...comparison.columns.map((column) => {
      const replicas = column.frames[stepper.index]!.map((chars, replica) =>
        el(
          'div',
          { class: 'replica' },
          el('span', { class: 'agent', 'data-agent': String(replica) }, displayName(comparison.agents[replica]!)),
          el('div', step.replica === replica ? { class: 'text active', 'data-agent': String(replica) } : { class: 'text' }, ...charSpans(chars)),
        ),
      )
      const verdict = verdictOf(column)
      const result = merged
        ? el('p', { class: `result ${verdict.mixed ? 'mixed' : 'whole'}` }, verdict.text)
        : el('p', { class: 'result muted' }, 'Not merged yet: each replica shows only its own edits.')
      return el('section', { class: 'panel', 'aria-label': column.label }, el('h2', {}, column.label), ...replicas, result)
    }),
  )

  buttons.first.disabled = buttons.back.disabled = stepper.atStart
  buttons.next.disabled = buttons.last.disabled = stepper.atEnd
}

const load = (key: keyof typeof scenarios): void => {
  comparison = compare(scenarios[key])
  stepper = new Stepper(comparison.steps.length)
  byId('about').textContent = comparison.scenario.about
  byId('explain').textContent = explain(comparison)
  const url = new URL(location.href)
  url.searchParams.set('scenario', key)
  history.replaceState(null, '', url)
  render()
}

const move = (action: (s: Stepper) => void): void => {
  action(stepper)
  render()
}

for (const key of scenarioKeys) select.append(el('option', { value: key }, scenarios[key].name))
select.addEventListener('change', () => load(select.value as keyof typeof scenarios))
buttons.first.addEventListener('click', () => move((s) => s.toStart()))
buttons.back.addEventListener('click', () => move((s) => s.back()))
buttons.next.addEventListener('click', () => move((s) => s.next()))
buttons.last.addEventListener('click', () => move((s) => s.toEnd()))
document.addEventListener('keydown', (event) => {
  // Arrow keys inside the scenario list belong to the list.
  if (event.target instanceof HTMLSelectElement || event.altKey || event.ctrlKey || event.metaKey) return
  if (event.key === 'ArrowRight') move((s) => s.next())
  else if (event.key === 'ArrowLeft') move((s) => s.back())
})

const asked = new URLSearchParams(location.search).get('scenario')
const initial = scenarioKeys.find((key) => key === asked) ?? DEFAULT_SCENARIO
select.value = initial
load(initial)
