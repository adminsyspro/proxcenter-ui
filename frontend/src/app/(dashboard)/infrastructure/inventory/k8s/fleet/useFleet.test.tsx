import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { FLEET_REFRESH_MS, useFleet } from './useFleet'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function stubFetch() {
  const f = vi.fn(async (url: string) => ({ ok: true, status: 200, json: async () => (url.includes('problems') ? { problems: [] } : { clusters: [] }) }))
  vi.stubGlobal('fetch', f)
  return f
}

describe('useFleet', () => {
  it('reads the problems again every minute while the page is visible, not while hidden', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const f = stubFetch()
    const { result } = renderHook(() => useFleet(true))
    await waitFor(() => expect(result.current.problems).toEqual([]))
    expect(f).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(FLEET_REFRESH_MS)
    await waitFor(() => expect(f).toHaveBeenCalledTimes(4))
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
    await vi.advanceTimersByTimeAsync(FLEET_REFRESH_MS)
    expect(f).toHaveBeenCalledTimes(4)
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
  })

  it('reads nothing until the clusters are known', () => {
    const f = stubFetch()
    renderHook(() => useFleet(false))
    expect(f).not.toHaveBeenCalled()
  })
})
