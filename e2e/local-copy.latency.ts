import { cpus, platform, release } from 'node:os'
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { loadSequentialTrace, replayLocal } from '../packages/core/bench/trace.ts'
import { SAVE_EVERY_MS } from '../packages/client/src/local-copy.ts'
import { expectLive, newDocName, newTab, savedCopies } from './helpers.ts'
import { openReplica } from './replica.ts'

// How long saving the copy of a large document holds up the page, and how long opening that copy takes.
// Not part of `npm run e2e`: times depend on the machine, so this runs by hand with `npm run e2e:latency`.

/** Loose: it catches a large regression on this machine at full speed. */
const SAVE_LIMIT_MS = 100

/** What a page writes down. Each number is one step in which the page can do nothing else, in milliseconds. */
interface Seen {
  /** The steps the page ran in idle moments. The longest is the one that makes the snapshot. */
  idle: number[]
  /** Writing the snapshot out as text. */
  json: number[]
  /** The call that hands the text to the storage. */
  put: number[]
}
type Watched = Window & { dipperCopy?: Seen }

/** Runs in the page before its own scripts. */
const watchSaves = (): void => {
  const seen: Seen = { idle: [], json: [], put: [] }
  ;(window as Watched).dipperCopy = seen
  const timed = <T>(into: number[], run: () => T): T => {
    const start = performance.now()
    const result = run()
    into.push(performance.now() - start)
    return result
  }
  const stringify = JSON.stringify.bind(JSON) as (...args: unknown[]) => string
  JSON.stringify = ((...args: unknown[]) => {
    const value = args[0] as { maxLamport?: unknown } | null
    const isSnapshot = typeof value === 'object' && value !== null && value.maxLamport !== undefined
    return isSnapshot ? timed(seen.json, () => stringify(...args)) : stringify(...args)
  }) as typeof JSON.stringify
  const idle = window.requestIdleCallback.bind(window)
  window.requestIdleCallback = (fn, options) => idle((deadline) => timed(seen.idle, () => fn(deadline)), options)
  const put = IDBObjectStore.prototype.put
  IDBObjectStore.prototype.put = function (this: IDBObjectStore, value: unknown) {
    return this.name === 'copies' ? timed(seen.put, () => put.call(this, value)) : put.call(this, value)
  }
}

const read = (page: Page): Promise<Seen> => page.evaluate(() => (window as Watched).dipperCopy!)

for (const slower of [1, 4]) {
  test(`saving and opening the copy of automerge-paper, processor ${slower === 1 ? 'at full speed' : `${slower} times slower`}`, async ({ context, browser }) => {
    const docName = newDocName()
    const writer = await openReplica(docName)
    replayLocal(writer.doc, loadSequentialTrace('automerge-paper'))
    await writer.sent()

    const encode: number[] = []
    const json: number[] = []
    const put: number[] = []
    const open: number[] = []
    let size = 0
    for (let run = 0; run < 5; run++) {
      const page = await newTab(context)
      await page.addInitScript(watchSaves)
      const cdp = await context.newCDPSession(page)
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: slower })
      // One more character each time, so that there is something new to save.
      writer.doc.insert(0, 'x')
      await writer.sent()
      await page.goto(`/?doc=${docName}`)
      await expectLive(page)
      await expect.poll(async () => (await read(page)).put.length, { timeout: SAVE_EVERY_MS }).toBe(1)
      const seen = await read(page)
      encode.push(Math.max(...seen.idle))
      json.push(...seen.json)
      put.push(...seen.put)
      size = (await savedCopies(page)).length

      // The same document with no relay: from the start of the load until the text is on the page.
      await page.routeWebSocket(/.*/, (socket) => void socket.close())
      await page.goto(`/?doc=${docName}`)
      await expect(page.locator('#editor .cm-line').first()).not.toBeEmpty()
      open.push(
        await page.evaluate(async () => {
          const text = (): number => document.querySelector('#editor .cm-content')?.textContent?.length ?? 0
          while (text() < 100) await new Promise(requestAnimationFrame)
          return performance.now()
        }),
      )
      await page.close()
    }
    writer.close()
    const line = (name: string, values: number[]): string => {
      const sorted = [...values].sort((a, b) => a - b)
      return `  ${name.padEnd(44)} median ${sorted[sorted.length >> 1]!.toFixed(1).padStart(7)} ms   max ${sorted.at(-1)!.toFixed(1).padStart(7)} ms   (${values.length} runs)`
    }
    console.log(
      [
        '',
        `Copy of automerge-paper, ${size} characters in storage, processor slowed ${slower} times`,
        line('one step: make the snapshot', encode),
        line('one step: write it out as JSON', json),
        line('one step: hand it to the storage', put),
        line('from the load to the text, no relay, at most', open),
        `  chromium ${browser.version()}, ${cpus()[0]?.model ?? 'unknown CPU'}, ${cpus().length} cores, ${platform()} ${release()}`,
        '',
      ].join('\n'),
    )
    expect(json).toHaveLength(5)
    if (slower === 1) expect(Math.max(...encode, ...json)).toBeLessThan(SAVE_LIMIT_MS)
  })
}
