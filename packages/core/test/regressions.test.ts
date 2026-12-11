import { describe, expect, it } from 'vitest'
import { stores } from '../fuzz/config.ts'
import { check, fugueMaxIntegrate, rgaIntegrate } from '../src/index.ts'
import type { SimEvent } from '../src/index.ts'

// Recorded runs that once exposed a bug, or that break a known wrong ordering.
// A failing fuzz seed gets its shrunk run added here before the fix (AGENTS.md).
// Each entry replays the steps, settles the network and expects every replica to agree,
// under every ordering and store. `rgaText` pins the result where RGA's tie-break decides it.
const RUNS: Array<{ name: string; replicas: number; events: SimEvent[]; rgaText?: string }> = [
  {
    // Shrunk from seed 0 against an ordering that ignores concurrent siblings.
    name: 'two concurrent inserts at the start',
    replicas: 2,
    events: [
      { t: 'ins', r: 0, pos: 0, text: 'a' },
      { t: 'ins', r: 1, pos: 0, text: 'b' },
    ],
    rgaText: 'ba',
  },
  {
    // Shrunk from seed 0 against an ordering that skips deleted siblings without comparing.
    name: 'concurrent insert next to a character deleted elsewhere',
    replicas: 2,
    events: [
      { t: 'ins', r: 0, pos: 0, text: 'a' },
      { t: 'ins', r: 1, pos: 0, text: 'ba' },
      { t: 'del', r: 0, pos: 0, len: 1 },
    ],
    rgaText: 'ba',
  },
  {
    // Shrunk from seed 2 against the same ordering: delete, then a concurrent insert before the tombstone.
    name: 'insert that lands before a tombstone on one replica only',
    replicas: 4,
    events: [
      { t: 'ins', r: 2, pos: 0, text: '😀aa' },
      { t: 'del', r: 2, pos: 0, len: 1 },
      { t: 'ins', r: 3, pos: 0, text: 'cb' },
    ],
  },
]

describe('regression runs', () => {
  for (const run of RUNS) {
    for (const integrate of [rgaIntegrate, fugueMaxIntegrate]) {
      for (const store of ['linear', 'checked']) {
        it(`${run.name} (${integrate.algorithm}, ${store} store)`, () => {
          const verdict = check(run.replicas, run.events, { integrate, store: stores[store]! })
          expect(verdict, verdict.reason).toMatchObject({ ok: true })
          if (integrate === rgaIntegrate && run.rgaText !== undefined) expect(verdict.texts[0]).toBe(run.rgaText)
        })
      }
    }
  }
})
