import { idKey } from '../id.ts'
import { continuesStretch } from '../run.ts'
import type { Id, Item } from '../types.ts'
import { assertStretch } from './types.ts'
import type { ItemStore, ItemStretch } from './types.ts'

export interface TreeStoreOptions {
  /** Most children per inner node and most runs per leaf. At least 4. Default 32. */
  readonly width?: number
  /** Most items in one run. At least 1. Default 64. */
  readonly maxRunLength?: number
}

/**
 * Consecutive items typed by one agent, kept as one object. Item k has ID
 * (agent, seq + k), Lamport `lamport + k` and the item before it as its left
 * origin (`originLeft` for k = 0). All items share `originRight` and the
 * deleted flag. `content` holds one code point per item, in order.
 */
export interface Run {
  readonly agent: string
  readonly seq: number
  readonly lamport: number
  readonly originLeft: Id | null
  readonly originRight: Id | null
  /**
   * False for an item whose content is not exactly one code point (or is half
   * a surrogate pair). Its content cannot be cut back into items, so it stays
   * a run of one.
   */
  readonly unit: boolean
  len: number
  content: string
  deleted: boolean
  leaf: Leaf
}

export interface Leaf {
  readonly leaf: true
  parent: Inner | null
  next: Leaf | null
  readonly runs: Run[]
}

/** `raw[i]` and `vis[i]` count all items and visible items below `children[i]`. */
export interface Inner {
  readonly leaf: false
  parent: Inner | null
  readonly children: TreeNode[]
  readonly raw: number[]
  readonly vis: number[]
}

export type TreeNode = Leaf | Inner

export interface TreeStats {
  readonly runs: number
  readonly leaves: number
  /** Levels from root to leaf. A tree that is one leaf has height 1. */
  readonly height: number
}

const isHighSurrogate = (unit: number): boolean => unit >= 0xd800 && unit <= 0xdbff

/** UTF-16 length of the code point that starts at `at`. Only for content made of whole code points. */
const unitSize = (content: string, at: number): number => (isHighSurrogate(content.charCodeAt(at)) ? 2 : 1)

/** True when `content` is exactly one code point and not a lone surrogate. */
const isOneCodePoint = (content: string): boolean => {
  if (content.length === 1) {
    const unit = content.charCodeAt(0)
    return unit < 0xd800 || unit > 0xdfff
  }
  return content.length === 2 && content.codePointAt(0)! > 0xffff
}

/** UTF-16 offset of item `k` in the content of a run of `len` items. */
const offsetOf = (content: string, len: number, k: number): number => {
  // No surrogate pairs in the run: one UTF-16 unit per item.
  if (content.length === len) return k
  let at = 0
  for (; k > 0; k--) at += unitSize(content, at)
  return at
}

let piece = 0

/**
 * Make the engine keep `content` as one piece of memory.
 *
 * A text that grows by one character at a time is held by V8 as a chain, one
 * small object for every character added, until something reads a character
 * out of it. A run of typed text is never read that way while it is only
 * added to, so a typed document held those chains: 7.10 MB for the
 * automerge-paper trace where the text in one piece takes 6.04 (measured in
 * docs/BENCHMARKS.md). Reading one character from the middle makes it one
 * piece. The read goes into `piece` so that it is not dropped as unused.
 * This changes memory only, never what the store answers.
 */
const inOnePiece = (content: string): void => {
  piece = (piece ^ content.charCodeAt(content.length >> 1)) & 0xffff
}

const makeItem = (run: Run, k: number, content: string): Item => ({
  id: { agent: run.agent, seq: run.seq + k },
  content,
  originLeft: k === 0 ? run.originLeft : { agent: run.agent, seq: run.seq + k - 1 },
  originRight: run.originRight,
  lamport: run.lamport + k,
  deleted: run.deleted,
})

