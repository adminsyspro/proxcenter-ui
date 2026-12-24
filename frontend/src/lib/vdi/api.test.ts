/**
 * roadmap#285: the desktop row of the admin carries the guest's figures from
 * the inventory cache, none when the guest or the cache is missing.
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/db/prisma', () => ({ prisma: {} }))

import { desktopView, poolCreateSchema, poolPatchSchema } from './api'

const GIB = 1024 ** 3
const row = { id: 'd1', poolId: 'p1', vmid: 121, node: 'pve1', name: 'vdi-1', state: 'ready', assignedVdiUserId: null, lastSessionEndAt: null, sshHostKeySource: null, hostKeyStep: null, error: null, createdAt: new Date(0) }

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

  it('says where the SSH host key comes from and which step reads it, never the key', () => {
    const view = desktopView({ ...row, sshHostKey: 'SHA256:x', sshHostKeySource: 'provisioning', hostKeyStep: 'stop' } as any, null)
    expect(view).toMatchObject({ sshHostKeySource: 'provisioning', hostKeyStep: 'stop' })
    expect(JSON.stringify(view)).not.toContain('SHA256:x')
  })

  it('carries the kind of the realm of the user', () => {
    const users = new Map([['u1', { email: 'c@x', displayName: null, realmName: 'Keycloak banc', realmKind: 'oidc' as const }]])
    expect(desktopView({ ...row, assignedVdiUserId: 'u1' }, null, users).assignedVdiUser).toMatchObject({ realmName: 'Keycloak banc', realmKind: 'oidc' })
    expect(desktopView({ ...row, assignedVdiUserId: 'u1' }, null, new Map([['u1', { email: 'c@x', displayName: null }]])).assignedVdiUser).toMatchObject({ realmKind: null })
  })
})

describe('pool schemas and SSH', () => {
  const base = {
    name: 'ssh-pool', connectionId: 'c1', templateVmid: 100, templateNode: 'pve1', namePattern: 'vdi-{n}',
    minSize: 0, maxSize: 3, spareCount: 1, enabled: true,
  }

  it('accepts ssh next to noVNC with its own port', () => {
    const r = poolCreateSchema.safeParse({ ...base, protocols: ['novnc', 'ssh'], sshPort: 2222 })
    expect(r.success).toBe(true)
    expect(r.success && r.data.sshPort).toBe(2222)
  })

  it('accepts the three protocols and defaults the port to 22', () => {
    const r = poolCreateSchema.safeParse({ ...base, protocols: ['novnc', 'spice', 'ssh'] })
    expect(r.success && r.data.sshPort).toBe(22)
  })

  it('rejects a port outside 1..65535, on create and on update', () => {
    for (const sshPort of [0, 70000, -1, 22.5]) {
      expect(poolCreateSchema.safeParse({ ...base, protocols: ['ssh'], sshPort }).success).toBe(false)
      expect(poolPatchSchema.safeParse({ sshPort }).success).toBe(false)
    }
    expect(poolPatchSchema.safeParse({ sshPort: 65535, protocols: ['ssh'] }).success).toBe(true)
  })

  it('takes at most 16 desktop networks, none by default', () => {
    const networks = (n: number) => Array.from({ length: n }, (_, i) => `10.42.${i}.0/24`)
    const none = poolCreateSchema.safeParse({ ...base, protocols: ['novnc'] })
    expect(none.success && none.data.desktopNetworks).toEqual([])
    expect(poolCreateSchema.safeParse({ ...base, protocols: ['ssh'], desktopNetworks: networks(16) }).success).toBe(true)
    expect(poolCreateSchema.safeParse({ ...base, protocols: ['ssh'], desktopNetworks: networks(17) }).success).toBe(false)
    expect(poolPatchSchema.safeParse({ desktopNetworks: networks(17) }).success).toBe(false)
    const untouched = poolPatchSchema.safeParse({ name: 'x' })
    expect(untouched.success && untouched.data).toEqual({ name: 'x' })
  })
})
