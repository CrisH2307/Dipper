import type { DocOptions } from '../src/doc.ts'
import { rgaIntegrate } from '../src/integrate/rga.ts'
import { LinearStore } from '../src/store/linear.ts'

/** Map command line names to document options. New orderings and stores register here. */
export const configFor = (algorithm: string, store: string): DocOptions => {
  const integrates = { rga: rgaIntegrate } as const
  const stores = { linear: () => new LinearStore() } as const
  const integrate = integrates[algorithm as keyof typeof integrates]
  const makeStore = stores[store as keyof typeof stores]
  if (integrate === undefined) throw new Error(`unknown algorithm ${algorithm}`)
  if (makeStore === undefined) throw new Error(`unknown store ${store}`)
  return { integrate, store: makeStore }
}
