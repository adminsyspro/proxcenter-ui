'use client'

import { useMemo } from 'react'

import { useRBAC } from '@/contexts/RBACContext'
import { useLicense } from '@/contexts/LicenseContext'
import { useTenant } from '@/contexts/TenantContext'
import { useMyVdcs } from '@/hooks/useMyVdcs'
import { hasInfraScope } from '@/lib/rbac/scopeKinds'

import type { MenuDataItem } from './types'

/**
 * What the navigation knows about the signed-in user. Until every source has
 * answered (`ready`), nothing is shown: a menu entry the user may not open must
 * never appear, not even for the time a page takes to load.
 */
export interface MenuAccess {
  ready: boolean
  hasAnyPermission: (permissions?: readonly string[] | null) => boolean
  /** Held over the whole tenant, not on some resource of it. */
  hasGlobalPermission: (permission: string) => boolean
  hasFeature: (feature: string) => boolean
  hasVdc: boolean
  isProviderTenant: boolean
  isVdcTenant: boolean
  infraScoped: boolean
}

type Gate = Pick<MenuDataItem, 'permissions' | 'requiredFeature' | 'requires'>
type Entry = Gate & Pick<MenuDataItem, 'orElse'>

/**
 * May this page entry be listed? The menu, the burger menu and the search
 * palette all ask here, so they never disagree. `feature: false` keeps an
 * unlicensed entry (the burger shows it locked instead of hiding it).
 */
export function menuEntryAllowed(entry: Entry, access: MenuAccess, { feature = true } = {}): boolean {
  if (!access.ready) return false

  // Another gate that opens the entry needs its feature, always: an entry is not listed for an option that is not there.
  return gateOpens(entry, access, feature) || !!entry.orElse?.some(gate => gateOpens(gate, access, true))
}

function gateOpens(entry: Gate, access: MenuAccess, feature: boolean): boolean {
  const { requires } = entry

  if (requires?.hasVdc === true && !access.hasVdc) return false
  if (requires?.hasVdc === false && access.hasVdc) return false
  if (requires?.isProviderTenant === true && !access.isProviderTenant) return false
  if (requires?.notVdcTenant === true && access.isVdcTenant) return false
  if (requires?.infraScope === true && !access.infraScoped) return false
  if (entry.permissions && entry.permissions.length > 0 && !access.hasAnyPermission(entry.permissions)) return false
  if (requires?.globalPermission === true && !entry.permissions?.some(p => access.hasGlobalPermission(p))) return false
  if (feature && entry.requiredFeature && !access.hasFeature(entry.requiredFeature)) return false

  return true
}

/**
 * May this section header be shown? Only its own permissions count: its
 * feature and tenant flags belong to its children, each of which carries its own.
 */
export function menuSectionAllowed(section: Pick<MenuDataItem, 'permissions'>, access: MenuAccess): boolean {
  if (!access.ready) return false

  return !section.permissions || section.permissions.length === 0 || access.hasAnyPermission(section.permissions)
}

export function useMenuAccess(): MenuAccess {
  const { hasAnyPermission, hasGlobalPermission, scopeTypes, isAdmin, loading: rbacLoading } = useRBAC()
  const { hasFeature, loading: licenseLoading } = useLicense()
  const { hasVdc, loading: vdcLoading } = useMyVdcs()
  const { currentTenant, loading: tenantLoading } = useTenant()
  const ready = !rbacLoading && !licenseLoading && !vdcLoading && !tenantLoading
  const isProviderTenant = currentTenant?.id === 'default'
  // A vDC tenant: neither the provider nor an MSP running its own clusters.
  const isVdcTenant = !!currentTenant && !isProviderTenant && currentTenant.operatingModel !== 'msp'
  const infraScoped = hasInfraScope(scopeTypes, isAdmin)

  return useMemo(
    () => ({ ready, hasAnyPermission, hasGlobalPermission, hasFeature, hasVdc, isProviderTenant, isVdcTenant, infraScoped }),
    [ready, hasAnyPermission, hasGlobalPermission, hasFeature, hasVdc, isProviderTenant, isVdcTenant, infraScoped],
  )
}
