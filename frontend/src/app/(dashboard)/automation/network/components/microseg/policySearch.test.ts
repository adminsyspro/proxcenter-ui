import { describe, expect, it } from 'vitest'

import { guestTextsBy, matchesSearch, searchNeedle } from './policySearch'

describe('the search of the Policy sub-tab', () => {
  it('trims the text and ignores the case', () => {
    expect(searchNeedle('  Web ')).toBe('web')
    expect(searchNeedle(undefined)).toBe('')
    expect(matchesSearch('web', ['NSX Web servers'])).toBe(true)
  })

  it('matches everything without a search, and a number as its text', () => {
    expect(matchesSearch('', [])).toBe(true)
    expect(matchesSearch('987', [null, undefined, 98701])).toBe(true)
    expect(matchesSearch('db', [null, undefined, 'web'])).toBe(false)
  })

  it('gathers the names and VMIDs of the guests by each key they carry', () => {
    const byGroup = guestTextsBy([{ name: 'web-1', vmid: 101, groups: ['g1', 'g2'] }, { name: 'db-1', vmid: 201, groups: ['g2'] }], g => g.groups)
    expect(byGroup.get('g1')).toEqual(['web-1', 101])
    expect(byGroup.get('g2')).toEqual(['web-1', 101, 'db-1', 201])
    expect(byGroup.has('g3')).toBe(false)
  })
})
