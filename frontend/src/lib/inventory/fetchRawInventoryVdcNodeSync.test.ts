import { beforeEach, describe, expect, it, vi } from 'vitest'

// The inventory hands the node list it already read to the vDC node sync, so
// a node that joined a cluster after its vDCs were created joins them too.
const { pveFetchMock, findManyMock, syncMock } = vi.hoisted(() => ({
  pveFetchMock: vi.fn(),
  findManyMock: vi.fn(),
  syncMock: vi.fn(),
}))

vi.mock('@/lib/tenant', () => ({
  getSessionPrisma: async () => ({ connection: { findMany: findManyMock } }),
  getCurrentTenantId: async () => 'default',
}))
vi.mock('@/lib/db/prisma', () => ({ prisma: { connection: { findMany: findManyMock } } }))
vi.mock('@/lib/connections/getConnection', () => ({
  getConnectionById: async (id: string) => ({ id }),
  getPbsConnectionById: async (id: string) => ({ id }),
}))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: (...a: unknown[]) => pveFetchMock(...a) }))
vi.mock('@/lib/proxmox/pbs-client', () => ({ pbsFetch: async () => [] }))
vi.mock('@/lib/vdc/nodeSync', () => ({ syncVdcNodesWithCluster: (...a: unknown[]) => syncMock(...a) }))

import { fetchRawInventory } from './fetchRawInventory'

let nodes: Array<{ node: string; status: string }> = []

beforeEach(() => {
  vi.clearAllMocks()
  nodes = [{ node: 'n1', status: 'online' }, { node: 'n2', status: 'online' }]
  findManyMock.mockImplementation(async ({ where }: { where?: { type?: string } }) =>
    where?.type === 'pve' ? [{ id: 'connA', name: 'Shared', type: 'pve', tenantId: 'default' }] : [])
  pveFetchMock.mockImplementation(async (_c: unknown, path: string) => (path === '/nodes' ? nodes : []))
  syncMock.mockResolvedValue(0)
})

describe('fetchRawInventory: vDC node sync', () => {
  it('hands the cluster node names to the sync, without another /nodes call', async () => {
    await fetchRawInventory({ kind: 'provider' } as any)

    await vi.waitFor(() => expect(syncMock).toHaveBeenCalledWith('connA', ['n1', 'n2']))
    expect(pveFetchMock.mock.calls.filter(([, path]) => path === '/nodes')).toHaveLength(1)
  })

  it('does not call the sync when the node list could not be read', async () => {
    nodes = []

    await fetchRawInventory({ kind: 'provider' } as any)
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(syncMock).not.toHaveBeenCalled()
  })

  it('a failing sync only logs a warning and never fails the inventory', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    syncMock.mockRejectedValue(new Error('db down'))

    const raw = await fetchRawInventory({ kind: 'provider' } as any)

    expect(raw.clusters.map(c => c.id)).toEqual(['connA'])
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith('[inventory] vDC node sync failed for Shared:', 'db down'))
    warn.mockRestore()
  })
})