const itemAt = (run: Run, k: number): Item => {
  if (run.len === 1) return makeItem(run, 0, run.content)
  const at = offsetOf(run.content, run.len, k)
  return makeItem(run, k, run.content.slice(at, at + unitSize(run.content, at)))
}

/**
 * Finds the run that holds an ID. Per agent, runs are filed by the chunk of
 * `span` seqs their first item falls in. A run is at most `span` items long,
 * so the run that holds a seq starts in that seq's chunk or the one before:
 * a lookup reads at most two short lists, whatever the document size.
 */
class RunIndex {
  private readonly span: number
  private readonly agents = new Map<string, Array<Run[] | undefined>>()

  constructor(span: number) {
    this.span = span
  }

  find(id: Id): Run | undefined {
    const chunks = this.agents.get(id.agent)
    if (chunks === undefined || !Number.isInteger(id.seq)) return undefined
    const c = Math.floor(id.seq / this.span)
    const list = chunks[c]
    let run: Run | undefined
    if (list !== undefined) {
      // Last run in the chunk that starts at or before the seq.
      let lo = 0
      let hi = list.length
      while (lo < hi) {
        const mid = (lo + hi) >> 1
        if (list[mid]!.seq <= id.seq) lo = mid + 1
        else hi = mid
      }
      run = list[lo - 1]
    }
    if (run === undefined) run = chunks[c - 1]?.at(-1)
    return run !== undefined && id.seq < run.seq + run.len ? run : undefined
  }

  /** True when an item of `agent` with a seq from `seq` up to `seq + len - 1` is held. */
  holdsAny(agent: string, seq: number, len: number): boolean {
    const chunks = this.agents.get(agent)
    if (chunks === undefined) return false
    if (this.find({ agent, seq }) !== undefined) return true
    // No run holds `seq` itself. So a run that holds a later seq of the range starts inside the range.
    const end = seq + len
    for (let c = Math.floor(seq / this.span); c <= Math.floor((end - 1) / this.span); c++) {
      const list = chunks[c]
      if (list === undefined) continue
      for (const run of list) if (run.seq >= seq && run.seq < end) return true
    }
    return false
  }

  add(run: Run): void {
    let chunks = this.agents.get(run.agent)
    if (chunks === undefined) this.agents.set(run.agent, (chunks = []))
    const list = (chunks[Math.floor(run.seq / this.span)] ??= [])
    let i = list.length
    while (i > 0 && list[i - 1]!.seq > run.seq) i--
    list.splice(i, 0, run)
  }

  remove(run: Run): void {
    const list = this.agents.get(run.agent)![Math.floor(run.seq / this.span)]!
    list.splice(list.indexOf(run), 1)
  }
}

/**
 * B-tree storage. Leaves hold runs of items, inner nodes hold two counts per
 * child (all items, visible items), so a position is found by walking down
 * and an ID's position by walking up from its leaf. Tombstones are never
 * removed, so nodes only ever split.
 *
 * Returned items are copies built from the run: change an item only through
 * `markDeleted`.
 */
export class TreeStore implements ItemStore {
  private readonly width: number
  private readonly maxRun: number
  private readonly index: RunIndex
  private readonly first: Leaf = { leaf: true, parent: null, next: null, runs: [] }
  /** The leaf at the end of the chain, where `append` puts its runs. */
  private last: Leaf = this.first
  private root: TreeNode = this.first
  private rawTotal = 0
  private visTotal = 0

  constructor(options: TreeStoreOptions = {}) {
    const width = options.width ?? 32
    const maxRun = options.maxRunLength ?? 64
    // A node may hold two entries too many before it is split, and both halves must then fit.
    if (!Number.isInteger(width) || width < 4) throw new RangeError(`width ${width} must be an integer of at least 4`)
    if (!Number.isInteger(maxRun) || maxRun < 1) throw new RangeError(`maxRunLength ${maxRun} must be a positive integer`)
    this.width = width
    this.maxRun = maxRun
    this.index = new RunIndex(maxRun)
  }

