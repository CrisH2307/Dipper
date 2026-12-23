// Run by whole-numbers.test.ts in a Node of its own, with --allow-natives-syntax.
// Prints, as JSON, how many numbers in ops the engine holds as boxed numbers
// where a small whole number would do. `%IsSmi` is an engine test function,
// reached through `new Function` so that this file stays plain TypeScript.
import { Doc, PROTOCOL_VERSION, decode, encode, opsOfRun, packOps, runLength, splitRun } from '../../src/index.ts'
import type { Op } from '../../src/index.ts'

const isSmall = new Function('x', 'return %IsSmi(x)') as (x: unknown) => boolean

const boxed: Record<string, number> = {}
const look = (where: string, ops: Iterable<Op>): void => {
  const note = (field: string, value: number): void => {
    if (!isSmall(value)) boxed[`${where}: ${field}`] = (boxed[`${where}: ${field}`] ?? 0) + 1
  }
  for (const op of ops) {
    note('id.seq', op.id.seq)
    note('lamport', op.lamport)
    note('pos', op.pos)
    for (const parent of op.parents) note('parent.seq', parent.seq)
    if (op.kind === 'del') note('target.seq', op.target.seq)
    else {
      if (op.originLeft !== null) note('originLeft.seq', op.originLeft.seq)
      if (op.originRight !== null) note('originRight.seq', op.originRight.seq)
    }
  }
}

const ann = new Doc('ann')
const made: Op[] = []
for (let n = 0; n < 300; n++) made.push(...ann.insert(n, 'x'))
// Backspace, the Delete key, a selection, and typing in the middle.
for (let n = 0; n < 50; n++) made.push(...ann.delete(ann.length - 1))
for (let n = 0; n < 50; n++) made.push(...ann.delete(10))
made.push(...ann.delete(20, 30))
for (let n = 0; n < 50; n++) made.push(...ann.insert(5 + n, 'y'))

look('made by insert and delete', made)
look('allOps', ann.allOps())
const runs = packOps(made)
for (const run of runs) {
  look('opsOfRun', opsOfRun(run))
  for (let k = 1; k < runLength(run); k += 7) for (const part of splitRun(run, k)) look('opsOfRun after splitRun', opsOfRun(part))
}
const frame = decode(encode({ v: PROTOCOL_VERSION, algorithm: 'fuguemax', t: 'ops', ops: made }))
if (frame.t !== 'ops') throw new Error('not an ops frame')
look('after the wire', frame.ops)
const bob = new Doc('bob')
bob.applyAll(frame.ops)
look('allOps of a document that took the ops in', bob.allOps())
look('runsSince, a run cut', [...bob.runsSince({ ann: 7 })].flatMap((run) => [...opsOfRun(run)]))
look('after JSON', JSON.parse(JSON.stringify(bob.allOps())) as Op[])
if (bob.text() !== ann.text()) throw new Error('the two documents differ')

console.log(JSON.stringify({ ops: made.length, runs: runs.length, boxed }))
