import { describe, expect, it } from 'vitest'
import { pendingText, refusalText } from '../src/status.ts'

describe('status text', () => {
  it('counts unacknowledged ops in plain words', () => {
    expect(pendingText(0)).toBe('Every local op is acknowledged by the relay.')
    expect(pendingText(1)).toBe('1 local op not acknowledged yet.')
    expect(pendingText(12)).toBe('12 local ops not acknowledged yet.')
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
