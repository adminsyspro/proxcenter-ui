import { describe, it, expect } from 'vitest'
import { healthRatioColor } from './overviewStats'

describe('overviewStats.healthRatioColor', () => {
  it('is grey when stat is null or empty', () => {
    expect(healthRatioColor(null)).toBe('#9e9e9e')
    expect(healthRatioColor({ total: 0, healthy: 0 })).toBe('#9e9e9e')
  })

  it('is green at >=80%, amber at >=50%, red below', () => {
    expect(healthRatioColor({ total: 10, healthy: 10 })).toBe('#4caf50')
    expect(healthRatioColor({ total: 10, healthy: 8 })).toBe('#4caf50')
    expect(healthRatioColor({ total: 10, healthy: 6 })).toBe('#ff9800')
    expect(healthRatioColor({ total: 10, healthy: 3 })).toBe('#f44336')
  })
})

