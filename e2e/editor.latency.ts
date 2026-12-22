import { cpus, platform, release } from 'node:os'
import { expect, test } from '@playwright/test'
import type { Browser, BrowserContext, Page } from '@playwright/test'
import { PROTOCOL_VERSION, decode, encode } from '@dipper/core'
import type { Message } from '@dipper/core'
import { newReplicaId } from '../packages/client/src/config.ts'
import { defaultOrdering } from '../packages/client/src/orderings.ts'
import { content, newDocName, openTab, pageErrors } from './helpers.ts'
import { RELAY_URL, openReplica } from './replica.ts'

// How long a key takes to show: in the tab that typed it, and in another tab of the same document.
// Not part of `npm run e2e`: times depend on the machine, so this runs by hand with `npm run e2e:latency`.

/** Keys typed in one run. */
const KEYS = 200
/** Milliseconds between two keys: about the pace of a fast typist. */
const KEY_GAP_MS = 50
/** The character that is typed. No replica ID and no text of the large document holds it, so the other tab can count it. */
const MARK = '='
/** Size of the large document, in characters: about the automerge-paper document of `docs/BENCHMARKS.md`. */
const LARGE_CHARS = 100_000

// Loose limits. They catch a large regression and hold on a slow machine. The targets are NFR2 and NFR3.
const FRAME_P95_LIMIT_MS = 50
const OTHER_TAB_P95_LIMIT_MS = 500

/** What a page writes down during a run. Times are milliseconds since 1970 on the clock of the machine. */
interface Seen {
  /** When each input event fired in the typing tab. */
  keys: number[]
  /** From each input event to the next animation frame of the typing tab. */
  frames: number[]
  /** From each input event until the typing tab had finished the script work the key caused. */
  work: number[]
  /** When each typed character was in the editor of the other tab. */
  arrivals: number[]
}

type Watched = Window & { dipperLatency?: Seen }

/** Runs in the typing tab. */
const watchKeys = (): void => {
  const now = (): number => performance.timeOrigin + performance.now()
  const seen: Seen = { keys: [], frames: [], work: [], arrivals: [] }
  ;(window as Watched).dipperLatency = seen
  // A message to itself is delivered after the task of the key and all it queued have run, and before any timer.
  const channel = new MessageChannel()
  const started: number[] = []
  channel.port1.onmessage = () => {
    const at = started.shift()
    if (at !== undefined) seen.work.push(now() - at)
  }
  // Capture on the window: this runs before the editor's own handlers, so their work is inside the time.
  window.addEventListener(
    'input',
    () => {
      const at = now()
      seen.keys.push(at)
      requestAnimationFrame(() => seen.frames.push(now() - at))
      started.push(at)
      channel.port2.postMessage(0)
    },
    true,
  )
}

/** Runs in the other tab: notes the time whenever one more `mark` is in the editor. Told by the DOM, not asked in a loop. */
const watchArrivals = (mark: string): void => {
  const now = (): number => performance.timeOrigin + performance.now()
  const seen: Seen = { keys: [], frames: [], work: [], arrivals: [] }
  ;(window as Watched).dipperLatency = seen
  const node = document.querySelector('#editor .cm-content')
  if (node === null) throw new Error('no editor on the page')
  const count = (): number => (node.textContent ?? '').split(mark).length - 1
  let have = count()
  new MutationObserver(() => {
    const at = now()
    const next = count()
    for (; have < next; have++) seen.arrivals.push(at)
  }).observe(node, { childList: true, subtree: true, characterData: true })
}

const read = (page: Page): Promise<Seen> =>
  page.evaluate(() => (window as Watched).dipperLatency ?? { keys: [], frames: [], work: [], arrivals: [] })

interface Summary {
  readonly count: number
  readonly p50: number
  readonly p95: number
  readonly max: number
}

/** Nearest rank: the smallest value with at least `p` percent of the values at or below it. */
const summary = (values: readonly number[]): Summary => {
  const sorted = [...values].sort((a, b) => a - b)
  const at = (p: number): number => sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)] ?? Number.NaN
  return { count: sorted.length, p50: at(50), p95: at(95), max: sorted[sorted.length - 1] ?? Number.NaN }
}

const row = (name: string, s: Summary): string =>
  `  ${name.padEnd(46)} p50 ${s.p50.toFixed(1).padStart(6)} ms   p95 ${s.p95.toFixed(1).padStart(6)} ms   max ${s.max.toFixed(1).padStart(6)} ms   (${s.count} keys)`

interface Measured {
  readonly frame: Summary
  readonly work: Summary
  readonly otherTab: Summary
  /** The smallest time to the other tab. Below zero would mean the clocks of the two tabs disagree. */
  readonly otherTabMin: number
}

