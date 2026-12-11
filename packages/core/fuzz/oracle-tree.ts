import { idKey } from '../src/id.ts'
import type { Id, Op } from '../src/types.ts'

// FugueMax in tree form: Algorithm 1 of "The Art of the Fugue" (Weidner and
// Kleppmann, arXiv 2305.00583v3) with the change of Definition 6. This is the
// form the paper proves correct: Theorem 1 (strong list specification) and
// Theorem 9 (maximal non-interleaving). It is slow and simple on purpose: it
// is the reference the fast list form is compared against.

interface Node {
  readonly id: Id | null
  readonly parent: Node | null
  /** Right children remember their right origin (Definition 6, change 1). null is the end of the list. */
  readonly rightOrigin: Node | null
  readonly left: Node[]
  readonly right: Node[]
}

/** Lexicographic order on (agent, seq), the paper's "<" on IDs. */
const idLess = (a: Id, b: Id): boolean => a.agent < b.agent || (a.agent === b.agent && a.seq < b.seq)

const isDescendant = (node: Node, ancestor: Node): boolean => {
  for (let n = node.parent; n !== null; n = n.parent) if (n === ancestor) return true
  return false
}

/** Lines 14 to 20: left children, the node, right children. Tombstones are kept. */
const traverse = (node: Node, out: Node[]): Node[] => {
  for (const child of node.left) traverse(child, out)
  if (node.id !== null) out.push(node)
  for (const child of node.right) traverse(child, out)
  return out
}

/**
 * Build the tree from insert ops given in a causal order and return the IDs
 * in list order, tombstones included. Deletes never change the order.
 */
export const fugueMaxTreeOrder = (ops: Iterable<Op>): Id[] => {
  const root: Node = { id: null, parent: null, rightOrigin: null, left: [], right: [] }
  const nodes = new Map<string, Node>()
  const nodeOf = (id: Id): Node => {
    const node = nodes.get(idKey(id))
    if (node === undefined) throw new Error(`oracle: unknown ${idKey(id)}`)
    return node
  }

  for (const op of ops) {
    if (op.kind !== 'ins') continue
    const leftOrigin = op.originLeft === null ? root : nodeOf(op.originLeft)
    const rightOrigin = op.originRight === null ? null : nodeOf(op.originRight)

    // Lines 25 to 28. The sender made the node a right child of leftOrigin
    // when leftOrigin had no right children, else a left child of rightOrigin.
    // The paper sends that choice in the message. Our ops carry the two
    // origins instead, and the choice is recovered from them: the origins
    // were neighbours at the sender, so if leftOrigin had right children then
    // rightOrigin is one of its descendants (proof of Theorem 1), and if it
    // had none then its only descendants come before it, so rightOrigin is
    // not one. Ancestry never changes once a node exists, so the receiver
    // sees the same answer the sender did.
    if (rightOrigin !== null && isDescendant(rightOrigin, leftOrigin)) {
      const node: Node = { id: op.id, parent: rightOrigin, rightOrigin: null, left: [], right: [] }
      // Line 36: left siblings in ID order.
      let i = 0
      while (i < rightOrigin.left.length && !idLess(op.id, rightOrigin.left[i]!.id!)) i++
      rightOrigin.left.splice(i, 0, node)
      nodes.set(idKey(op.id), node)
    } else {
      const node: Node = { id: op.id, parent: leftOrigin, rightOrigin, left: [], right: [] }
      // Definition 6, change 2: right siblings in reverse order of their right
      // origins (the end of the list counts as the last position), ties in ID order.
      const position = new Map<Node, number>()
      traverse(root, []).forEach((n, index) => position.set(n, index))
      const at = (n: Node | null): number => (n === null ? Infinity : position.get(n)!)
      const sibs = leftOrigin.right
      let i = 0
      while (i < sibs.length) {
        const sib = sibs[i]!
        if (at(rightOrigin) > at(sib.rightOrigin)) break
        if (rightOrigin === sib.rightOrigin && idLess(op.id, sib.id!)) break
        i++
      }
      sibs.splice(i, 0, node)
      nodes.set(idKey(op.id), node)
    }
  }
  return traverse(root, []).map((n) => n.id!)
}
