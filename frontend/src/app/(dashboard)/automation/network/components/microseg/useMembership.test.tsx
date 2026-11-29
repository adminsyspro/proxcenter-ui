import React, { type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, renderHook, waitFor } from '@testing-library/react'
import { SWRConfig } from 'swr'

import { useMembership } from './useMembership'

const fetchMock = vi.fn()
const reply = (status: number, body: unknown) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) })
const entry = (vmid: number, over: Record<string, unknown> = {}) => ({ node: 'pve1', type: 'qemu', vmid, name: `vm${vmid}`, zone_id: 'z1', origin: 'tag', selections: [], state: 'placed', ...over })

/** Answers the membership route of each connection from `byConnection`. */
function membership(byConnection: Record<string, unknown>) {
  fetchMock.mockImplementation(async (url: string) => {
    const conn = /microseg\/([^/]+)\/membership/.exec(url)?.[1] ?? ''
    const answer = byConnection[conn]
    return typeof answer === 'number' ? reply(answer, { error: 'boom' }) : reply(200, answer)
  })
}

const wrapper = ({ children }: { children: ReactNode }) => (
  <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, errorRetryCount: 0, shouldRetryOnError: false }}>{children}</SWRConfig>
)

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('useMembership', () => {
  it('keys the guests of every cluster by cluster, type and VMID: two clusters with the same VMID stay two entries', async () => {
    membership({
      'conn-1': { computed: true, guests: [entry(100, { origin: 'r1' })] },
      'conn-2': { computed: true, guests: [entry(100, { zone_id: '', state: 'excluded' })] },
    })
    const { result } = renderHook(() => useMembership(['conn-1', 'conn-2']), { wrapper })
    await waitFor(() => expect(result.current.byGuest.size).toBe(2))
    expect(result.current.computed).toBe(true)
    expect(result.current.byGuest.get('conn-1/qemu/100')?.origin).toBe('r1')
    expect(result.current.byGuest.get('conn-2/qemu/100')?.state).toBe('excluded')
    expect([...result.current.computedClusters!]).toEqual(['conn-1', 'conn-2'])
  })

  it('leaves a cluster that is not computed, or that failed, to the tags of its guests', async () => {
    membership({ 'conn-1': { computed: true, guests: [entry(100)] }, 'conn-2': { computed: false, guests: [entry(200)] }, 'conn-3': 500 })
    const { result } = renderHook(() => useMembership(['conn-1', 'conn-2', 'conn-3']), { wrapper })
    await waitFor(() => expect(result.current.byGuest.size).toBe(1))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
    expect([...result.current.computedClusters!]).toEqual(['conn-1'])
    expect([...result.current.byGuest.keys()]).toEqual(['conn-1/qemu/100'])
  })

  it('reads nothing without a cluster and is not computed', () => {
    const { result } = renderHook(() => useMembership([]), { wrapper })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(result.current).toMatchObject({ computed: false })
    expect(result.current.byGuest.size).toBe(0)
  })
})
