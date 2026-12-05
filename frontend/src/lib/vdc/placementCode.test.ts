import { describe, expect, it } from 'vitest'

import { isPlacementUnavailable } from './placementCode'

describe('isPlacementUnavailable', () => {
  it('recognises the refusal of a host that can no longer take the guest', () => {
    expect(isPlacementUnavailable({ error: 'x', code: 'VDC_PLACEMENT_UNAVAILABLE' })).toBe(true)
  })

  it('is false for any other answer', () => {
    expect(isPlacementUnavailable({ code: 'VDC_QUOTA_UNVERIFIABLE' })).toBe(false)
    expect(isPlacementUnavailable(null)).toBe(false)
    expect(isPlacementUnavailable('VDC_PLACEMENT_UNAVAILABLE')).toBe(false)
  })
})
