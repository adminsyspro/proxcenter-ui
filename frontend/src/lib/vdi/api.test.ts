/**
 * roadmap#285: the desktop row of the admin carries the guest's figures from
 * the inventory cache, none when the guest or the cache is missing.
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/db/prisma', () => ({ prisma: {} }))

import { desktopView } from './api'

const GIB = 1024 ** 3
const row = { id: 'd1', poolId: 'p1', vmid: 121, node: 'pve1', name: 'vdi-1', state: 'ready', assignedVdiUserId: null, lastSessionEndAt: null, error: null, createdAt: new Date(0) }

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

  it('carries the kind of the realm of the user', () => {
    const users = new Map([['u1', { email: 'c@x', displayName: null, realmName: 'Keycloak banc', realmKind: 'oidc' as const }]])
    expect(desktopView({ ...row, assignedVdiUserId: 'u1' }, null, users).assignedVdiUser).toMatchObject({ realmName: 'Keycloak banc', realmKind: 'oidc' })
    expect(desktopView({ ...row, assignedVdiUserId: 'u1' }, null, new Map([['u1', { email: 'c@x', displayName: null }]])).assignedVdiUser).toMatchObject({ realmKind: null })
  })
})
