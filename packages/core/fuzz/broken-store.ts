import { TreeStore } from '../src/store/tree.ts'
import type { Inner, Leaf, Run, TreeStoreOptions } from '../src/store/tree.ts'

// Tree stores with a planted bug. They exist to prove that the checked store
// in the fuzzer can catch a tree bug: each one must fail within a few seeds.
// Never use them in a document.

/**
 * Bug: a typed character joins the run before it even when its right origin
 * differs. The run keeps one right origin for all its items, so the item
 * comes back with the wrong one.
 */
class JoinsAcrossRightOrigins extends TreeStore {
  protected override canJoin(a: Run, b: Run): boolean {
    return super.canJoin(a, { ...b, originRight: a.originRight })
  }
}

/**
 * Bug: a delete lowers the visible count in the leaf's parent only, not in
 * the nodes above it. Visible positions go wrong once the tree is three
 * levels deep.
 */
class StaleVisibleCounts extends TreeStore {
  protected override addCounts(leaf: Leaf, raw: number, vis: number): void {
    if (vis >= 0) return super.addCounts(leaf, raw, vis)
    const parent = leaf.parent
    if (parent === null) return
    const i = parent.children.indexOf(leaf)
    parent.vis[i] = parent.vis[i]! + vis
  }
}

/**
 * Bug: when an inner node splits, its new sibling is entered in the parent
 * with the raw count as its visible count. Only reachable when an inner node
 * overflows, which takes more leaves than the node width.
 */
class MiscountsInnerSplit extends TreeStore {
  protected override splitInner(node: Inner): void {
    const mid = node.children.length >> 1
    const right: Inner = {
      leaf: false,
      parent: node.parent,
      children: node.children.splice(mid),
      raw: node.raw.splice(mid),
      vis: node.vis.splice(mid),
    }
    let raw = 0
    for (let i = 0; i < right.children.length; i++) {
      right.children[i]!.parent = right
      raw += right.raw[i]!
    }
    this.adopt(node, right, raw, raw)
  }
}

export const brokenTrees: Record<string, (options: TreeStoreOptions) => TreeStore> = {
  'broken-tree-join': (options) => new JoinsAcrossRightOrigins(options),
  'broken-tree-counts': (options) => new StaleVisibleCounts(options),
  'broken-tree-inner-split': (options) => new MiscountsInnerSplit(options),
}
