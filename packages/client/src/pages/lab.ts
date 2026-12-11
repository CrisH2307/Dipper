import { idKey } from '@dipper/core'
import type { Op } from '@dipper/core'
import { byId, el } from '../dom.ts'
import { defaultOrdering, orderingById, orderings } from '../orderings.ts'
import { describeStep, describeVerdict, formatOp, fuzzCommand, loadRun, nextDelivery, parseSeed, touched } from './lab-model.ts'
import type { LabRun } from './lab-model.ts'
import { Stepper } from './stepper.ts'

const PLAY_INTERVAL_MS = 450

const seedInput = byId<HTMLInputElement>('seed')
const orderingSelect = byId<HTMLSelectElement>('ordering')
const slider = byId<HTMLInputElement>('slider')
const playButton = byId<HTMLButtonElement>('play')
const buttons = {
  first: byId<HTMLButtonElement>('first'),
  back: byId<HTMLButtonElement>('back'),
  next: byId<HTMLButtonElement>('next'),
  last: byId<HTMLButtonElement>('last'),
}

let lab: LabRun
let stepper: Stepper
let timer: ReturnType<typeof setInterval> | undefined

const stopPlaying = (): void => {
  clearInterval(timer)
  timer = undefined
  playButton.textContent = 'Play'
  playButton.setAttribute('aria-pressed', 'false')
}

const opChips = (ops: readonly Op[], hot: string | null): HTMLElement =>
  el('div', { class: 'ops' }, ...ops.map((op) => el('span', { class: idKey(op.id) === hot ? 'op hot' : 'op' }, formatOp(op))))

const render = (): void => {
  const index = stepper.index
  const { agents, frames } = lab.replay
  const frame = frames[index]!
  const { title, detail } = describeStep(lab, index)
  const hit = touched(frame)

  byId('position').textContent = `Step ${index} of ${stepper.count - 1}`
  slider.value = String(index)
  byId('event').textContent = title
  byId('outcome').textContent = detail
  const verdict = byId('verdict')
  verdict.hidden = !stepper.atEnd
  verdict.textContent = describeVerdict(lab)
  verdict.className = `verdict ${lab.verdict.ok ? 'ok' : 'fail'}`

  byId('replicas').replaceChildren(
    ...agents.map((agent, replica) => {
      const buffered = frame.buffered[replica]!
      return el(
        'div',
        { class: hit.replicas.includes(replica) ? 'card active' : 'card', 'data-agent': String(replica) },
        el('span', { class: 'agent' }, agent),
        el('div', { class: 'text' }, frame.texts[replica]!),
        el('small', {}, `${frame.applied[replica]} ops applied, ${buffered} waiting in the buffer`),
      )
    }),
  )

  const rows: HTMLElement[] = []
  for (let a = 0; a < agents.length; a++) {
    for (let b = a + 1; b < agents.length; b++) {
      const up = frame.up[a]![b]!
      const active = hit.link !== null && ((hit.link[0] === a && hit.link[1] === b) || (hit.link[0] === b && hit.link[1] === a))
      rows.push(
        el(
          'tr',
          active ? { class: 'active-row' } : {},
          el('th', { scope: 'row' }, `${agents[a]} and ${agents[b]}`),
          el('td', {}, el('span', { class: up ? 'link-state' : 'link-state cut' }, up ? 'up' : 'cut')),
          el('td', {}, opChips(frame.queues[a]![b]!, nextDelivery(lab, index, a, b))),
          el('td', {}, opChips(frame.queues[b]![a]!, nextDelivery(lab, index, b, a))),
        ),
      )
    }
  }
  byId('links').replaceChildren(...rows)

  buttons.first.disabled = buttons.back.disabled = stepper.atStart
  buttons.next.disabled = buttons.last.disabled = stepper.atEnd
}

/** A step taken by hand. It also stops a replay that is playing. */
const move = (action: (s: Stepper) => void): void => {
  stopPlaying()
  action(stepper)
  render()
}

const togglePlay = (): void => {
  if (timer !== undefined) {
    stopPlaying()
    return
  }
  // Play from the end starts over.
  if (stepper.atEnd) stepper.toStart()
  render()
  playButton.textContent = 'Pause'
  playButton.setAttribute('aria-pressed', 'true')
  timer = setInterval(() => {
    stepper.next()
    render()
    if (stepper.atEnd) stopPlaying()
  }, PLAY_INTERVAL_MS)
}

const load = (): void => {
  stopPlaying()
  const problem = byId('seed-problem')
  const seed = parseSeed(seedInput.value)
  const ordering = orderingById(orderingSelect.value) ?? defaultOrdering
  if (seed === null) {
    problem.textContent = `"${seedInput.value}" is not a seed. Use a whole number from 0 to 4294967295.`
    problem.hidden = false
    return
  }
  problem.hidden = true
  lab = loadRun(seed, ordering)
  stepper = new Stepper(lab.replay.frames.length)
  slider.max = String(stepper.count - 1)
  byId('summary').textContent = `Seed ${seed}, ${ordering.label}: ${lab.run.replicas} replicas, ${lab.run.events.length} steps.`
  byId('command').textContent = fuzzCommand(lab)
  // Keep the run in the address, so a seed can be shared as a link.
  const url = new URL(location.href)
  url.searchParams.set('seed', String(seed))
  url.searchParams.set('algorithm', ordering.id)
  history.replaceState(null, '', url)
  render()
}

for (const o of orderings) orderingSelect.append(el('option', { value: o.id }, o.label))

byId<HTMLFormElement>('load').addEventListener('submit', (event) => {
  event.preventDefault()
  load()
})
orderingSelect.addEventListener('change', load)
buttons.first.addEventListener('click', () => move((s) => s.toStart()))
buttons.back.addEventListener('click', () => move((s) => s.back()))
buttons.next.addEventListener('click', () => move((s) => s.next()))
buttons.last.addEventListener('click', () => move((s) => s.toEnd()))
playButton.addEventListener('click', togglePlay)
slider.addEventListener('input', () => move((s) => s.go(Number(slider.value))))
document.addEventListener('keydown', (event) => {
  const target = event.target
  // Keys typed into the seed box, the slider or the ordering list keep their usual meaning.
  if (target instanceof HTMLInputElement || target instanceof HTMLSelectElement) return
  if (event.altKey || event.ctrlKey || event.metaKey) return
  if (event.key === 'ArrowRight') move((s) => s.next())
  else if (event.key === 'ArrowLeft') move((s) => s.back())
  else if (event.key === ' ' && !(target instanceof HTMLButtonElement)) {
    // On a button, space presses that button.
    event.preventDefault()
    togglePlay()
  }
})

const params = new URLSearchParams(location.search)
const askedSeed = params.get('seed')
if (askedSeed !== null) seedInput.value = askedSeed
orderingSelect.value = (orderingById(params.get('algorithm') ?? '') ?? defaultOrdering).id
load()
