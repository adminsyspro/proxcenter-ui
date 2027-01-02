import { describe, expect, it } from 'vitest'

import { cpuLimitPatch, parseCpuLimit } from './cpuLimit'

describe('parseCpuLimit', () => {
  it('turns the string PVE sends into a number', () => {
    expect(parseCpuLimit('0')).toBe(0)
    expect(parseCpuLimit('2')).toBe(2)
    expect(parseCpuLimit('1.5')).toBe(1.5)
  })

  it('keeps a number as it is', () => {
    expect(parseCpuLimit(4)).toBe(4)
  })

  it('reports an absent or unreadable limit as undefined', () => {
    expect(parseCpuLimit(undefined)).toBeUndefined()
    expect(parseCpuLimit(null)).toBeUndefined()
    expect(parseCpuLimit('')).toBeUndefined()
    expect(parseCpuLimit('abc')).toBeUndefined()
  })
})

describe('cpuLimitPatch', () => {
  it('leaves the key out when the guest has no limit and none is asked for', () => {
    expect(cpuLimitPatch(false, 0, undefined)).toEqual({})
    expect(cpuLimitPatch(false, 0, 0)).toEqual({})
    expect(cpuLimitPatch(true, 0, undefined)).toEqual({})
  })

  it('writes a new or changed limit', () => {
    expect(cpuLimitPatch(true, 2, undefined)).toEqual({ cpulimit: 2 })
    expect(cpuLimitPatch(true, 1.5, 2)).toEqual({ cpulimit: 1.5 })
  })

  it('leaves an unchanged limit out', () => {
    expect(cpuLimitPatch(true, 2, 2)).toEqual({})
  })

  it('lifts an existing limit when it is switched off', () => {
    expect(cpuLimitPatch(false, 2, 2)).toEqual({ cpulimit: 0 })
  })
})
