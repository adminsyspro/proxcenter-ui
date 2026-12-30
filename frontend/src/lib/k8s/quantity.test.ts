import { describe, expect, it } from 'vitest'
import { parseQuantity, quotaRatio } from './quantity'

describe('parseQuantity', () => {
  it('reads plain, decimal and binary quantities', () => {
    expect(parseQuantity('500m')).toBe(0.5)
    expect(parseQuantity('2')).toBe(2)
    expect(parseQuantity('1Gi')).toBe(1073741824)
    expect(parseQuantity('512Mi') * 2).toBe(parseQuantity('1Gi'))
    expect(parseQuantity('1.5k')).toBe(1500)
    expect(parseQuantity('1e3')).toBe(1000)
    expect(parseQuantity('2M')).toBe(2_000_000)
  })

  it('answers NaN for what is not a quantity', () => {
    expect(Number.isNaN(parseQuantity('abc'))).toBe(true)
    expect(Number.isNaN(parseQuantity(''))).toBe(true)
    expect(Number.isNaN(parseQuantity('1Xi'))).toBe(true)
  })
})

describe('quotaRatio', () => {
  it('compares used and hard across units', () => {
    expect(quotaRatio('500m', '2')).toBe(0.25)
    expect(quotaRatio('512Mi', '1Gi')).toBe(0.5)
  })

  it('never divides by zero', () => {
    expect(quotaRatio('0', '0')).toBeNull()
    expect(quotaRatio('1', '0')).toBe(1)
    expect(quotaRatio('x', '2')).toBeNull()
  })
})
