import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  tenantId: vi.fn<() => Promise<string>>(),
  findUnique: vi.fn(),
  checkPermission: vi.fn(),
}))

// A tenant client is stood in for by the tenant it is scoped to.
vi.mock('@/lib/tenant', () => ({
  DEFAULT_TENANT_ID: 'default',
  getCurrentTenantId: m.tenantId,
  getTenantPrisma: (tenantId: string) => ({ scopedTo: tenantId }),
}))
vi.mock('@/lib/db/prisma', () => ({ prisma: { fleet: true, connection: { findUnique: m.findUnique } } }))
vi.mock('@/lib/rbac', () => ({ checkPermission: m.checkPermission }))

import { getConnectionOwnerPrisma, getFleetPrisma } from './ownerPrisma'

beforeEach(() => {
  m.tenantId.mockReset().mockResolvedValue('default')
  m.findUnique.mockReset().mockResolvedValue({ tenantId: 'msp-1' })
  m.checkPermission.mockReset().mockResolvedValue(null)
})

describe('getConnectionOwnerPrisma', () => {
  it('gives the provider the client of the MSP tenant that owns the connection', async () => {
    expect(await getConnectionOwnerPrisma('c1', 'connection.manage')).toEqual({ scopedTo: 'msp-1' })
    expect(m.checkPermission).toHaveBeenCalledWith('connection.manage', 'connection', 'c1')
  })

  it('checks a backup server under its own resource type', async () => {
    await getConnectionOwnerPrisma('pbs-1', 'node.manage', 'pbs')
    expect(m.checkPermission).toHaveBeenCalledWith('node.manage', 'pbs', 'pbs-1')
  })

  it('keeps a provider user without the right on that connection in the provider tenant', async () => {
    m.checkPermission.mockResolvedValue(new Response(null, { status: 403 }))
    expect(await getConnectionOwnerPrisma('c1', 'connection.manage')).toEqual({ scopedTo: 'default' })
  })

  it.each([['a pool connection', { tenantId: 'default' }], ['an unknown connection', null]])('stays in the provider tenant for %s', async (_label, row) => {
    m.findUnique.mockResolvedValue(row)
    expect(await getConnectionOwnerPrisma('c1', 'connection.manage')).toEqual({ scopedTo: 'default' })
    expect(m.checkPermission).not.toHaveBeenCalled()
  })

  it('never leaves the tenant of a customer session, whoever owns the connection', async () => {
    m.tenantId.mockResolvedValue('msp-2')
    expect(await getConnectionOwnerPrisma('c1', 'connection.manage')).toEqual({ scopedTo: 'msp-2' })
    expect(m.findUnique).not.toHaveBeenCalled()
  })
})

describe('getFleetPrisma', () => {
  it('reads the whole fleet for the provider only', async () => {
    expect(await getFleetPrisma()).toMatchObject({ fleet: true })
    m.tenantId.mockResolvedValue('msp-2')
    expect(await getFleetPrisma()).toEqual({ scopedTo: 'msp-2' })
  })
})
