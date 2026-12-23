import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * The numbers in an op are small whole numbers, and the engine keeps such a
 * number inside the object that holds it. One number made the wrong way, a
 * -0 from `0 * -1`, is kept as a boxed number instead, and from then on every
 * number the engine stores in the same field of the same kind of object is
 * boxed too: 16 bytes more each, and slower. Unpacking a Backspace run did
 * that once (docs/BENCHMARKS.md, "Measured: the history as runs").
 *
 * No test can see this from inside, since a boxed 5 equals 5. So this runs a
 * script in a Node of its own that may ask the engine.
 */
describe('numbers in ops', () => {
  it('stay small whole numbers through runs, the wire and a history', () => {
    const script = fileURLToPath(new URL('./fixtures/whole-numbers.ts', import.meta.url))
    let out: string
    try {
      out = execFileSync(process.execPath, ['--allow-natives-syntax', script], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      const text = String((error as { stderr?: unknown }).stderr ?? error)
      // An engine without this test function cannot answer. Any other failure is a failure.
      if (/IsSmi|allow-natives-syntax|Unexpected token '%'/.test(text)) {
        console.warn('whole-numbers: this Node cannot ask the engine, test skipped')
        return
      }
      throw error
    }
    const result = JSON.parse(out) as { ops: number; runs: number; boxed: Record<string, number> }
    expect(result.ops).toBeGreaterThan(400)
    expect(result.runs).toBeLessThan(20)
    expect(result.boxed).toEqual({})
  }, 30_000)
})
