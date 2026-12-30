import { beforeEach, describe, expect, it, vi } from 'vitest'

const findUnique = vi.hoisted(() => vi.fn<(args: unknown) => Promise<{ operatingModel: string } | null>>())

vi.mock('@/lib/db/prisma', () => ({ prisma: { tenant: { findUnique } } }))
vi.mock('@/lib/audit', () => ({ audit: vi.fn() }))

import { vdcTenantScopeRefusal } from './mint'

beforeEach(() => findUnique.mockReset())

describe('vdcTenantScopeRefusal', () => {
  it('refuses mcp:use on the token of a vDC tenant, naming the scope', async () => {
    findUnique.mockResolvedValue({ operatingModel: 'iaas' })
    expect(await vdcTenantScopeRefusal(['vms:read', 'mcp:use'], 'acme')).toMatchObject({ status: 400, body: { scope: 'mcp:use' } })
    expect(await vdcTenantScopeRefusal(['vms:read'], 'acme')).toBeNull()
  })

  it('accepts it for the provider and for an MSP tenant', async () => {
    findUnique.mockResolvedValue({ operatingModel: 'msp' })
    expect(await vdcTenantScopeRefusal(['mcp:use'], 'acme')).toBeNull()
    expect(await vdcTenantScopeRefusal(['mcp:use'], 'default')).toBeNull()
  })

  it('refuses it for a tenant it cannot find', async () => {
    findUnique.mockResolvedValue(null)
    expect(await vdcTenantScopeRefusal(['mcp:use'], 'gone')).not.toBeNull()
  })
})
