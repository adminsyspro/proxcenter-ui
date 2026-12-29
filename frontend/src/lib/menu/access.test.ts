/**
 * Menu gate shared by the sidebar, the horizontal menu and the command
 * palette: nothing gated shows before the rights are known, so a restricted
 * user never sees the whole menu flash on load.
 */
import { describe, expect, it } from 'vitest'

import { menuEntryVisible, type MenuAccess } from './access'

const base: MenuAccess = {
  ready: true,
  licenseReady: true,
  hasVdc: false,
  isProviderTenant: true,
  isVdcTenant: false,
  infraScoped: true,
  hasAnyPermission: () => true,
  hasGlobalPermission: () => true,
  hasFeature: () => true,
}

describe('menuEntryVisible', () => {
  it('shows nothing while the rights are loading', () => {
    expect(menuEntryVisible({ href: '/home' }, { ...base, ready: false })).toBe(false)
  })

  it('shows nothing that needs a license feature before the license is known', () => {
    expect(menuEntryVisible({ href: '/drs', requiredFeature: 'drs' }, { ...base, licenseReady: false })).toBe(false)
    expect(menuEntryVisible({ href: '/home' }, { ...base, licenseReady: false })).toBe(true)
  })

  it('hides an entry about the whole tenant from a right narrower than it', () => {
    const vdi = { href: '/infrastructure/vdi', permissions: ['vdi.manage'], requires: { globalPermission: true } }
    expect(menuEntryVisible(vdi, base)).toBe(true)
    expect(menuEntryVisible(vdi, { ...base, hasGlobalPermission: () => false })).toBe(false)
    expect(menuEntryVisible({ href: '/x', permissions: ['vm.view'] }, { ...base, hasGlobalPermission: () => false })).toBe(true)
  })

  it('opens an entry by another of its gates, whole', () => {
    const templates = { href: '/automation/templates', permissions: ['vm.create'], orElse: [{ permissions: ['vdi.manage'], requiredFeature: 'vdi', requires: { globalPermission: true } }] }
    const vdiOnly = { ...base, hasAnyPermission: (p: string[]) => p.includes('vdi.manage') }
    expect(menuEntryVisible(templates, vdiOnly)).toBe(true)
    expect(menuEntryVisible(templates, { ...vdiOnly, hasGlobalPermission: () => false })).toBe(false)
    expect(menuEntryVisible(templates, { ...vdiOnly, hasFeature: () => false })).toBe(false)
    expect(menuEntryVisible(templates, { ...vdiOnly, licenseReady: false })).toBe(false)
    expect(menuEntryVisible(templates, { ...vdiOnly, ready: false })).toBe(false)
    expect(menuEntryVisible(templates, { ...base, hasAnyPermission: () => false })).toBe(false)
    // The right of the page itself needs none of it.
    expect(menuEntryVisible(templates, { ...base, hasAnyPermission: p => p.includes('vm.create'), hasGlobalPermission: () => false, hasFeature: () => false })).toBe(true)
  })

  it('applies the permission, tenant, vDC, scope and license gates', () => {
    expect(menuEntryVisible({ href: '/x', permissions: ['vm.view'] }, { ...base, hasAnyPermission: () => false })).toBe(false)
    expect(menuEntryVisible({ href: '/x', requires: { hasVdc: true } }, base)).toBe(false)
    expect(menuEntryVisible({ href: '/x', requires: { hasVdc: false } }, { ...base, hasVdc: true })).toBe(false)
    expect(menuEntryVisible({ href: '/x', requires: { isProviderTenant: true } }, { ...base, isProviderTenant: false })).toBe(false)
    expect(menuEntryVisible({ href: '/x', requires: { notVdcTenant: true } }, { ...base, isVdcTenant: true })).toBe(false)
    expect(menuEntryVisible({ href: '/x', requires: { infraScope: true } }, { ...base, infraScoped: false })).toBe(false)
    expect(menuEntryVisible({ href: '/x', requiredFeature: 'drs' }, { ...base, hasFeature: () => false })).toBe(false)
    expect(menuEntryVisible({ href: '/x', permissions: ['vm.view'], requiredFeature: 'drs' }, base)).toBe(true)
  })
})
