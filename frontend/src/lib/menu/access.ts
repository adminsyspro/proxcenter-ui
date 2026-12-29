import type { MenuDataItem } from '@menu/types'

/** What decides whether a menu entry shows, read from the RBAC, license, tenant and vDC contexts. */
export interface MenuAccess {
  /** Rights, tenant and vDCs are known. */
  ready: boolean
  /** The license is known. */
  licenseReady: boolean
  hasVdc: boolean
  isProviderTenant: boolean
  isVdcTenant: boolean
  infraScoped: boolean
  hasAnyPermission: (permissions: string[]) => boolean
  /** Held over the whole tenant, not on some resource of it. */
  hasGlobalPermission: (permission: string) => boolean
  hasFeature: (feature: string) => boolean
}

type Gate = Pick<MenuDataItem, 'permissions' | 'requiredFeature' | 'requires'>
type GatedEntry = Gate & Pick<MenuDataItem, 'href' | 'orElse'>

/**
 * Whether a page entry of the sidebar, the horizontal menu or the command
 * palette shows. Fail closed: before the rights are known nothing shows, and
 * nothing that needs a license feature before the license is known, so a
 * restricted user never sees the whole menu flash on load.
 */
export function menuEntryVisible(item: GatedEntry, a: MenuAccess): boolean {
  if (!a.ready) return false
  return opens(item, a) || !!item.orElse?.some(gate => opens(gate, a))
}

function opens(item: Gate, a: MenuAccess): boolean {
  if (item.requires?.hasVdc === true && !a.hasVdc) return false
  if (item.requires?.hasVdc === false && a.hasVdc) return false
  if (item.requires?.isProviderTenant === true && !a.isProviderTenant) return false
  if (item.requires?.notVdcTenant === true && a.isVdcTenant) return false
  if (item.requires?.infraScope === true && !a.infraScoped) return false
  if (item.permissions && item.permissions.length > 0 && !a.hasAnyPermission(item.permissions)) return false
  if (item.requires?.globalPermission === true && !item.permissions?.some(p => a.hasGlobalPermission(p))) return false
  if (item.requiredFeature) return a.licenseReady && a.hasFeature(item.requiredFeature)
  return true
}