  get size(): number {
    return this.rawTotal
  }

  get visibleLength(): number {
    return this.visTotal
  }

  get(rawIndex: number): Item {
    if (!Number.isInteger(rawIndex) || rawIndex < 0 || rawIndex >= this.rawTotal) {
      throw new RangeError(`raw index ${rawIndex} out of range`)
    }
    let node = this.root
    let n = rawIndex
    while (!node.leaf) {
      let i = 0
      while (n >= node.raw[i]!) n -= node.raw[i++]!
      node = node.children[i]!
    }
    for (const run of node.runs) {
      if (n < run.len) return itemAt(run, n)
      n -= run.len
    }
    throw new Error('tree store counts do not match its runs')
  }

  byId(id: Id): Item | undefined {
    const run = this.index.find(id)
    return run === undefined ? undefined : itemAt(run, id.seq - run.seq)
  }

  indexOfId(id: Id): number {
    const run = this.index.find(id)
    if (run === undefined) return -1
    let at = id.seq - run.seq
    for (const other of run.leaf.runs) {
      if (other === run) break
      at += other.len
    }
    let child: TreeNode = run.leaf
    for (let parent = child.parent; parent !== null; parent = parent.parent) {
      const stop = parent.children.indexOf(child)
      for (let i = 0; i < stop; i++) at += parent.raw[i]!
      child = parent
    }
    return at
  }

  rawIndexOfVisible(pos: number): number {
    if (!Number.isInteger(pos) || pos < 0 || pos >= this.visTotal) {
      throw new RangeError(`visible position ${pos} out of range`)
    }
    let node = this.root
    let raw = 0
    while (!node.leaf) {
      let i = 0
      while (pos >= node.vis[i]!) {
        pos -= node.vis[i]!
        raw += node.raw[i++]!
      }
      node = node.children[i]!
    }
    for (const run of node.runs) {
      if (!run.deleted) {
        if (pos < run.len) return raw + pos
        pos -= run.len
      }
      raw += run.len
    }
    throw new Error('tree store counts do not match its runs')
  }

  visibleIndexOfRaw(rawIndex: number): number {
    if (!Number.isInteger(rawIndex) || rawIndex < 0 || rawIndex > this.rawTotal) {
      throw new RangeError(`raw index ${rawIndex} out of range`)
    }
    let node = this.root
    let n = rawIndex
    let visible = 0
    while (!node.leaf) {
      let i = 0
      while (n > node.raw[i]!) {
        n -= node.raw[i]!
        visible += node.vis[i++]!
      }
      node = node.children[i]!
    }
    for (const run of node.runs) {
      if (n <= 0) break
      if (!run.deleted) visible += Math.min(n, run.len)
      n -= run.len
    }
    return visible
  }

  insertAt(rawIndex: number, item: Item): void {
    if (!Number.isInteger(rawIndex) || rawIndex < 0 || rawIndex > this.rawTotal) {
      throw new RangeError(`raw index ${rawIndex} out of range`)
    }
    if (this.index.find(item.id) !== undefined) throw new Error(`duplicate item ${idKey(item.id)}`)
    // Walk to the leaf that holds the item before the gap (not the one after
    // it), so that typing reaches the run it may extend.
    let node = this.root
    let n = rawIndex
    while (!node.leaf) {
      let i = 0
      while (n > node.raw[i]!) n -= node.raw[i++]!
      node = node.children[i]!
    }
    const runs = node.runs
    let j = 0
    while (j < runs.length - 1 && n > runs[j]!.len) n -= runs[j++]!.len
    // Now `n` items of runs[j] lie before the gap.
    const before = runs[j]
    const fresh: Run = {
      agent: item.id.agent,
      seq: item.id.seq,
      lamport: item.lamport,
      originLeft: item.originLeft,
      originRight: item.originRight,
      unit: isOneCodePoint(item.content),
      len: 1,
      content: item.content,
      deleted: item.deleted,
      leaf: node,
    }
    if (before === undefined || n === 0) {
      this.place(node, j, fresh)
    } else if (n < before.len) {
      this.place(node, j + 1, fresh)
      this.place(node, j + 2, this.cut(before, n))
    } else if (this.canJoin(before, fresh)) {
      before.len++
      before.content += fresh.content
      if ((before.len & 15) === 0) inOnePiece(before.content)
    } else {
      this.place(node, j + 1, fresh)
    }
    this.rawTotal++
    if (!item.deleted) this.visTotal++
    this.addCounts(node, 1, item.deleted ? 0 : 1)
    if (runs.length > this.width) this.splitLeaf(node)
  }

