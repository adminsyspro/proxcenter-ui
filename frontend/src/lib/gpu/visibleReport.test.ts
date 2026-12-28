import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ caller: null as any, gpus: vi.fn() }))

const rows = [{ id: 'c1', name: 'A', tenantId: 'default' }, { id: 'c2', name: 'CUSTOMER-B', tenantId: 'acme' }]

vi.mock('@/lib/db/prisma', () => ({ prisma: { connection: { findMany: async () => rows } } }))
vi.mock('@/lib/tenant', () => ({ getCurrentTenantId: async () => 'default', getSessionPrisma: vi.fn() }))
vi.mock('@/lib/tenant/infraScope', () => ({
  getTenantInfrastructureScope: async () => ({ kind: 'provider' }),
  inventoryConnectionPlan: () => ({ pveClient: 'global', pveConnectionIds: null }),
  maskingScope: () => null,
}))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: async (id: string) => ({ id }) }))
vi.mock('@/lib/rbac', () => ({
  PERMISSIONS: { NODE_VIEW: 'node.view', VM_VIEW: 'vm.view' },
  getRBACContext: async () => h.caller,
  filterNodesByPermission: async (_p: unknown, nodes: unknown[]) => nodes,
  filterVmsByPermission: async (_p: unknown, vms: unknown[]) => vms,
}))
vi.mock('./collect', () => ({ getConnectionGpus: h.gpus }))

import { loadVisibleGpuReport } from './visibleReport'

const snapshot = (connId: string, connectionName: string, over = {}) => ({
  connId, connectionName, error: null, mappingsError: null, guestsError: null, devices: [], allocations: [], configReads: 200,
  nodes: [{ node: 'n1', online: true, error: null }, { node: 'n2', online: false, error: null }],
  generatedAt: new Date().toISOString(),
  ...over,
})

beforeEach(() => {
  h.caller = { isAdmin: false, tenantId: 'default', principal: { kind: 'token', connectionIds: ['c1'] } }
  h.gpus.mockReset().mockImplementation(async (conn: any, c: any) => snapshot(conn.id, c.name))
})

describe('loadVisibleGpuReport', () => {
  it('neither reads nor names a connection outside the token', async () => {
    h.gpus.mockImplementation(async (conn: any, c: any) => snapshot(conn.id, c.name, { error: 'timeout', nodes: [] }))
    const report = await loadVisibleGpuReport()

    expect(h.gpus.mock.calls.map(c => c[0].id)).toEqual(['c1'])
    expect(JSON.stringify(report)).not.toContain('CUSTOMER-B')
  })

  it('reads every connection for a token without that restriction', async () => {
    h.caller = { isAdmin: false, tenantId: 'default', principal: { kind: 'token', connectionIds: null } }
    await loadVisibleGpuReport()
    expect(h.gpus).toHaveBeenCalledTimes(2)
  })

  it('reports the reads it caused, and none for a shared reading', async () => {
    const onRead = vi.fn()
    await loadVisibleGpuReport({ onRead })
    // Three lists, one online node, 200 VM configs.
    expect(onRead).toHaveBeenCalledExactlyOnceWith('c1', 204)

    onRead.mockClear()
    h.gpus.mockResolvedValue(snapshot('c1', 'A', { generatedAt: new Date(Date.now() - 30_000).toISOString() }))
    await loadVisibleGpuReport({ onRead })
    expect(onRead).not.toHaveBeenCalled()
  })
})
