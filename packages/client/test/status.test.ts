import { describe, expect, it } from 'vitest'
import { pendingText, peopleText, refusalText, restoredText } from '../src/status.ts'

describe('status text', () => {
  it('counts unacknowledged ops in plain words', () => {
    expect(pendingText(0)).toBe('Every local op is acknowledged by the relay.')
    expect(pendingText(1)).toBe('1 local op not acknowledged yet.')
    expect(pendingText(12)).toBe('12 local ops not acknowledged yet.')
  })

  it('says how many other tabs are here', () => {
    expect(peopleText(0)).toBe('Nobody else has this document open.')
    expect(peopleText(1)).toBe('1 other tab has this document open:')
    expect(peopleText(3)).toBe('3 other tabs have this document open:')
  })

  it('says what was found from an earlier visit', () => {
    expect(restoredText(1)).toBe('1 edit from an earlier visit had not reached the relay. It is being sent now.')
    expect(restoredText(40)).toBe('40 edits from an earlier visit had not reached the relay. They are being sent now.')
  })

  it('shows the reason the relay gave', () => {
    expect(refusalText('unsupported-version: expected protocol version 1')).toBe(
      'The relay refused this replica: unsupported-version: expected protocol version 1.',
    )
    expect(refusalText(undefined)).toContain('no reason given')
  })

  it('says what to do about an ordering mismatch, however it was detected', () => {
    for (const detail of ['algorithm-mismatch: document demo uses rga', 'the relay orders with rga, this document with fuguemax']) {
      expect(refusalText(detail)).toContain(detail)
      expect(refusalText(detail)).toContain('another ordering')
    }
  })

  it('says what to do when the replica ID is taken', () => {
    expect(refusalText('agent-in-use: abc is connected')).toContain('Reload')
  })
})
