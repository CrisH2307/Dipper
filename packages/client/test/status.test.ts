import { describe, expect, it } from 'vitest'
import { STATUS_TEXT, copyText, deleteConfirmText, goneText, loadingText, lostText, pendingText, peopleText, refusalText, restoredText, roleText } from '../src/status.ts'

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

  it('says that the text is from the last visit, and promises to send edits only to someone who may make them', () => {
    expect(copyText(true)).toContain('This is the text from your last visit. You can go on writing')
    expect(copyText(false)).toContain('This is the text from your last visit, and it may have changed since.')
    expect(copyText(false)).not.toContain('writing')
  })

  it('tells a person to keep what they need when the relay lost the text', () => {
    expect(lostText).toContain('Copy what you want to keep before you close or reload this page')
  })

  it('says what was found from an earlier visit', () => {
    expect(restoredText(1)).toBe('1 edit from an earlier visit had not reached the relay. It is being sent now.')
    expect(restoredText(40)).toBe('40 edits from an earlier visit had not reached the relay. They are being sent now.')
  })

  it('shows the reason the relay gave', () => {
    expect(refusalText('bad-message: malformed ops')).toBe('The relay refused this replica: bad-message: malformed ops.')
    expect(refusalText(undefined)).toContain('no reason given')
  })

  it('says in plain words that a document needs a link, that a link ran out, or that it is not valid', () => {
    const needs = refusalText('forbidden: this document opens only with a link that carries a key')
    expect(needs).toBe('This document opens only from a link that carries a key. Ask the person who shared it for a link.')
    const ranOut = refusalText('forbidden: this link ran out. Ask for a new one')
    expect(ranOut).toBe('This link ran out. Ask the person who shared it for a new one.')
    const invalid = refusalText('forbidden: the key in this link is not valid for this document')
    expect(invalid).toBe('The key in this link is not valid for this document. Check that the whole link was copied, or ask for a new one.')
    // Any other forbidden answer is shown as the relay worded it.
    expect(refusalText('forbidden: this link may read the document, not change it')).toBe('The relay refused: this link may read the document, not change it.')
  })

  it('says what a link may do, and nothing when the relay names no role', () => {
    expect(roleText('read')).toBe('Your link can read this document. It cannot change it.')
    expect(roleText('write')).toBeNull()
    expect(roleText('owner')).toBeNull()
    expect(roleText(undefined)).toBeNull()
    // Edits made here earlier, perhaps with another link, stay in this browser and are not sent.
    expect(roleText('read', 1)).toBe('Your link can read this document. It cannot change it. 1 edit made here earlier was not sent and stays in this browser.')
    expect(roleText('read', 5)).toContain('5 edits made here earlier were not sent and stay in this browser.')
    expect(roleText('write', 5)).toBeNull()
  })

  it('says what to do about an ordering mismatch, however it was detected', () => {
    for (const detail of ['algorithm-mismatch: document demo uses rga', 'the relay orders with rga, this document with fuguemax']) {
      expect(refusalText(detail)).toContain(detail)
      expect(refusalText(detail)).toContain('another ordering')
    }
  })

  it('says a document was deleted, and what became of edits that never reached the relay', () => {
    expect(STATUS_TEXT.gone).toBe('Deleted')
    expect(goneText(0)).toBe('This document was deleted. Nobody can open it now.')
    expect(goneText(1)).toBe(
      'This document was deleted. Nobody can open it now. 1 edit made here had not reached the relay. It is kept in this browser, and is sent if the document is restored.',
    )
    expect(goneText(7)).toContain('7 edits made here had not reached the relay. They are kept in this browser, and are sent if the document is restored.')
  })

  it('names the title and the ID in the question before a delete', () => {
    const named = deleteConfirmText('Kế hoạch', 'abcd2345abcd2345')
    expect(named.split('\n')[0]).toBe('Delete "Kế hoạch" (abcd2345abcd2345) for everyone?')
    expect(named).toContain('Nobody will be able to open it after this')
    expect(deleteConfirmText(null, 'notes').split('\n')[0]).toBe('Delete "Untitled" (notes) for everyone?')
  })

  it('says to reload when the page and the relay speak different protocol versions', () => {
    const text = refusalText('unsupported-version: the relay does not speak protocol version 5')
    expect(text).toContain('different versions of Dipper')
    expect(text).toContain('Reload the page')
  })

  it('says what to do when the replica ID is taken', () => {
    expect(refusalText('agent-in-use: abc is connected')).toContain('Reload')
  })

  it('says how far a large document has loaded', () => {
    expect(loadingText(0, 12)).toBe('Syncing, loading 0 of 12')
    expect(loadingText(3, 12)).toBe('Syncing, loading 3 of 12')
    expect(loadingText(12, 12)).toBe('Syncing, loading 12 of 12')
  })
})
