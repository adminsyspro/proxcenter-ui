import { describe, expect, it } from 'vitest'
import { quotaUseText } from './quotaDetail'

describe('quotaUseText', () => {
  it('writes each quota column in units people read', () => {
    expect(quotaUseText('quotaCpu', '250m/4')).toBe('0.25 / 4')
    expect(quotaUseText('quotaMemory', '512Mi/8192Mi')).toBe('512 MB / 8 GB')
    expect(quotaUseText('quotaMemory', '0/1536Mi')).toBe('0 / 1.5 GB')
    expect(quotaUseText('quotaPods', '3/50')).toBe('3 / 50')
  })

  it('has nothing to say without a value', () => {
    expect(quotaUseText('quotaCpu', undefined)).toBe('')
    expect(quotaUseText('quotaCpu', 'garbage')).toBe('')
  })
})
