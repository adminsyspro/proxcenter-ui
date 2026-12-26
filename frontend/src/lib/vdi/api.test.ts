/**
 * roadmap#285: the desktop row of the admin carries the guest's figures from
 * the inventory cache, none when the guest or the cache is missing.
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/db/prisma', () => ({ prisma: {} }))

import { desktopView, poolCreateSchema, poolPatchSchema, rdpRuleChanges } from './api'

const GIB = 1024 ** 3
const row = { id: 'd1', poolId: 'p1', vmid: 121, node: 'pve1', name: 'vdi-1', state: 'ready', assignedVdiUserId: null, lastSessionEndAt: null, error: null, createdAt: new Date(0), prepStep: null, rdpCertFingerprint: null, windowsAccount: null }

describe('desktopView', () => {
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

  it('keeps the Windows account, the SID and the certificate to itself', () => {
    const secrets = { windowsAccount: 'secret-1', windowsPasswordEnc: 'secret-2', machineSid: 'secret-3', rdpCertFingerprint: 'secret-4' }
    expect(JSON.stringify(desktopView({ ...row, ...secrets }, null))).not.toMatch(/secret-|windowsAccount|windowsPassword|machineSid|ertFingerprint/)
  })

  it('says the domain account of the user, in a pool with a domain only', () => {
    const d = { ...row, windowsAccount: 'CORP\\alice' }
    expect(desktopView(d, null).domainAccount).toBeNull()
    expect(desktopView(d, null, undefined, true).domainAccount).toBe('CORP\\alice')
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

  it('offers noVNC, SPICE and RDP, all three at once, and refuses ssh like any unknown protocol', () => {
    for (const protocols of [['novnc', 'spice'], ['rdp'], ['rdp', 'novnc', 'spice']]) {
      expect(poolCreateSchema.safeParse({ ...base, protocols }).success, protocols.join()).toBe(true)
      expect(poolPatchSchema.safeParse({ protocols }).success, protocols.join()).toBe(true)
    }
    for (const protocols of [['ssh'], ['novnc', 'ssh'], ['vnc'], []]) {
      expect(poolCreateSchema.safeParse({ ...base, protocols }).success, protocols.join()).toBe(false)
      expect(poolPatchSchema.safeParse({ protocols }).success, protocols.join()).toBe(false)
    }
  })

  it('refuses the SSH port a pool had, on create and on update', () => {
    expect(poolCreateSchema.safeParse({ ...base, protocols: ['novnc'], sshPort: 22 }).success).toBe(false)
    expect(poolPatchSchema.safeParse({ sshPort: 22 }).success).toBe(false)
  })

  it('takes at most 16 desktop networks, none by default', () => {
    const networks = (n: number) => Array.from({ length: n }, (_, i) => `10.42.${i}.0/24`)
    const none = poolCreateSchema.safeParse({ ...base, protocols: ['novnc'] })
    expect(none.success && none.data.desktopNetworks).toEqual([])
    expect(poolCreateSchema.safeParse({ ...base, protocols: ['novnc'], desktopNetworks: networks(16) }).success).toBe(true)
    expect(poolCreateSchema.safeParse({ ...base, protocols: ['novnc'], desktopNetworks: networks(17) }).success).toBe(false)
    expect(poolPatchSchema.safeParse({ desktopNetworks: networks(17) }).success).toBe(false)
    const untouched = poolPatchSchema.safeParse({ name: 'x' })
    expect(untouched.success && untouched.data).toEqual({ name: 'x' })
  })
})

describe('rdpRuleChanges', () => {
  const stored = { protocols: ['rdp'], desktopNetworks: ['10.1.0.0/24'], namePattern: 'vdi-{n}', maxSize: 3, domainId: 'dom1' }
  const none = { networks: false, template: false, names: false }

  it('looks at every rule again for another domain, and at none for the same', () => {
    expect(rdpRuleChanges(stored, { domainId: 'dom2' })).toEqual({ networks: true, template: true, names: true })
    expect(rdpRuleChanges(stored, { domainId: null })).toEqual({ networks: true, template: true, names: true })
    expect(rdpRuleChanges(stored, { domainId: 'dom1' })).toEqual(none)
    expect(rdpRuleChanges(stored, {})).toEqual(none)
  })
})