  /**
   * A stretch goes in as runs of up to `maxRunLength` items, with no walk
   * down the tree and no item made: the last leaf takes them. A document of
   * 1,000,000 characters loads from its snapshot several times faster this
   * way than item by item (docs/BENCHMARKS.md, "Measured: a load by runs").
   */
  append(stretch: ItemStretch): void {
    assertStretch(stretch)
    const { agent, seq, len, content, deleted } = stretch
    if (this.index.holdsAny(agent, seq, len)) throw new Error(`duplicate item in ${agent}:${seq} to ${seq + len - 1}`)
    // No surrogate pairs: one UTF-16 unit per item, so a run is cut out by its item numbers.
    const plain = content.length === len
    let at = 0
    for (let k = 0; k < len; k += this.maxRun) {
      const n = Math.min(this.maxRun, len - k)
      let to = at + n
      if (!plain) {
        to = at
        for (let i = 0; i < n; i++) to += unitSize(content, to)
      }
      const leaf = this.last
      const run: Run = {
        agent,
        seq: seq + k,
        lamport: stretch.lamport + k,
        originLeft: k === 0 ? stretch.originLeft : { agent, seq: seq + k - 1 },
        originRight: stretch.originRight,
        unit: true,
        len: n,
        content: content.slice(at, to),
        deleted,
        leaf,
      }
      at = to
      this.place(leaf, leaf.runs.length, run)
      this.rawTotal += n
      if (!deleted) this.visTotal += n
      this.addCounts(leaf, n, deleted ? 0 : n)
      if (leaf.runs.length > this.width) this.splitLeaf(leaf)
    }
  }

  markDeleted(id: Id): boolean {
    const run = this.index.find(id)
    if (run === undefined) throw new Error(`unknown item ${idKey(id)}`)
    if (run.deleted) return false
    const leaf = run.leaf
    const runs = leaf.runs
    let j = runs.indexOf(run)
    // Cut the item out of its run: the deleted flag is per run.
    let dead = run
    if (id.seq > run.seq) {
      dead = this.cut(run, id.seq - run.seq)
      this.place(leaf, ++j, dead)
    }
    if (dead.len > 1) this.place(leaf, j + 1, this.cut(dead, 1))
    dead.deleted = true
    // Tombstones that were typed as one run join again, for example after
    // backspacing over a word. Only inside one leaf, so no node ever empties.
    const left = runs[j - 1]
    if (left !== undefined && this.canJoin(left, dead)) {
      this.join(left, dead, j--)
      dead = left
    }
    const right = runs[j + 1]
    if (right !== undefined && this.canJoin(dead, right)) this.join(dead, right, j + 1)
    this.visTotal--
    this.addCounts(leaf, 0, -1)
    if (runs.length > this.width) this.splitLeaf(leaf)
    return true
  }

  /** One string per run that is not deleted, joined once: the text of a long document without one object per character. */
  text(): string {
    const parts: string[] = []
    for (let leaf: Leaf | null = this.first; leaf !== null; leaf = leaf.next) {
      for (const run of leaf.runs) if (!run.deleted) parts.push(run.content)
    }
    return parts.join('')
  }

