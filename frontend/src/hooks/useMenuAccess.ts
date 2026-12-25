'use client'

import { useMemo } from 'react'

import { useLicense } from '@/contexts/LicenseContext'
import { useRBAC } from '@/contexts/RBACContext'
import { useTenant } from '@/contexts/TenantContext'
import { useMyVdcs } from '@/hooks/useMyVdcs'
import type { MenuAccess } from '@/lib/menu/access'
import { hasInfraScope } from '@/lib/rbac/scopeKinds'

/** The access the menus and the command palette filter their entries with (see menuEntryVisible). */
export function useMenuAccess(): MenuAccess {
  const { hasAnyPermission, hasGlobalPermission, scopeTypes, isAdmin, loading } = useRBAC()
  const { hasFeature, loading: licenseLoading } = useLicense()
  const { hasVdc, loading: vdcLoading } = useMyVdcs()
  const { currentTenant, loading: tenantLoading } = useTenant()

  return useMemo(() => {
    const isProviderTenant = currentTenant?.id === 'default'
    return {
      ready: !loading && !vdcLoading && !tenantLoading,
      licenseReady: !licenseLoading,
      hasVdc,
      isProviderTenant,
      // A vDC tenant: neither the provider nor an MSP running its own clusters.
      isVdcTenant: !!currentTenant && !isProviderTenant && currentTenant.operatingModel !== 'msp',
      infraScoped: hasInfraScope(scopeTypes, isAdmin),
      hasAnyPermission,
      hasGlobalPermission,
      hasFeature,
    }
  }, [loading, vdcLoading, tenantLoading, licenseLoading, currentTenant, hasVdc, scopeTypes, isAdmin, hasAnyPermission, hasGlobalPermission, hasFeature])
}
