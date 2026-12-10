import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { SWRConfig } from 'swr'

const rbac = vi.hoisted(() => ({ held: ['vm.view'], loading: false }))
vi.mock('@/contexts/RBACContext', () => ({
  useRBAC: () => ({ hasPermission: (p: string) => !rbac.loading && rbac.held.includes(p), loading: rbac.loading }),
}))

import { useMyVdcs } from './useMyVdcs'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); rbac.held = ['vm.view']; rbac.loading = false })

const wrapper = ({ children }: { children: ReactNode }) => (
  <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>{children}</SWRConfig>
)

describe('useMyVdcs', () => {
  it('is loading until the first answer, then lists the vDCs', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [{ id: 'v1' }] }) })))
    const { result } = renderHook(() => useMyVdcs(), { wrapper })
    expect(result.current.loading).toBe(true)
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.hasVdc).toBe(true)
  })

  // A user without the right to see VMs is refused the list: each revalidation
  // must not put the menu back to loading (it showed its placeholder every 30 s).
  it('stays settled across the revalidations of a refused list', async () => {
    let calls = 0
    let release: () => void = () => {}
    vi.stubGlobal('fetch', vi.fn(() => {
      calls++
      if (calls === 1) return Promise.resolve({ ok: false, status: 403, json: async () => ({}) })
      return new Promise(resolve => { release = () => resolve({ ok: false, status: 403, json: async () => ({}) }) })
    }))
    const { result } = renderHook(() => useMyVdcs(), { wrapper })
    await waitFor(() => expect(result.current.error).toBeTruthy())
    expect(result.current.loading).toBe(false)
    expect(result.current.hasVdc).toBe(false)

    let revalidation: Promise<unknown> = Promise.resolve()
    act(() => { revalidation = result.current.mutate() })
    await waitFor(() => expect(calls).toBe(2))
    expect(result.current.loading).toBe(false)
    expect(result.current.hasVdc).toBe(false)
    await act(async () => { release(); await revalidation })
    expect(result.current.loading).toBe(false)
  })

  it('asks nothing without vm.view, and says so once the rights are known', async () => {
    const f = vi.fn()
    vi.stubGlobal('fetch', f)
    rbac.held = ['k8s.view']
    rbac.loading = true
    const { result, rerender } = renderHook(() => useMyVdcs(), { wrapper })
    expect(result.current.loading).toBe(true)
    rbac.loading = false
    rerender()
    expect(result.current.loading).toBe(false)
    expect(result.current.hasVdc).toBe(false)
    expect(f).not.toHaveBeenCalled()
  })
})
