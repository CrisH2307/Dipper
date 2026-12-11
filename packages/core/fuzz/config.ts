import { fugueMaxIntegrate } from '../src/integrate/fuguemax.ts'
import { rgaIntegrate } from '../src/integrate/rga.ts'
import type { Integrate } from '../src/integrate/types.ts'
import type { CheckOptions } from '../src/sim/fuzz.ts'
import { LinearStore } from '../src/store/linear.ts'
import { brokenIntegrates } from './broken.ts'
import { fugueMaxTreeOrder } from './oracle-tree.ts'

/** The real orderings. The fuzzer runs every seed once for each. */
export const orderings = ['rga', 'fuguemax']

/** Map command line names to document options. New orderings and stores register here. */
export const configFor = (algorithm: string, store: string): CheckOptions => {
  const integrates: Record<string, Integrate> = { rga: rgaIntegrate, fuguemax: fugueMaxIntegrate, ...brokenIntegrates }
  const stores = { linear: () => new LinearStore() } as const
  const integrate = integrates[algorithm]
  const makeStore = stores[store as keyof typeof stores]
  if (integrate === undefined) throw new Error(`unknown algorithm ${algorithm}`)
  if (makeStore === undefined) throw new Error(`unknown store ${store}`)
  // FugueMax has a second, independent implementation to compare against.
  if (algorithm === 'fuguemax') return { integrate, store: makeStore, oracle: (doc) => fugueMaxTreeOrder(doc.allOps()) }
  return { integrate, store: makeStore }
}
