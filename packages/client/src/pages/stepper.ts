/**
 * A position in a list of frames. Both demo pages compute every frame up
 * front, so "next" and "back" only move this position: going back needs no
 * undo in the CRDT, and replays are exact.
 */
export class Stepper {
  readonly count: number
  private at = 0

  constructor(count: number) {
    if (!Number.isInteger(count) || count < 1) throw new RangeError('a stepper needs at least one frame')
    this.count = count
  }

  get index(): number {
    return this.at
  }

  get atStart(): boolean {
    return this.at === 0
  }

  get atEnd(): boolean {
    return this.at === this.count - 1
  }

  /** Move to `index`, kept inside the list. */
  go(index: number): void {
    this.at = Math.max(0, Math.min(this.count - 1, Math.trunc(index) || 0))
  }

  /** One frame forward. Returns false at the end. */
  next(): boolean {
    if (this.atEnd) return false
    this.at++
    return true
  }

  /** One frame back. Returns false at the start. */
  back(): boolean {
    if (this.atStart) return false
    this.at--
    return true
  }

  toStart(): void {
    this.at = 0
  }

  toEnd(): void {
    this.at = this.count - 1
  }
}