  *items(): IterableIterator<Item> {
    for (let leaf: Leaf | null = this.first; leaf !== null; leaf = leaf.next) {
      for (const run of leaf.runs) {
        if (run.len === 1) {
          yield makeItem(run, 0, run.content)
          continue
        }
        let at = 0
        for (let k = 0; k < run.len; k++) {
          const end = at + unitSize(run.content, at)
          yield makeItem(run, k, run.content.slice(at, end))
          at = end
        }
      }
    }
  }

  /** Shape of the tree, for tests and benchmarks. Walks every leaf. */
  stats(): TreeStats {
    let runs = 0
    let leaves = 0
    for (let leaf: Leaf | null = this.first; leaf !== null; leaf = leaf.next) {
      leaves++
      runs += leaf.runs.length
    }
    let height = 1
    for (let node = this.root; !node.leaf; node = node.children[0]!) height++
    return { runs, leaves, height }
  }

  /**
   * True when `b` continues `a`: one run holding both would give back exactly
   * the same items, field by field, as the two runs do. This is the only rule
   * under which runs grow or join. What was typed in one go is decided by
   * `continuesStretch`, the rule the snapshot and the op runs share. The rest
   * is about how this store keeps items.
   */
  protected canJoin(a: Run, b: Run): boolean {
    return (
      a.unit &&
      b.unit &&
      a.deleted === b.deleted &&
      a.len + b.len <= this.maxRun &&
      continuesStretch(a, a.len, b.agent, b.seq, b.lamport, b.originLeft, b.originRight)
    )
  }

  /** Add to the counts of every ancestor of a leaf. */
  protected addCounts(leaf: Leaf, raw: number, vis: number): void {
    let child: TreeNode = leaf
    for (let parent = leaf.parent; parent !== null; parent = parent.parent) {
      const i = parent.children.indexOf(child)
      parent.raw[i] = parent.raw[i]! + raw
      parent.vis[i] = parent.vis[i]! + vis
      child = parent
    }
  }

  protected splitInner(node: Inner): void {
    const mid = node.children.length >> 1
    const right: Inner = {
      leaf: false,
      parent: node.parent,
      children: node.children.splice(mid),
      raw: node.raw.splice(mid),
      vis: node.vis.splice(mid),
    }
    let raw = 0
    let vis = 0
    for (let i = 0; i < right.children.length; i++) {
      right.children[i]!.parent = right
      raw += right.raw[i]!
      vis += right.vis[i]!
    }
    this.adopt(node, right, raw, vis)
  }

  /**
   * Link `right`, just split off `left` and holding `raw` items (`vis`
   * visible), as the next sibling of `left`. Splits the parent when it is
   * full, and grows a new root when `left` was the root.
   */
  protected adopt(left: TreeNode, right: TreeNode, raw: number, vis: number): void {
    const parent = left.parent
    if (parent === null) {
      const root: Inner = {
        leaf: false,
        parent: null,
        children: [left, right],
        raw: [this.rawTotal - raw, raw],
        vis: [this.visTotal - vis, vis],
      }
      left.parent = right.parent = root
      this.root = root
      return
    }
    const i = parent.children.indexOf(left)
    parent.raw[i] = parent.raw[i]! - raw
    parent.vis[i] = parent.vis[i]! - vis
    parent.children.splice(i + 1, 0, right)
    parent.raw.splice(i + 1, 0, raw)
    parent.vis.splice(i + 1, 0, vis)
    if (parent.children.length > this.width) this.splitInner(parent)
  }

  private splitLeaf(leaf: Leaf): void {
    const right: Leaf = { leaf: true, parent: leaf.parent, next: leaf.next, runs: leaf.runs.splice(leaf.runs.length >> 1) }
    leaf.next = right
    if (leaf === this.last) this.last = right
    let raw = 0
    let vis = 0
    for (const run of right.runs) {
      run.leaf = right
      raw += run.len
      if (!run.deleted) vis += run.len
    }
    this.adopt(leaf, right, raw, vis)
  }

