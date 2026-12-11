import { fugueMaxIntegrate } from '../src/integrate/fuguemax.ts'
import { rgaIntegrate } from '../src/integrate/rga.ts'
import type { Integrate } from '../src/integrate/types.ts'
import type { CheckOptions } from '../src/sim/fuzz.ts'
import { LinearStore } from '../src/store/linear.ts'
import { TreeStore } from '../src/store/tree.ts'
import type { TreeStoreOptions } from '../src/store/tree.ts'
import type { ItemStore } from '../src/store/types.ts'
import { brokenIntegrates } from './broken.ts'
import { brokenTrees } from './broken-store.ts'
import { CheckedStore } from './checked-store.ts'
import { fugueMaxTreeOrder } from './oracle-tree.ts'

/** The real orderings. The fuzzer runs every seed once for each. */
export const orderings = ['rga', 'fuguemax']

/**
 * Tree shape for fuzzing. A run has 40 to 80 edits, so under the default
 * width of 32 the tree would stay one or two levels deep and no inner node
 * would ever split: the gate would pass without testing the tree. With 4
 * entries per node and 4 items per run, nodes split at every level and runs
 * hit their length limit all the time.
 */
export const FUZZ_TREE: TreeStoreOptions = { width: 4, maxRunLength: 4 }

/**
 * Stores by command line name. `checked` is the gate: the tree does the work
 * and every answer is compared with the linear store.
 */
export const stores: Record<string, () => ItemStore> = {
  linear: () => new LinearStore(),
  tree: () => new TreeStore(FUZZ_TREE),
  checked: () => new CheckedStore(new TreeStore(FUZZ_TREE)),
  ...Object.fromEntries(Object.entries(brokenTrees).map(([name, make]) => [name, () => new CheckedStore(make(FUZZ_TREE))])),
}

/** Map command line names to document options. New orderings and stores register here. */
export const configFor = (algorithm: string, store: string): CheckOptions => {
  const integrates: Record<string, Integrate> = { rga: rgaIntegrate, fuguemax: fugueMaxIntegrate, ...brokenIntegrates }
  const integrate = integrates[algorithm]
  const makeStore = stores[store]
  if (integrate === undefined) throw new Error(`unknown algorithm ${algorithm}`)
  if (makeStore === undefined) throw new Error(`unknown store ${store}`)
  // FugueMax has a second, independent implementation to compare against.
  if (algorithm === 'fuguemax') return { integrate, store: makeStore, oracle: (doc) => fugueMaxTreeOrder(doc.allOps()) }
  return { integrate, store: makeStore }
}
