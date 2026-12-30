/**
 * Which /settings tabs a user sees. The tenant's own identity provider tab
 * (issue #1289) lives in a customer tenant only, for whoever holds
 * admin.identity there; the existing gates keep their meaning.
 */
import { describe, expect, it } from 'vitest'

import { isSettingsTabVisible } from './tabGating'

const ctx = (over: Record<string, unknown> = {}) => ({
  isSuperAdmin: false,
  isProviderTenant: false,
  licenseLoading: false,
  isEnterprise: true,
  hasFeature: () => true,
  hasPermission: (p: string) => p === 'admin.identity',
  ...over,
})

const identityTab = { requiredFeature: 'oidc', customerTenantPermission: 'admin.identity' }

describe('the tenant identity provider tab', () => {
  it('shows in a customer tenant for a holder of admin.identity', () => {
    expect(isSettingsTabVisible(identityTab, ctx())).toBe(true)
  })

  it('never shows in the provider tenant, super admin included', () => {
    expect(isSettingsTabVisible(identityTab, ctx({ isProviderTenant: true, isSuperAdmin: true, hasPermission: () => true }))).toBe(false)
  })

  it('stays hidden without admin.identity', () => {
    expect(isSettingsTabVisible(identityTab, ctx({ hasPermission: () => false }))).toBe(false)
  })

  it('stays hidden without the licence feature', () => {
    expect(isSettingsTabVisible(identityTab, ctx({ hasFeature: () => false }))).toBe(false)
  })
})

describe('existing gates', () => {
  it('keeps providerOnly to a super admin in the provider tenant', () => {
    expect(isSettingsTabVisible({ providerOnly: true }, ctx({ isSuperAdmin: true, isProviderTenant: true }))).toBe(true)
    expect(isSettingsTabVisible({ providerOnly: true }, ctx({ isSuperAdmin: true }))).toBe(false)
    expect(isSettingsTabVisible({ providerOnly: true }, ctx({ isProviderTenant: true }))).toBe(false)
  })

  it('keeps superAdminOnly to a super admin, whatever the tenant', () => {
    expect(isSettingsTabVisible({ superAdminOnly: true }, ctx({ isSuperAdmin: true }))).toBe(true)
    expect(isSettingsTabVisible({ superAdminOnly: true }, ctx())).toBe(false)
  })

  it('keeps licence-gated tabs visible while the licence loads', () => {
    expect(isSettingsTabVisible({ requiredFeature: 'x' }, ctx({ licenseLoading: true, hasFeature: () => false }))).toBe(true)
  })
})

describe('a provider tab a customer tenant may also reach (API, #1404)', () => {
  const apiTab = { providerOnly: true, orCustomerTenantPermission: 'admin.apitokens' }

  it('shows to the provider super admin, and to a customer tenant holding admin.apitokens', () => {
    expect(isSettingsTabVisible(apiTab, ctx({ isSuperAdmin: true, isProviderTenant: true }))).toBe(true)
    expect(isSettingsTabVisible(apiTab, ctx({ hasPermission: (p: string) => p === 'admin.apitokens' }))).toBe(true)
  })

  it('stays hidden to a customer tenant without it, and to a provider user who is not super admin', () => {
    expect(isSettingsTabVisible(apiTab, ctx({ hasPermission: () => false }))).toBe(false)
    expect(isSettingsTabVisible(apiTab, ctx({ isProviderTenant: true, hasPermission: () => true }))).toBe(false)
  })
})

describe('an option tab (HA, API access): an add-on to the Enterprise edition', () => {
  const haTab = { providerOnly: true, enterpriseOnly: true }
  const provider = { isSuperAdmin: true, isProviderTenant: true }

  it('is hidden in Community, like every Enterprise tab', () => {
    expect(isSettingsTabVisible(haTab, ctx({ ...provider, isEnterprise: false }))).toBe(false)
  })

  it('shows in Enterprise, its upsell inside while the option is missing', () => {
    expect(isSettingsTabVisible(haTab, ctx({ ...provider, hasFeature: () => false }))).toBe(true)
  })

  it('stays visible while the licence loads', () => {
    expect(isSettingsTabVisible(haTab, ctx({ ...provider, isEnterprise: false, licenseLoading: true }))).toBe(true)
  })
})