  private place(leaf: Leaf, at: number, run: Run): void {
    leaf.runs.splice(at, 0, run)
    this.index.add(run)
  }

  /** Shorten a run to its first `k` items and return the rest as a new run, not yet placed. */
  private cut(run: Run, k: number): Run {
    const at = offsetOf(run.content, run.len, k)
    const rest: Run = {
      agent: run.agent,
      seq: run.seq + k,
      lamport: run.lamport + k,
      originLeft: { agent: run.agent, seq: run.seq + k - 1 },
      originRight: run.originRight,
      unit: true,
      len: run.len - k,
      content: run.content.slice(at),
      deleted: run.deleted,
      leaf: run.leaf,
    }
    run.len = k
    run.content = run.content.slice(0, at)
    return rest
  }

  /** Append run `b`, found at `runs[at]` of the same leaf, to the run before it. */
  private join(a: Run, b: Run, at: number): void {
    a.len += b.len
    a.content += b.content
    inOnePiece(a.content)
    a.leaf.runs.splice(at, 1)
    this.index.remove(b)
  }

  /**
   * Check every structural rule and throw on the first one broken. For tests:
   * a wrong count or parent link can sit unnoticed until a later lookup.
   */
  checkInvariants(): void {
    const fail = (what: string): never => {
      throw new Error(`tree store invariant broken: ${what}`)
    }
    const leaves: Leaf[] = []
    let leafDepth = -1
    const walk = (node: TreeNode, depth: number): [raw: number, vis: number] => {
      let raw = 0
      let vis = 0
      if (node.leaf) {
        if (leafDepth === -1) leafDepth = depth
        if (depth !== leafDepth) fail('leaves at different depths')
        if (node.runs.length > this.width) fail('leaf over width')
        if (node.runs.length === 0 && node !== this.root) fail('empty leaf')
        for (const run of node.runs) {
          if (run.leaf !== node) fail(`run ${run.agent}:${run.seq} points at another leaf`)
          if (run.len < 1 || run.len > this.maxRun) fail(`run ${run.agent}:${run.seq} has length ${run.len}`)
          if (!run.unit && run.len !== 1) fail(`run ${run.agent}:${run.seq} cannot be cut into items`)
          if (run.unit && offsetOf(run.content, run.len, run.len) !== run.content.length) {
            fail(`run ${run.agent}:${run.seq} content does not hold ${run.len} code points`)
          }
          for (const seq of [run.seq, run.seq + run.len - 1]) {
            if (this.index.find({ agent: run.agent, seq }) !== run) fail(`index misses ${run.agent}:${seq}`)
          }
          raw += run.len
          if (!run.deleted) vis += run.len
        }
        leaves.push(node)
        return [raw, vis]
      }
      if (node.children.length > this.width || node.children.length < 2) fail('inner node child count')
      if (node.raw.length !== node.children.length || node.vis.length !== node.children.length) fail('count arrays out of step')
      node.children.forEach((child, i) => {
        if (child.parent !== node) fail('child points at another parent')
        const [r, v] = walk(child, depth + 1)
        if (r !== node.raw[i] || v !== node.vis[i]) fail(`counts ${node.raw[i]}/${node.vis[i]} for a child holding ${r}/${v}`)
        raw += r
        vis += v
      })
      return [raw, vis]
    }
    if (this.root.parent !== null) fail('root has a parent')
    const [raw, vis] = walk(this.root, 0)
    if (raw !== this.rawTotal || vis !== this.visTotal) fail('totals do not match the runs')
    let leaf: Leaf | null = this.first
    for (const expected of leaves) {
      if (leaf !== expected) fail('leaf chain out of order')
      leaf = leaf!.next
    }
    if (leaf !== null) fail('leaf chain too long')
    if (this.last !== leaves.at(-1)) fail('the last leaf is not the end of the chain')
  }
}
