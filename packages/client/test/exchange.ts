import { randInt } from '@dipper/core'
import type { Doc, Op } from '@dipper/core'

/**
 * Hand every waiting op of `from` to `to`: in random order, sometimes twice.
 * Ops that arrive early wait in the buffer of the document, so an editor may
 * lag the sender but never its own document: `expectInStep` checks that after
 * every single op.
 */
export const exchange = (
  rand: () => number,
  from: { outbox: Op[] },
  to: { readonly doc: Doc; expectInStep(note: string): void },
  note: string,
): void => {
  const ops = from.outbox
  from.outbox = []
  while (ops.length > 0) {
    const [op] = ops.splice(randInt(rand, ops.length), 1)
    to.doc.apply(op!)
    if (rand() < 0.1) to.doc.apply(op!)
    to.expectInStep(note)
  }
}
