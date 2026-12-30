import { describe, expect, it } from 'vitest'

import { daysOver, usageLevel, vdiLicence, type UsageDay } from './levels'

const at = new Date('2026-12-30T10:00:00Z')
const day = (n: number) => new Date(at.getTime() - n * 86_400_000).toISOString().slice(0, 10)
const over = (from: number, count: number, licensed: number | null = 50) => Array.from({ length: count }, (_, i) => ({ day: day(from + i), peak: 51, licensed }))
const licence = (days: UsageDay[], until: string | null = '2027-12-29T00:00:00Z', quantity = 50, now = 10) => vdiLicence({ quantity, until }, { now, days }, at)

describe('usageLevel', () => {
  it('is near from 80 %, over only above the quantity', () => {
    expect([39, 40, 50, 51].map(n => usageLevel(n, 50))).toEqual(['ok', 'near', 'near', 'over'])
    expect(usageLevel(500, null)).toBe('ok')
  })
})

describe('daysOver', () => {
  it('counts the days of the last thirty above the licence of now, today included', () => {
    expect(daysOver([...over(0, 1), ...over(29, 3)], 50, at)).toBe(2)
    expect(daysOver(over(0, 5), 51, at)).toBe(0)
    expect(daysOver(over(0, 5), null, at)).toBe(0)
  })
  it('makes no fault of the days that a larger licence covered, nor of those without a known one', () => {
    expect(daysOver([...over(0, 2), ...over(2, 20, 100)], 20, at)).toBe(2)
    expect(daysOver(over(0, 20, null), 20, at)).toBe(0)
  })
})

describe('vdiLicence', () => {
  it('refuses the growth of the pools from ten days over, and no sooner', () => {
    expect(licence(over(0, 9))).toMatchObject({ overDays: 9, growthRefused: null })
    expect(licence(over(0, 10))).toMatchObject({ overDays: 10, growthRefused: 'licence_over' })
  })
  it('frees them as soon as the licence is large enough, or the days are too old', () => {
    expect(licence(over(0, 12), undefined, 60).growthRefused).toBeNull()
    expect(licence(over(21, 12)).growthRefused).toBeNull()
  })
  it('goes on for thirty days after its end, then refuses the growth only', () => {
    expect(licence([], '2026-12-30T10:00:00Z').term).toBe('running')
    expect(licence([], '2026-12-30T09:59:59Z')).toMatchObject({ term: 'grace', growthRefused: null })
    expect(licence([], '2026-11-30T10:00:00Z')).toMatchObject({ term: 'grace', growthRefused: null })
    expect(licence([], '2026-11-30T09:59:59Z')).toMatchObject({ term: 'ended', growthRefused: 'licence_ended' })
  })
  it('has no limit to exceed when the key carries no quantity, nor an end when none is said', () => {
    expect(licence(over(0, 30), null, 0, 900)).toEqual({ licensed: null, overDays: 0, until: null, term: 'running', level: 'ok', growthRefused: null })
  })
})
