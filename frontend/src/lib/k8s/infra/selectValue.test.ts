import { describe, expect, it } from 'vitest'
import { multiSelectValue } from './selectValue'

describe('multiSelectValue', () => {
  it('keeps the list a multiple select hands back', () => {
    expect(multiSelectValue(['ZFS-Pool', 'R177-Thin'])).toEqual(['ZFS-Pool', 'R177-Thin'])
  })
  it('splits the comma list autofill hands back, dropping blanks', () => {
    expect(multiSelectValue('ZFS-Pool,,R177-Thin')).toEqual(['ZFS-Pool', 'R177-Thin'])
  })
  it('reads anything else as nothing picked', () => {
    expect(multiSelectValue(undefined)).toEqual([])
    expect(multiSelectValue({ storage: 'x' })).toEqual([])
  })
})
