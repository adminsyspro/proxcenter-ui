import { describe, expect, it } from 'vitest'

import { getBrokerConfigSeenAt, markBrokerConfigSeen } from './listenerState'

describe('broker config seen-at', () => {
  it('is null until the listener fetched its config, then the time of the last call', () => {
    expect(getBrokerConfigSeenAt()).toBeNull()
    const t = new Date('2026-12-05T10:00:00Z')
    markBrokerConfigSeen(t)
    expect(getBrokerConfigSeenAt()).toEqual(t)
    const later = new Date('2026-12-05T10:00:30Z')
    markBrokerConfigSeen(later)
    expect(getBrokerConfigSeenAt()).toEqual(later)
  })
})
