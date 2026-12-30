'use client'

import { useTenant } from '@/contexts/TenantContext'

/**
 * Whether the session is on a vDC (IaaS) tenant: a slice of a provider
 * cluster, which neither sees nor chooses the hosts. False for the provider,
 * for an MSP tenant (it owns its clusters) and while the tenant loads.
 */
export function useIsVdcTenant(): boolean {
  const { currentTenant, loading } = useTenant()

  return !loading && !!currentTenant && currentTenant.id !== 'default' && currentTenant.operatingModel !== 'msp'
}
