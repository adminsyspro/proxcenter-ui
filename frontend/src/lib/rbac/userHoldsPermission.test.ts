/**
 * userHoldsPermission (roadmap#298): checkPermission's two passes for a user
 * named by id, read outside any browser request (the rights behind an open
 * console). Mock-based, no Postgres.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  resolveVmMeta: vi.fn(),
  prisma: {
    rbacUserRole: { findFirst: vi.fn(), findMany: vi.fn() },
    rbacUserPermission: { findMany: vi.fn() },
  } as any,
}))

vi.mock('@/lib/db/prisma', () => ({ prisma: m.prisma }))
vi.mock('@/lib/auth/principal', () => ({ getPrincipal: vi.fn(), rejectionToResponse: vi.fn() }))
vi.mock('@/lib/cache/vmMetaCache', () => ({ resolveVmMeta: (...a: unknown[]) => m.resolveVmMeta(...a) }))
vi.mock('@/lib/cache/inventoryCache', () => ({ getTenantInventoriesFromCache: vi.fn() }))
vi.mock('@/lib/tenant', () => ({ DEFAULT_TENANT_ID: 'default', getTenantConnectionIds: vi.fn() }))

import { userHoldsPermission } from './index'

const VM = 'conn-1:pve1:qemu:100'

function grantRole(permissions: string[], scopeType = 'global', scopeTarget: string | null = null) {
  m.prisma.rbacUserRole.findMany.mockResolvedValue([{
    scopeType, scopeTarget,
    role: { defaultScopes: null, permissions: permissions.map((name) => ({ permission: { name } })) },
  }])
}

beforeEach(() => {
  vi.clearAllMocks()
  m.prisma.rbacUserRole.findFirst.mockResolvedValue(null)
  m.prisma.rbacUserRole.findMany.mockResolvedValue([])
  m.prisma.rbacUserPermission.findMany.mockResolvedValue([])
  m.resolveVmMeta.mockReturnValue(null)
})

describe('userHoldsPermission', () => {
  it('reads the grants of the named user in the named tenant', async () => {
    grantRole(['node.console'])
    expect(await userHoldsPermission('u1', 'acme', 'node.console', 'connection', 'conn-1')).toBe(true)
    expect(m.prisma.rbacUserRole.findMany.mock.calls[0][0].where).toMatchObject({ userId: 'u1', tenantId: 'acme' })
  })

  it('answers false once the right is gone', async () => {
    grantRole(['vm.view'])
    expect(await userHoldsPermission('u1', 'default', 'vm.console', 'vm', VM)).toBe(false)
  })

  it('holds for a super admin', async () => {
    m.prisma.rbacUserRole.findFirst.mockResolvedValue({ id: 'r' })
    expect(await userHoldsPermission('u1', 'default', 'vm.console', 'vm', VM)).toBe(true)
  })

  it('tries the tag and pool scopes of a VM as a second pass', async () => {
    grantRole(['vm.console'], 'tag', 'prod')
    m.resolveVmMeta.mockReturnValue({ tags: ['prod'] })
    expect(await userHoldsPermission('u1', 'default', 'vm.console', 'vm', VM)).toBe(true)
    expect(m.resolveVmMeta).toHaveBeenCalledWith(VM, 'default')
    m.resolveVmMeta.mockReturnValue({ tags: ['dev'] })
    expect(await userHoldsPermission('u1', 'default', 'vm.console', 'vm', VM)).toBe(false)
    m.resolveVmMeta.mockReturnValue(null)
    expect(await userHoldsPermission('u1', 'default', 'vm.console', 'vm', VM)).toBe(false)
  })

  it('makes no second pass for anything but a VM', async () => {
    grantRole(['node.console'], 'tag', 'prod')
    expect(await userHoldsPermission('u1', 'default', 'node.console', 'connection', 'conn-1')).toBe(false)
    expect(m.resolveVmMeta).not.toHaveBeenCalled()
  })
})
