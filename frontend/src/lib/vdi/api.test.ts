/**
 * roadmap#285: the desktop row of the admin carries the guest's figures from
 * the inventory cache, none when the guest or the cache is missing.
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/db/prisma', () => ({ prisma: {} }))

import { desktopView, patchFitsPool, poolCreateSchema, poolPatchSchema, rdpRuleChanges } from './api'
import { APPS_LIMITS, isApps } from './appsPool'

const GIB = 1024 ** 3
const row = { id: 'd1', poolId: 'p1', vmid: 121, node: 'pve1', name: 'vdi-1', state: 'ready', assignedVdiUserId: null, lastSessionEndAt: null, error: null, createdAt: new Date(0), prepStep: null, rdpCertFingerprint: null, windowsAccount: null, maintenanceAt: null, updateId: null, serverSeenAt: null, serverInfo: null, ruleError: null, rdpSourcesError: null, updatedAt: new Date(0) }

describe('desktopView', () => {
  it('says that the rules of the pool cannot be applied to it', () => {
    expect(desktopView(row, null).ruleError).toBeNull()
    expect(desktopView({ ...row, ruleError: 'agent_silent' }, null).ruleError).toBe('agent_silent')
  })

  it('says that who may reach it could not be written, and from where somebody is connected', () => {
    expect(desktopView(row, null).sourcesError).toBeNull()
    expect(desktopView({ ...row, rdpSourcesError: 'not_written' }, null).sourcesError).toEqual({ code: 'not_written', address: null })
    expect(desktopView({ ...row, rdpSourcesError: 'elsewhere 10.0.0.7' }, null).sourcesError).toEqual({ code: 'elsewhere', address: '10.0.0.7' })
  })

  it('reports the power and the figures of the guest', () => {
    const guests = new Map([[121, { node: 'pve1', status: 'running', template: false, cpu: 0.25, maxcpu: 4, mem: 2 * GIB, maxmem: 8 * GIB }]])
    expect(desktopView(row, guests)).toMatchObject({ power: 'running', cpu: 0.25, maxcpu: 4, mem: 2 * GIB, maxmem: 8 * GIB })
  })

  it('has null figures when the inventory cannot be read', () => {
    expect(desktopView(row, null)).toMatchObject({ power: 'unknown', cpu: null, maxcpu: null, mem: null, maxmem: null })
  })

  it('has null figures when the guest is not in the inventory', () => {
    expect(desktopView(row, new Map())).toMatchObject({ power: 'unknown', cpu: null, maxcpu: null, mem: null, maxmem: null })
  })

  it('says where the preparation is, and that a desktop can be opened over RDP once it is over', () => {
    expect(desktopView(row, null)).toMatchObject({ prepStep: null, rdpReady: false })
    expect(desktopView({ ...row, prepStep: 'stop', rdpCertFingerprint: 'sha256:x' }, null)).toMatchObject({ prepStep: 'stop', rdpReady: false })
    expect(desktopView({ ...row, rdpCertFingerprint: 'sha256:x' }, null)).toMatchObject({ prepStep: null, rdpReady: true })
  })

  it.each(['rdp_role_failed', 'rdp_stop_timeout', 'vm_missing'])('does not say of one in error that it can be opened, its certificate stored: %s', (error) => {
    expect(desktopView({ ...row, state: 'error', error, rdpCertFingerprint: 'sha256:x' }, null)).toMatchObject({ prepStep: null, rdpReady: false })
  })

  it('keeps the Windows account, the SID and the certificate to itself', () => {
    const secrets = { windowsAccount: 'secret-1', windowsPasswordEnc: 'secret-2', machineSid: 'secret-3', rdpCertFingerprint: 'secret-4' }
    expect(JSON.stringify(desktopView({ ...row, ...secrets }, null))).not.toMatch(/secret-|windowsAccount|windowsPassword|machineSid|ertFingerprint/)
  })

  it('says the domain account of the user, in a pool with a domain only', () => {
    const d = { ...row, windowsAccount: 'alice' }
    expect(desktopView(d, null).domainAccount).toBeNull()
    expect(desktopView(d, null, undefined, { type: 'persistent', domainId: null }).domainAccount).toBeNull()
    expect(desktopView(d, null, undefined, { type: 'persistent', domainId: 'dom1' }).domainAccount).toBe('alice')
  })

  it('says of a server how it stood at the last look, and nothing of the kind of a desktop', () => {
    const info = { sessions: [], trialDays: 12, roleInService: true, overridden: [], welcomeMessage: false }
    const apps = { type: 'apps', domainId: 'dom1' }
    const d = { ...row, maintenanceAt: new Date(1), serverSeenAt: new Date(2), serverInfo: info }
    expect(desktopView(d, null, undefined, apps).server).toEqual({ maintenance: true, updating: false, seenAt: new Date(2).toISOString(), changedAt: new Date(0).toISOString(), info })
    expect(desktopView({ ...d, updateId: 'u1' }, null, undefined, apps).server?.updating).toBe(true)
    expect(desktopView(row, null, undefined, apps).server).toEqual({ maintenance: false, updating: false, seenAt: null, changedAt: new Date(0).toISOString(), info: null })
    for (const serverInfo of [[], 'x', 3, {}, { sessions: 'x' }]) expect(desktopView({ ...d, serverInfo }, null, undefined, apps).server?.info).toBeNull()
    expect(desktopView(d, null, undefined, { ...apps, type: 'persistent' }).server).toBeNull()
    expect(desktopView(d, null).server).toBeNull()
  })

  it('carries the kind of the realm of the user', () => {
    const users = new Map([['u1', { email: 'c@x', displayName: null, realmName: 'Keycloak banc', realmKind: 'oidc' as const }]])
    expect(desktopView({ ...row, assignedVdiUserId: 'u1' }, null, users).assignedVdiUser).toMatchObject({ realmName: 'Keycloak banc', realmKind: 'oidc' })
    expect(desktopView({ ...row, assignedVdiUserId: 'u1' }, null, new Map([['u1', { email: 'c@x', displayName: null }]])).assignedVdiUser).toMatchObject({ realmKind: null })
  })
})

describe('pool schemas', () => {
  const base = {
    name: 'sales', connectionId: 'c1', templateVmid: 100, templateNode: 'pve1', namePattern: 'vdi-{n}',
    minSize: 0, maxSize: 3, spareCount: 1, enabled: true,
  }

  it('takes no protocols, on create nor on update: a pool offers RDP', () => {
    expect(poolCreateSchema.safeParse(base).success).toBe(true)
    for (const protocols of [['rdp'], ['novnc', 'spice'], []]) {
      expect(poolCreateSchema.safeParse({ ...base, protocols }).success, protocols.join()).toBe(false)
      expect(poolPatchSchema.safeParse({ protocols }).success, protocols.join()).toBe(false)
    }
  })

  it('refuses the SSH port a pool had, on create and on update', () => {
    expect(poolCreateSchema.safeParse({ ...base, sshPort: 22 }).success).toBe(false)
    expect(poolPatchSchema.safeParse({ sshPort: 22 }).success).toBe(false)
  })

  it('takes at most 16 desktop networks, none by default', () => {
    const networks = (n: number) => Array.from({ length: n }, (_, i) => `10.42.${i}.0/24`)
    const none = poolCreateSchema.safeParse(base)
    expect(none.success && none.data.desktopNetworks).toEqual([])
    expect(poolCreateSchema.safeParse({ ...base, desktopNetworks: networks(16) }).success).toBe(true)
    expect(poolCreateSchema.safeParse({ ...base, desktopNetworks: networks(17) }).success).toBe(false)
    expect(poolPatchSchema.safeParse({ desktopNetworks: networks(17) }).success).toBe(false)
    const untouched = poolPatchSchema.safeParse({ name: 'x' })
    expect(untouched.success && untouched.data).toEqual({ name: 'x' })
  })
})

describe('pool schemas of applications servers', () => {
  const apps = { type: 'apps', name: 'office', connectionId: 'c1', templateVmid: 100, templateNode: 'pve1', namePattern: 'app-{n}', serverCount: 2, domainId: 'dom1' }
  const desktops = { name: 'sales', connectionId: 'c1', templateVmid: 100, templateNode: 'pve1', namePattern: 'vdi-{n}', minSize: 0, maxSize: 3, spareCount: 1 }

  it('reads a pool without a type as one of desktops', () => {
    expect(poolCreateSchema.parse(desktops)).toMatchObject({ type: 'persistent', minSize: 0 })
    expect(poolCreateSchema.parse({ ...desktops, type: 'persistent' })).toMatchObject({ type: 'persistent' })
    expect(isApps({ type: 'persistent' })).toBe(false)
    expect(isApps({ type: 'apps' })).toBe(true)
  })

  it('takes servers and sessions, ten per server by default, and no licence server', () => {
    expect(APPS_LIMITS).toEqual({ servers: 20, apps: 50, sessions: 100, defaultSessions: 10, build: 17763, trialWarningDays: 14 })
    expect(poolCreateSchema.parse(apps)).toMatchObject({ type: 'apps', serverCount: 2, sessionsPerServer: 10, licenseServer: null, maxConcurrentPerNode: 2, enabled: true, desktopNetworks: [] })
    expect(poolCreateSchema.parse({ ...apps, licenseServer: 'LIC.corp.test' })).toMatchObject({ licenseServer: 'lic.corp.test' })
  })

  it.each([
    [{ serverCount: 0 }], [{ serverCount: 21 }], [{ sessionsPerServer: 0 }], [{ sessionsPerServer: 101 }],
    [{ licenseServer: 'lic corp' }], [{ licenseServer: 'lic:135' }], [{ minSize: 1 }], [{ maxSize: 1 }], [{ spareCount: 0 }], [{ type: 'floating' }],
  ])('refuses %j', (over) => {
    expect(poolCreateSchema.safeParse({ ...apps, ...over }).success).toBe(false)
  })

  it('refuses the fields of applications on a pool of desktops', () => {
    for (const over of [{ serverCount: 1 }, { sessionsPerServer: 10 }, { licenseServer: null }]) {
      expect(poolCreateSchema.safeParse({ ...desktops, ...over }).success).toBe(false)
    }
  })

  it('gives a new pool the rules of its type: nothing for desktops, what the servers had before for applications', () => {
    expect(poolCreateSchema.parse(desktops)).toMatchObject({ idleMinutes: null, signOutMinutes: null, powerPolicy: 'none', allowRestart: true })
    expect(poolCreateSchema.parse(apps)).toMatchObject({ idleMinutes: null, signOutMinutes: 120, appsSignOutMinutes: 1 })
    expect(poolCreateSchema.parse({ ...apps, signOutMinutes: null, appsSignOutMinutes: 0 })).toMatchObject({ signOutMinutes: null, appsSignOutMinutes: 0 })
  })

  it.each([
    { idleMinutes: 0 }, { idleMinutes: 14 }, { idleMinutes: 481 }, { idleMinutes: 15.5 }, { signOutMinutes: 1 }, { signOutMinutes: 481 }, { signOutMinutes: -1 }, { signOutMinutes: '15' },
    { powerPolicy: 'suspend' }, { powerPolicy: null }, { allowRestart: null }, { appsSignOutMinutes: 16 }, { appsSignOutMinutes: -1 },
  ])('refuses the rule %j, for a new pool as in a change', over => {
    expect(poolPatchSchema.safeParse(over).success).toBe(false)
    expect(poolCreateSchema.safeParse({ ...('appsSignOutMinutes' in over ? apps : desktops), ...over }).success).toBe(false)
  })

  it('gives a new pool what goes in and nothing that goes out, and no files where the clipboard does not go', () => {
    const fresh = { clipboardToDesktop: true, clipboardFromDesktop: false, filesToDesktop: true, filesFromDesktop: false, printing: false }
    for (const pool of [desktops, apps]) {
      expect(poolCreateSchema.parse(pool)).toMatchObject(fresh)
      expect(poolCreateSchema.safeParse({ ...pool, filesFromDesktop: true }).success).toBe(false)
      expect(poolCreateSchema.safeParse({ ...pool, clipboardToDesktop: false }).success).toBe(false)
      expect(poolCreateSchema.safeParse({ ...pool, clipboardToDesktop: false, filesToDesktop: false }).success).toBe(true)
    }
    expect(poolPatchSchema.parse({ printing: true })).toEqual({ printing: true })
    expect(poolPatchSchema.safeParse({ printing: 'yes' }).success).toBe(false)
    expect(poolPatchSchema.parse({ watermark: ['date', 'user', 'user'] })).toEqual({ watermark: ['user', 'date'] })
    for (const type of ['apps', 'persistent']) expect(patchFitsPool({ type }, fresh)).toBe(true)
  })

  it('never takes a type in a change', () => {
    for (const type of ['apps', 'persistent']) expect(poolPatchSchema.safeParse({ type }).success).toBe(false)
  })

  it('says which changes fit which type of pool', () => {
    for (const patch of [{ serverCount: 2 }, { sessionsPerServer: 5 }, { licenseServer: null }, { appsSignOutMinutes: 5 }]) {
      expect(patchFitsPool({ type: 'apps' }, patch)).toBe(true)
      expect(patchFitsPool({ type: 'persistent' }, patch)).toBe(false)
    }
    for (const patch of [{ minSize: 1 }, { maxSize: 2 }, { spareCount: 0 }, { powerPolicy: 'always_on' as const }, { allowRestart: false }]) {
      expect(patchFitsPool({ type: 'apps' }, patch)).toBe(false)
      expect(patchFitsPool({ type: 'persistent' }, patch)).toBe(true)
    }
    for (const type of ['apps', 'persistent']) expect(patchFitsPool({ type }, { name: 'x', enabled: false, maxConcurrentPerNode: 1, idleMinutes: 15, signOutMinutes: 0 })).toBe(true)
  })
})

describe('rdpRuleChanges', () => {
  const stored = { desktopNetworks: ['10.1.0.0/24'], namePattern: 'vdi-{n}', maxSize: 3, domainId: 'dom1' }
  const none = { networks: false, template: false, names: false }

  it('looks at every rule again for another domain, and at none for the same', () => {
    expect(rdpRuleChanges(stored, { domainId: 'dom2' })).toEqual({ networks: true, template: true, names: true })
    expect(rdpRuleChanges(stored, { domainId: null })).toEqual({ networks: true, template: true, names: true })
    expect(rdpRuleChanges(stored, { domainId: 'dom1' })).toEqual(none)
    expect(rdpRuleChanges(stored, {})).toEqual(none)
  })
})
