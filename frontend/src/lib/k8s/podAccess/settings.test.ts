import { describe, it, expect, vi, beforeEach } from 'vitest'

const getMock = vi.fn()
const setMock = vi.fn()
vi.mock('@/lib/db/settings', () => ({ getSetting: (...a: any[]) => getMock(...a), setSetting: (...a: any[]) => setMock(...a) }))

import { isPodAccessEnabled, setPodAccessEnabled, POD_ACCESS_KEY } from './settings'

beforeEach(() => { getMock.mockReset(); setMock.mockReset() })

describe('pod access switch', () => {
  it('is on unless the platform row says false, read on the provider tenant', async () => {
    getMock.mockResolvedValueOnce(null)
    expect(await isPodAccessEnabled()).toBe(true)
    getMock.mockResolvedValueOnce({ enabled: false })
    expect(await isPodAccessEnabled()).toBe(false)
    getMock.mockResolvedValueOnce({ enabled: 'no' })
    expect(await isPodAccessEnabled()).toBe(true)
    expect(getMock).toHaveBeenCalledWith(POD_ACCESS_KEY, 'default')
  })
  it('is written on the provider tenant', async () => {
    await setPodAccessEnabled(false)
    expect(setMock).toHaveBeenCalledWith(POD_ACCESS_KEY, 'default', { enabled: false })
  })
})
