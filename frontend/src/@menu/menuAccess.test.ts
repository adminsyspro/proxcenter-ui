/**
 * The navigation lists an entry only once the user's rights are known: a page
 * the user may not open must never show, not even while a page loads.
 */
import { describe, expect, it } from 'vitest'

import { menuEntryAllowed, menuSectionAllowed } from './menuAccess'

import type { MenuAccess } from './menuAccess'

const access = (over: Partial<MenuAccess> = {}): MenuAccess => ({
  ready: true,
  hasAnyPermission: perms => !perms || perms.length === 0 || perms.includes('vm.view'),
  hasGlobalPermission: () => true,
  hasFeature: f => f === 'alerts',
  hasVdc: false,
  isProviderTenant: true,
  isVdcTenant: false,
  infraScoped: true,
  ...over,
})

describe('menuEntryAllowed', () => {
  it('lists nothing before the rights are known, not even an ungated entry', () => {
    const loading = access({ ready: false, hasAnyPermission: () => true, hasFeature: () => true })
    expect(menuEntryAllowed({}, loading)).toBe(false)
    expect(menuEntryAllowed({ permissions: ['vm.view'] }, loading)).toBe(false)
    expect(menuEntryAllowed({ requiredFeature: 'alerts' }, loading, { feature: false })).toBe(false)
  })

  it('follows the permissions once known', () => {
    expect(menuEntryAllowed({}, access())).toBe(true)
    expect(menuEntryAllowed({ permissions: [] }, access())).toBe(true)
    expect(menuEntryAllowed({ permissions: ['vm.view', 'node.view'] }, access())).toBe(true)
    expect(menuEntryAllowed({ permissions: ['admin.users'] }, access())).toBe(false)
  })

  it('hides an unlicensed entry, unless the caller shows it locked', () => {
    expect(menuEntryAllowed({ requiredFeature: 'alerts' }, access())).toBe(true)
    expect(menuEntryAllowed({ requiredFeature: 'drs' }, access())).toBe(false)
    expect(menuEntryAllowed({ requiredFeature: 'drs' }, access(), { feature: false })).toBe(true)
  })

  it('applies the vDC, tenant and scope requirements', () => {
    expect(menuEntryAllowed({ requires: { hasVdc: true } }, access())).toBe(false)
    expect(menuEntryAllowed({ requires: { hasVdc: true } }, access({ hasVdc: true }))).toBe(true)
    expect(menuEntryAllowed({ requires: { hasVdc: false } }, access({ hasVdc: true }))).toBe(false)
    expect(menuEntryAllowed({ requires: { isProviderTenant: true } }, access({ isProviderTenant: false }))).toBe(false)
    expect(menuEntryAllowed({ requires: { notVdcTenant: true } }, access({ isVdcTenant: true }))).toBe(false)
    expect(menuEntryAllowed({ requires: { infraScope: true } }, access({ infraScoped: false }))).toBe(false)
    expect(menuEntryAllowed({ requires: { infraScope: true } }, access())).toBe(true)
  })
})

describe('the gates of the VDI (roadmap#285)', () => {
  const requires = { globalPermission: true }
  const vdi = { permissions: ['vdi.manage'], requiredFeature: 'vdi', requires }
  const templates = { permissions: ['vm.create'], orElse: [vdi] }
  const admin = (over: Partial<MenuAccess> = {}) => access({ hasAnyPermission: p => !!p?.includes('vdi.manage'), hasFeature: f => f === 'vdi', ...over })

  it('need the right over the whole tenant', () => {
    expect(menuEntryAllowed(vdi, admin())).toBe(true)
    expect(menuEntryAllowed(vdi, admin({ hasGlobalPermission: () => false }))).toBe(false)
    expect(menuEntryAllowed({ permissions: ['vdi.manage'] }, admin({ hasGlobalPermission: () => false }))).toBe(true)
  })

  it('open the templates to an administrator of the VDI alone', () => {
    expect(menuEntryAllowed(templates, admin())).toBe(true)
    expect(menuEntryAllowed(templates, admin({ hasGlobalPermission: () => false }))).toBe(false)
    expect(menuEntryAllowed(templates, admin({ ready: false }))).toBe(false)
    expect(menuEntryAllowed(templates, access({ hasAnyPermission: () => false }))).toBe(false)
    expect(menuEntryAllowed(templates, access({ hasAnyPermission: p => !!p?.includes('vm.create'), hasGlobalPermission: () => false }))).toBe(true)
  })

  it('never list an entry for an option that is not there, even where unlicensed entries show locked', () => {
    const without = admin({ hasFeature: () => false })
    expect(menuEntryAllowed(templates, without)).toBe(false)
    expect(menuEntryAllowed(templates, without, { feature: false })).toBe(false)
  })
})

describe('menuSectionAllowed', () => {
  it('shows no section header before the rights are known', () => {
    expect(menuSectionAllowed({}, access({ ready: false }))).toBe(false)
  })

  it('checks only the section permissions', () => {
    expect(menuSectionAllowed({}, access())).toBe(true)
    expect(menuSectionAllowed({ permissions: ['vm.view'] }, access())).toBe(true)
    expect(menuSectionAllowed({ permissions: ['admin.users'] }, access())).toBe(false)
  })
})
