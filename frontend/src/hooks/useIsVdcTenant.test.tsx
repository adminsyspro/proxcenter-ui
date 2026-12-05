import { renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { tenantState } = vi.hoisted(() => ({ tenantState: { value: {} as any } }))
vi.mock('@/contexts/TenantContext', () => ({ useTenant: () => tenantState.value }))

import { useIsVdcTenant } from './useIsVdcTenant'

beforeEach(() => {
  tenantState.value = { loading: false, currentTenant: { id: 't-a', operatingModel: 'iaas' } }
})

describe('useIsVdcTenant', () => {
  it('is true for a vDC tenant', () => {
    expect(renderHook(() => useIsVdcTenant()).result.current).toBe(true)
  })

  it('is false for the provider', () => {
    tenantState.value = { loading: false, currentTenant: { id: 'default' } }
    expect(renderHook(() => useIsVdcTenant()).result.current).toBe(false)
  })

  it('is false for an MSP tenant, which owns its clusters', () => {
    tenantState.value = { loading: false, currentTenant: { id: 't-m', operatingModel: 'msp' } }
    expect(renderHook(() => useIsVdcTenant()).result.current).toBe(false)
  })

  it('is false while the tenant is loading or unknown', () => {
    tenantState.value = { loading: true, currentTenant: { id: 't-a' } }
    expect(renderHook(() => useIsVdcTenant()).result.current).toBe(false)
    tenantState.value = { loading: false, currentTenant: null }
    expect(renderHook(() => useIsVdcTenant()).result.current).toBe(false)
  })
})
