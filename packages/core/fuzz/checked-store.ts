import { idEquals } from '../src/id.ts'
import { LinearStore } from '../src/store/linear.ts'
import type { ItemStore, ItemStretch } from '../src/store/types.ts'
import type { Id, Item } from '../src/types.ts'

/** Thrown when the store under test and the oracle disagree. */
export class StoreMismatch extends Error {
  override readonly name = 'StoreMismatch'
}

type Outcome<T> = { readonly threw: false; readonly value: T } | { readonly threw: true; readonly error: unknown }

const attempt = <T>(call: () => T): Outcome<T> => {
  try {
    return { threw: false, value: call() }
  } catch (error) {
    return { threw: true, error }
  }
}

const show = (value: unknown): string => (value === undefined ? 'undefined' : JSON.stringify(value))

const describe = <T>(outcome: Outcome<T>): string =>
  outcome.threw ? `threw ${outcome.error instanceof Error ? `${outcome.error.name}: ${outcome.error.message}` : show(outcome.error)}` : `returned ${show(outcome.value)}`

export const sameItem = (a: Item, b: Item): boolean =>
  idEquals(a.id, b.id) &&
  a.content === b.content &&
  idEquals(a.originLeft, b.originLeft) &&
  idEquals(a.originRight, b.originRight) &&
  a.lamport === b.lamport &&
  a.deleted === b.deleted

const sameOptionalItem = (a: Item | undefined, b: Item | undefined): boolean =>
  a === undefined || b === undefined ? a === b : sameItem(a, b)

/**
 * Runs two stores side by side: the store under test and an oracle, by
 * default the linear array. Every call goes to both, and the first call whose
 * results differ (a return value, or one throwing where the other does not)
 * throws `StoreMismatch`. The caller gets the answers of the store under
 * test, so a document on a checked store really runs on that store.
 *
 * `items()` compares the two full sequences field by field, which is what
 * the fuzzer reads at the end of every run.
 */
export class CheckedStore implements ItemStore {
  private readonly subject: ItemStore
  private readonly oracle: ItemStore

  constructor(subject: ItemStore, oracle: ItemStore = new LinearStore()) {
    this.subject = subject
    this.oracle = oracle
  }

  get size(): number {
    return this.same('size', (s) => s.size)
  }

  get visibleLength(): number {
    return this.same('visibleLength', (s) => s.visibleLength)
  }

  get(rawIndex: number): Item {
    return this.same(`get(${rawIndex})`, (s) => s.get(rawIndex), sameItem)
  }

  byId(id: Id): Item | undefined {
    return this.same(`byId(${show(id)})`, (s) => s.byId(id), sameOptionalItem)
  }

  indexOfId(id: Id): number {
    return this.same(`indexOfId(${show(id)})`, (s) => s.indexOfId(id))
  }

  rawIndexOfVisible(pos: number): number {
    return this.same(`rawIndexOfVisible(${pos})`, (s) => s.rawIndexOfVisible(pos))
  }

  visibleIndexOfRaw(rawIndex: number): number {
    return this.same(`visibleIndexOfRaw(${rawIndex})`, (s) => s.visibleIndexOfRaw(rawIndex))
  }

  insertAt(rawIndex: number, item: Item): void {
    // Each store gets its own copy: the linear store keeps the object it is
    // given and flips its deleted flag, which the other store must not see.
    this.same(`insertAt(${rawIndex}, ${show(item)})`, (s) => s.insertAt(rawIndex, { ...item }))
    this.counts()
  }

  append(stretch: ItemStretch): void {
    this.same(`append(${show(stretch)})`, (s) => s.append(stretch))
    this.counts()
  }

  markDeleted(id: Id): boolean {
    const changed = this.same(`markDeleted(${show(id)})`, (s) => s.markDeleted(id))
    this.counts()
    return changed
  }

  text(): string {
    const actual = this.subject.text()
    const expected = this.oracle.text()
    if (actual !== expected) throw new StoreMismatch(`checked store: text() holds ${actual.length} units, the oracle ${expected.length}, and they differ`)
    return actual
  }

  items(): Item[] {
    const expected = [...this.oracle.items()]
    const actual = [...this.subject.items()]
    for (let i = 0; i < Math.max(actual.length, expected.length); i++) {
      const a = actual[i]
      const e = expected[i]
      if (a === undefined || e === undefined || !sameItem(a, e)) {
        throw new StoreMismatch(`checked store: item ${i} of ${actual.length} is ${show(a)}, the oracle has ${show(e)} at ${i} of ${expected.length}`)
      }
    }
    this.counts()
    return actual
  }

  /**
   * Compare everything that can be asked about the current state: both item
   * sequences and every lookup for every item. Costs O(n) calls on each
   * store, so it is for tests, not for every step of a run.
   */
  verify(): void {
    const all = this.items()
    let visible = 0
    all.forEach((item, i) => {
      this.get(i)
      this.byId(item.id)
      this.indexOfId(item.id)
      this.visibleIndexOfRaw(i)
      if (!item.deleted) this.rawIndexOfVisible(visible++)
    })
    this.visibleIndexOfRaw(all.length)
  }

  private counts(): void {
    void this.size
    void this.visibleLength
  }

  private same<T>(what: string, call: (store: ItemStore) => T, equal: (a: T, b: T) => boolean = Object.is): T {
    const expected = attempt(() => call(this.oracle))
    const actual = attempt(() => call(this.subject))
    const agree =
      actual.threw || expected.threw
        ? actual.threw && expected.threw && describe(actual) === describe(expected)
        : equal(actual.value, expected.value)
    if (!agree) throw new StoreMismatch(`checked store: ${what} ${describe(actual)}, the oracle ${describe(expected)}`)
    if (actual.threw) throw actual.error
    return actual.value
  }
}
