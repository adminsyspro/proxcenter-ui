import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, renderHook, waitFor } from '@testing-library/react'

import { useIntegrations } from './useIntegrations'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('useIntegrations', () => {
  it('reads the components the cluster runs', async () => {
    const f = vi.fn(async (_url: string) => ({ ok: true, json: async () => ({ trivy: true, hubble: true }) }))
    vi.stubGlobal('fetch', f)
    const { result } = renderHook(() => useIntegrations('c1'))
    await waitFor(() => expect(result.current).toEqual({ trivy: true, opencost: false, hubble: true, istio: false, kyverno: false, traffic: true }))
    expect(String(f.mock.calls[0][0])).toBe('/api/v1/k8s/clusters/c1/integrations')
  })

  it('reports none on a refused answer', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, json: async () => ({}) })))
    const { result } = renderHook(() => useIntegrations('c1'))
    await new Promise(r => setTimeout(r, 20))
    expect(result.current.traffic).toBe(false)
  })

  it('does not call the route while it is not enabled', async () => {
    const f = vi.fn()
    vi.stubGlobal('fetch', f)
    const { result } = renderHook(() => useIntegrations('c1', 0, false))
    await new Promise(r => setTimeout(r, 20))
    expect(f).not.toHaveBeenCalled()
    expect(result.current).toEqual({ trivy: false, opencost: false, hubble: false, istio: false, kyverno: false, traffic: false })
  })
})
