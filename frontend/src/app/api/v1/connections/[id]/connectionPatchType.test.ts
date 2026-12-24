import { beforeEach, describe, expect, it, vi } from 'vitest'

import { callRoute } from '../../../../../__tests__/setup/route-test'

const { findUniqueMock, updateMock, checkPermissionMock, hasServerFeatureMock } = vi.hoisted(() => ({
  findUniqueMock: vi.fn(),
  updateMock: vi.fn(),
  checkPermissionMock: vi.fn(),
  hasServerFeatureMock: vi.fn(),
}))

// Whose client is picked is covered by lib/connections/ownerPrisma.routes.db.test.ts.
vi.mock('@/lib/connections/ownerPrisma', async () => ({ getConnectionOwnerPrisma: (await import('@/lib/tenant')).getSessionPrisma }))
vi.mock('@/lib/tenant', () => ({
  getSessionPrisma: async () => ({ connection: { findUnique: findUniqueMock, update: updateMock } }),
  getCurrentTenantId: async () => 'default',
}))
vi.mock('@/lib/db/prisma', () => ({ prisma: { connection: { findUnique: vi.fn() } } }))
vi.mock('@/lib/rbac', () => ({
  checkPermission: () => checkPermissionMock(),
  PERMISSIONS: { CONNECTION_MANAGE: 'connection.manage' },
}))
vi.mock('@/lib/vdc/scope', () => ({ getVdcScope: async () => null }))
vi.mock('@/lib/crypto/secret', () => ({ encryptSecret: (s: string) => `enc:${s}`, decryptSecret: (s: string) => s }))
vi.mock('@/lib/schemas', () => ({ updateConnectionSchema: { safeParse: (b: any) => ({ success: true, data: b }) } }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: vi.fn() }))
vi.mock('@/lib/proxmox/discoverNodeIps', () => ({ discoverNodeIps: vi.fn() }))
vi.mock('@/lib/orchestrator/client', () => ({ orchestratorFetch: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/audit', () => ({ audit: vi.fn() }))
vi.mock('@/lib/connections/getConnection', () => ({ invalidateConnectionCache: vi.fn() }))
vi.mock('@/lib/cache/inventoryCache', () => ({ invalidateInventoryCache: vi.fn() }))
vi.mock('@/lib/auth/requireEnterprise', () => ({ hasServerFeature: (id: string) => hasServerFeatureMock(id) }))

beforeEach(() => {
  checkPermissionMock.mockReset().mockResolvedValue(null)
  findUniqueMock.mockReset()
  updateMock.mockReset().mockResolvedValue({ id: 'pve-1' })
  hasServerFeatureMock.mockReset().mockResolvedValue(true)
})

describe('PATCH /api/v1/connections/[id] type immutability', () => {
  it('rejects a type change with 400', async () => {
    findUniqueMock.mockResolvedValue({ type: 'pve' })
    const { PATCH } = await import('./route')
    const res = await callRoute(PATCH, { method: 'PATCH', params: { id: 'pve-1' }, body: { type: 'pbs' } })
    expect(res.status).toBe(400)
    expect(updateMock).not.toHaveBeenCalled()
  })

  it('allows a PATCH that repeats the same type', async () => {
    findUniqueMock.mockResolvedValue({ type: 'pve' })
    const { PATCH } = await import('./route')
    const res = await callRoute(PATCH, { method: 'PATCH', params: { id: 'pve-1' }, body: { type: 'pve', name: 'renamed' } })
    expect(res.status).toBe(200)
    expect(updateMock).toHaveBeenCalled()
  })
})

describe('PATCH /api/v1/connections/[id] warm zeroing cap (roadmap#45)', () => {
  const patch = async (id: string, body: any) => {
    const { PATCH } = await import('./route')
    return callRoute(PATCH, { method: 'PATCH', params: { id }, body })
  }

  it('sets and clears the cap of a PVE connection on Enterprise', async () => {
    findUniqueMock.mockResolvedValue({ type: 'pve' })
    expect((await patch('pve-1', { warmZeroRateLimitMBps: 200 })).status).toBe(200)
    expect(updateMock.mock.calls[0][0].data.warmZeroRateLimitMBps).toBe(200)
    expect(hasServerFeatureMock).toHaveBeenCalledWith('vmware_migration')

    expect((await patch('pve-1', { warmZeroRateLimitMBps: null })).status).toBe(200)
    expect(updateMock.mock.calls[1][0].data.warmZeroRateLimitMBps).toBeNull()
  })

  it('ignores it on Community and on a connection that is not PVE', async () => {
    hasServerFeatureMock.mockResolvedValue(false)
    findUniqueMock.mockResolvedValue({ type: 'pve' })
    await patch('pve-1', { warmZeroRateLimitMBps: 200, name: 'x' })
    expect(updateMock.mock.calls[0][0].data).not.toHaveProperty('warmZeroRateLimitMBps')

    hasServerFeatureMock.mockResolvedValue(true)
    findUniqueMock.mockResolvedValue({ type: 'vmware' })
    await patch('vc-1', { warmZeroRateLimitMBps: 200, name: 'x' })
    expect(updateMock.mock.calls[1][0].data).not.toHaveProperty('warmZeroRateLimitMBps')
  })
})

describe('PATCH /api/v1/connections/[id] migration limits (ui#1332)', () => {
  const patch = async (id: string, body: any) => {
    const { PATCH } = await import('./route')
    return callRoute(PATCH, { method: 'PATCH', params: { id }, body })
  }
  const limits = { migrationMaxParallel: 12, migrationMaxPerNode: 3, migrationMaxPerSourceHost: 6 }

  it('stores the sync interval on a VMware or XCP-ng source, not on a PVE target', async () => {
    findUniqueMock.mockResolvedValue({ type: 'xcpng' })
    expect((await patch('xo-1', { migrationSyncIntervalSec: 900 })).status).toBe(200)
    expect(updateMock.mock.calls[0][0].data).toMatchObject({ migrationSyncIntervalSec: 900 })

    findUniqueMock.mockResolvedValue({ type: 'vmware' })
    expect((await patch('vc-1', { migrationSyncIntervalSec: null })).status).toBe(200)
    expect(updateMock.mock.calls[1][0].data).toMatchObject({ migrationSyncIntervalSec: null })

    findUniqueMock.mockResolvedValue({ type: 'pve' })
    expect((await patch('pve-1', { migrationSyncIntervalSec: 900, name: 'x' })).status).toBe(200)
    expect(updateMock.mock.calls[2][0].data).not.toHaveProperty('migrationSyncIntervalSec')
  })

  it('stores the cluster and per-node limits on a PVE connection, the per-host limit on a VMware one', async () => {
    findUniqueMock.mockResolvedValue({ type: 'pve' })
    expect((await patch('pve-1', limits)).status).toBe(200)
    expect(updateMock.mock.calls[0][0].data).toMatchObject({ migrationMaxParallel: 12, migrationMaxPerNode: 3 })
    expect(updateMock.mock.calls[0][0].data).not.toHaveProperty('migrationMaxPerSourceHost')

    findUniqueMock.mockResolvedValue({ type: 'vmware' })
    expect((await patch('vc-1', limits)).status).toBe(200)
    expect(updateMock.mock.calls[1][0].data).toMatchObject({ migrationMaxPerSourceHost: 6 })
    expect(updateMock.mock.calls[1][0].data).not.toHaveProperty('migrationMaxParallel')
  })

  it('stores the per-host copy rate cap on a VMware or XCP-ng source, not on a PVE target', async () => {
    findUniqueMock.mockResolvedValue({ type: 'vmware' })
    expect((await patch('vc-1', { migrationCopyRateLimitPerHostMBps: 50 })).status).toBe(200)
    expect(updateMock.mock.calls[0][0].data).toMatchObject({ migrationCopyRateLimitPerHostMBps: 50 })

    findUniqueMock.mockResolvedValue({ type: 'xcpng' })
    expect((await patch('xo-1', { migrationCopyRateLimitPerHostMBps: 0 })).status).toBe(200)
    expect(updateMock.mock.calls[1][0].data).toMatchObject({ migrationCopyRateLimitPerHostMBps: null })

    findUniqueMock.mockResolvedValue({ type: 'pve' })
    expect((await patch('pve-1', { migrationCopyRateLimitPerHostMBps: 50, name: 'x' })).status).toBe(200)
    expect(updateMock.mock.calls[2][0].data).not.toHaveProperty('migrationCopyRateLimitPerHostMBps')
  })

  it('puts a limit back to its default with null, and ignores the limits on Community', async () => {
    findUniqueMock.mockResolvedValue({ type: 'pve' })
    await patch('pve-1', { migrationMaxPerNode: null })
    expect(updateMock.mock.calls[0][0].data.migrationMaxPerNode).toBeNull()

    hasServerFeatureMock.mockResolvedValue(false)
    await patch('pve-1', { ...limits, name: 'x' })
    expect(updateMock.mock.calls[1][0].data).not.toHaveProperty('migrationMaxParallel')
  })
})

describe('PATCH /api/v1/connections/[id] integrity settings (roadmap#1)', () => {
  it('stores the post-copy integrity settings of a PVE connection on Enterprise only', async () => {
    const { PATCH } = await import('./route')
    findUniqueMock.mockResolvedValue({ type: 'pve' })
    await callRoute(PATCH, { method: 'PATCH', params: { id: 'pve-1' }, body: { integrityCheckEnabled: false, integrityRegionCount: 2, integrityRegionSizeMiB: 16 } })
    expect(updateMock.mock.calls[0][0].data).toMatchObject({ integrityCheckEnabled: false, integrityRegionCount: 2, integrityRegionSizeMiB: 16 })

    hasServerFeatureMock.mockResolvedValue(false)
    await callRoute(PATCH, { method: 'PATCH', params: { id: 'pve-1' }, body: { integrityCheckEnabled: false, name: 'x' } })
    expect(updateMock.mock.calls[1][0].data).not.toHaveProperty('integrityCheckEnabled')
  })
})

describe('PATCH /api/v1/connections/[id] ceph-exporter port', () => {
  const patch = async (id: string, body: any) => {
    const { PATCH } = await import('./route')
    return callRoute(PATCH, { method: 'PATCH', params: { id }, body })
  }

  it('writes the port of a PVE connection and forgets its cached node addresses', async () => {
    const exporter = await import('@/lib/ceph/exporter')
    await exporter.getNodeIps('pve-1', async () => [{ type: 'node', name: 'n1', ip: '10.0.0.1' }])
    const load = vi.fn().mockResolvedValue([{ type: 'node', name: 'n1', ip: '10.0.0.2' }])
    findUniqueMock.mockResolvedValue({ type: 'pve' })
    expect((await patch('pve-1', { cephExporterPort: 9100 })).status).toBe(200)
    expect(updateMock.mock.calls[0][0].data.cephExporterPort).toBe(9100)
    expect((await exporter.getNodeIps('pve-1', load)).get('n1')).toBe('10.0.0.2')
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('does not write it on a connection that is not PVE', async () => {
    findUniqueMock.mockResolvedValue({ type: 'pbs' })
    expect((await patch('pbs-1', { cephExporterPort: 9100, name: 'x' })).status).toBe(200)
    expect(updateMock.mock.calls[0][0].data).not.toHaveProperty('cephExporterPort')
  })
})
