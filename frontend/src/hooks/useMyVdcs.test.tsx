/**
 * A user without vdc.view gets a 403 on /api/v1/vdcs. The hook must report
 * "loaded, no vDC", not "loading" again on every retry: the menu read that
 * flag and showed every entry for a moment each time (roadmap#285).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { SWRConfig } from 'swr'
import type { ReactNode } from 'react'

import { useMyVdcs } from './useMyVdcs'

const wrapper = ({ children }: { children: ReactNode }) => (
  <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, errorRetryInterval: 10 }}>{children}</SWRConfig>
)

afterEach(() => vi.unstubAllGlobals())

describe('useMyVdcs', () => {
  it('stays loaded while a refused request is retried', async () => {
    let calls = 0
    // First answer refused, the retry left in flight: that is when the menu flashed.
    vi.stubGlobal('fetch', vi.fn(() => (++calls === 1 ? Promise.resolve(new Response('{}', { status: 403 })) : new Promise<Response>(() => {}))))
    const { result } = renderHook(() => useMyVdcs(), { wrapper })
    expect(result.current.loading).toBe(true)
    await waitFor(() => expect(calls).toBe(2))
    await act(async () => { await new Promise(r => setTimeout(r, 5)) })
    expect(result.current.loading).toBe(false)
    expect(result.current.hasVdc).toBe(false)
  })
})
