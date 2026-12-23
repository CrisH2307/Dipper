import { describe, expect, it } from 'vitest'
import { pageRights } from '../src/rights.ts'

describe('what a page lets a person do', () => {
  it('is everything, as before, on a relay that names no role', () => {
    expect(pageRights({ hasToken: false, welcomed: false, role: undefined })).toEqual({ edit: true, showDelete: true })
    expect(pageRights({ hasToken: false, welcomed: true, role: undefined })).toEqual({ edit: true, showDelete: true })
  })

  it('is nothing for a page opened from a link with a key, until the relay has said what the link may do', () => {
    // A reader who typed before the answer came would see text that nobody else ever gets.
    expect(pageRights({ hasToken: true, welcomed: false, role: undefined })).toEqual({ edit: false, showDelete: false })
  })

  it('follows the role once the relay has named one', () => {
    expect(pageRights({ hasToken: true, welcomed: true, role: 'read' })).toEqual({ edit: false, showDelete: false })
    expect(pageRights({ hasToken: true, welcomed: true, role: 'write' })).toEqual({ edit: true, showDelete: false })
    expect(pageRights({ hasToken: true, welcomed: true, role: 'owner' })).toEqual({ edit: true, showDelete: true })
  })

  it('goes by what the relay said and not by the link: a key on a relay that checks none changes nothing', () => {
    expect(pageRights({ hasToken: true, welcomed: true, role: undefined })).toEqual({ edit: true, showDelete: true })
    // And a role without a key in the link is still the relay's word.
    expect(pageRights({ hasToken: false, welcomed: true, role: 'read' })).toEqual({ edit: false, showDelete: false })
  })
})
