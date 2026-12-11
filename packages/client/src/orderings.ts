import { fugueMaxIntegrate, rgaIntegrate } from '@dipper/core'
import type { Integrate } from '@dipper/core'

export interface Ordering {
  /** The name used in URLs and on the wire (`Doc.algorithm`). */
  readonly id: string
  readonly label: string
  readonly integrate: Integrate
}

/** The orderings a page can run. The first is the default, as in the core library. */
export const orderings: readonly Ordering[] = [
  { id: fugueMaxIntegrate.algorithm, label: 'FugueMax', integrate: fugueMaxIntegrate },
  { id: rgaIntegrate.algorithm, label: 'RGA', integrate: rgaIntegrate },
]

export const defaultOrdering: Ordering = orderings[0]!

export const orderingById = (id: string): Ordering | undefined => orderings.find((o) => o.id === id)