/**
 * Type `KEYS` keys into one tab of `docName` and time them there and in a second tab.
 * Each tab has a browser context of its own, so neither is a hidden tab: a hidden tab gets its frames and timers slowed.
 */
const measure = async (browser: Browser, docName: string, title: string): Promise<Measured> => {
  const contexts: BrowserContext[] = [await browser.newContext(), await browser.newContext()]
  try {
    const typing = await openTab(contexts[0]!, docName)
    const other = await openTab(contexts[1]!, docName)
    await other.evaluate(watchArrivals, MARK)
    await typing.evaluate(watchKeys)

    await content(typing).pressSequentially(MARK.repeat(KEYS), { delay: KEY_GAP_MS })
    await expect.poll(async () => (await read(other)).arrivals.length, { message: 'every key reached the other tab' }).toBe(KEYS)
    await expect.poll(async () => (await read(typing)).frames.length, { message: 'every key got its frame' }).toBe(KEYS)
    await expect.poll(async () => (await read(typing)).work.length, { message: 'the typing tab finished every key' }).toBe(KEYS)

    const sent = await read(typing)
    const got = await read(other)
    expect(sent.keys, 'one input event for each key').toHaveLength(KEYS)
    const toOther = got.arrivals.map((at, i) => at - sent.keys[i]!)
    const measured: Measured = {
      frame: summary(sent.frames),
      work: summary(sent.work),
      otherTab: summary(toOther),
      otherTabMin: Math.min(...toOther),
    }
    console.log(
      [
        '',
        `Latency, ${title}: ${KEYS} keys, ${KEY_GAP_MS} ms apart`,
        row('input to the next frame, same tab', measured.frame),
        row('script work for one key, same tab', measured.work),
        row('input in one tab to the text in the other', measured.otherTab),
        `  ${browser.browserType().name()} ${browser.version()}, ${cpus()[0]?.model ?? 'unknown CPU'}, ${cpus().length} cores, ${platform()} ${release()}`,
        '',
      ].join('\n'),
    )
    for (const context of contexts) expect(pageErrors.get(context) ?? [], 'uncaught errors in the pages').toEqual([])
    return measured
  } finally {
    for (const context of contexts) await context.close()
  }
}

/** The printed numbers are the result. These limits only catch a page that got many times slower. */
const expectWithinLimits = (measured: Measured): void => {
  expect(measured.otherTabMin, 'the clocks of the two tabs agree').toBeGreaterThan(0)
  expect(measured.frame.p95, 'input to the next frame, p95').toBeLessThan(FRAME_P95_LIMIT_MS)
  expect(measured.otherTab.p95, 'input to the other tab, p95').toBeLessThan(OTHER_TAB_P95_LIMIT_MS)
}

/** The first message the relay sends to a client that has nothing of `docName`. */
const firstAnswer = (docName: string): Promise<Message> =>
  new Promise((resolve, reject) => {
    const socket = new WebSocket(RELAY_URL)
    socket.onerror = () => reject(new Error(`no connection to the relay at ${RELAY_URL}`))
    socket.onopen = () =>
      socket.send(encode({ v: PROTOCOL_VERSION, algorithm: defaultOrdering.id, t: 'hello', doc: docName, agent: newReplicaId(), version: {} }))
    socket.onmessage = (event) => {
      socket.close()
      resolve(decode(String(event.data)))
    }
  })

test.describe.configure({ mode: 'serial' })

test('typing in an empty document', async ({ browser }) => {
  expectWithinLimits(await measure(browser, newDocName(), 'empty document'))
})

test('typing at the start of a large document that the tabs load from a snapshot', async ({ browser }) => {
  const docName = newDocName()
  // 1,250 lines of 79 letters and spaces. None of them is the typed character.
  const line = `${'the quick brown fox jumps over the lazy dog '.repeat(2).slice(0, 79)}\n`
  const text = line.repeat(LARGE_CHARS / line.length)
  expect(text).not.toContain(MARK)

  const writer = await openReplica(docName)
  writer.doc.insert(0, text)
  await writer.sent()
  // The relay takes a snapshot when the last client leaves.
  writer.close()

  // Before the tabs open: a client with nothing gets the document as a snapshot, not as a list of every op.
  await expect
    .poll(
      async () => {
        const answer = await firstAnswer(docName)
        return answer.t === 'welcome' && answer.snapshot !== undefined
      },
      { message: 'the relay answers a new client with a snapshot' },
    )
    .toBe(true)

  expectWithinLimits(await measure(browser, docName, `document of ${text.length.toLocaleString('en-US')} characters, loaded from a snapshot`))
})
