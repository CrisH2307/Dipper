import { describe, expect, it } from 'vitest'
import { Doc, PRESENCE_HEARTBEAT_MS, PRESENCE_TIMEOUT_MS, PresenceTable, isPresenceState, rgaIntegrate } from '../src/index.ts'
import type { PresenceState } from '../src/index.ts'

const at = (seq: number): PresenceState => ({ head: { agent: 'ann', seq }, anchor: { agent: 'ann', seq } })

describe('PresenceTable', () => {
  it('drops an entry after 30 s without a heartbeat', () => {
    const table = new PresenceTable()
    table.set('ann', at(0), 0)
    table.set('bob', at(1), 0)
    expect(table.expire(PRESENCE_TIMEOUT_MS - 1)).toEqual([])
    expect(table.all().map(([agent]) => agent)).toEqual(['ann', 'bob'])
    // Bob sends a heartbeat, Ann does not.
    table.set('bob', at(1), PRESENCE_HEARTBEAT_MS)
    expect(table.expire(PRESENCE_TIMEOUT_MS)).toEqual(['ann'])
    expect(table.get('ann')).toBeUndefined()
    expect(table.get('bob')).toEqual(at(1))
    expect(table.expire(PRESENCE_HEARTBEAT_MS + PRESENCE_TIMEOUT_MS)).toEqual(['bob'])
    expect(table.size).toBe(0)
  })

  it('keeps an entry alive as long as heartbeats arrive, and one lost heartbeat is survived', () => {
    const table = new PresenceTable()
    table.set('ann', at(0), 0)
    for (let t = PRESENCE_HEARTBEAT_MS; t <= 10 * PRESENCE_HEARTBEAT_MS; t += PRESENCE_HEARTBEAT_MS) {
      expect(table.expire(t)).toEqual([])
      table.set('ann', at(0), t)
    }
    // The next heartbeat is lost: one interval late is still inside the timeout.
    expect(table.expire(11 * PRESENCE_HEARTBEAT_MS + PRESENCE_HEARTBEAT_MS - 1)).toEqual([])
  })

  it('takes the last state and removes an agent that says it left', () => {
    const table = new PresenceTable()
    table.set('ann', at(0), 0)
    table.set('ann', at(5), 10)
    expect(table.get('ann')).toEqual(at(5))
    table.set('ann', null, 20)
    expect(table.size).toBe(0)
  })
})

describe('isPresenceState', () => {
  it('accepts ids and null, rejects the rest', () => {
    expect(isPresenceState({ head: null, anchor: null })).toBe(true)
    expect(isPresenceState(at(3))).toBe(true)
    expect(isPresenceState({ head: 3, anchor: null })).toBe(false)
    expect(isPresenceState({ head: { agent: '', seq: 0 }, anchor: null })).toBe(false)
    expect(isPresenceState({ head: null })).toBe(false)
    expect(isPresenceState(null)).toBe(false)
  })
})

describe.each([
  ['fuguemax', undefined],
  ['rga', rgaIntegrate],
])('caret anchors under %s', (_name, integrate) => {
  const make = (agent: string): Doc => new Doc(agent, integrate ? { integrate } : {})

  it('round trips every position', () => {
    const d = make('ann')
    d.insert(0, 'a😀c')
    for (let pos = 0; pos <= d.length; pos++) expect(d.posOfAnchor(d.anchorAt(pos))).toBe(pos)
    expect(d.anchorAt(0)).toBeNull()
    expect(() => d.anchorAt(4)).toThrow(RangeError)
  })

  it('a caret stays with its character while others edit around it', () => {
    const a = make('ann')
    const b = make('bob')
    b.applyAll(a.insert(0, 'hello world'))
    // Ann's caret sits after "hello".
    const caret = a.anchorAt(5)
    b.insert(0, '>> ')
    b.delete(b.length - 5, 5)
    b.insert(8, '!')
    a.mergeFrom(b)
    expect(a.text()).toBe('>> hello! ')
    expect(a.posOfAnchor(caret)).toBe(8)
  })

  it('falls back to where a deleted character was, and says when it does not know the character', () => {
    const a = make('ann')
    const b = make('bob')
    b.applyAll(a.insert(0, 'abc'))
    const caret = a.anchorAt(2)
    a.applyAll(b.delete(1, 1))
    expect(a.text()).toBe('ac')
    expect(a.posOfAnchor(caret)).toBe(1)
    b.insert(2, 'z')
    const later = b.anchorAt(3)
    expect(a.posOfAnchor(later)).toBeUndefined()
  })
})
