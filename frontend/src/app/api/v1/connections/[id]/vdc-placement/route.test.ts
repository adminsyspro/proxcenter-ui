/**
 * GET /api/v1/connections/[id]/vdc-placement: the host the server picks for a
 * vDC tenant's new guest. Only a vDC tenant asks; the provider and an MSP
 * tenant choose their node themselves.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { callRoute, readJson } from '@/__tests__/setup/route-test'

const { checkPermissionMock, resolveCallerMock, getConnectionByIdMock, pveFetchMock, vdcFindFirstMock } = vi.hoisted(() => ({
  vdcFindFirstMock: vi.fn(),
  checkPermissionMock: vi.fn(),
  resolveCallerMock: vi.fn(),
  getConnectionByIdMock: vi.fn(),
  pveFetchMock: vi.fn(),
}))

vi.mock('@/lib/rbac', () => ({
  checkPermission: (...a: unknown[]) => checkPermissionMock(...a),
  PERMISSIONS: { NODE_VIEW: 'node.view' },
}))
vi.mock('@/lib/tenant/iaasGuard', () => ({ resolveCallerInfraScope: (...a: unknown[]) => resolveCallerMock(...a) }))
vi.mock('@/lib/tenant/infraScope', () => ({
  maskingScope: (infra: any) => (infra?.kind === 'iaas' ? infra.vdcScope : null),
}))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: (...a: unknown[]) => getConnectionByIdMock(...a) }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: (...a: unknown[]) => pveFetchMock(...a) }))
vi.mock('@/lib/db/prisma', () => ({ prisma: { vdc: { findFirst: (...a: unknown[]) => vdcFindFirstMock(...a) } } }))

const iaas = (nodes: string[]) => ({
  ok: true,
  tenantId: 'tenant-a',
  infra: {
    kind: 'iaas',
    vdcScope: {
      connectionIds: new Set(['conn-1']),
      nodesByConnection: new Map([['conn-1', new Set(nodes)]]),
      storagesByConnection: new Map([['conn-1', new Set(['ceph', 'pbs-t'])]]),
    },
  },
})

// What the cluster answers, per path: node load, storages, the vDC zone, node addresses.
let storageRows: unknown[]
let zone: unknown
const STATUS = ['pve1', 'pve2', 'pve3'].map((name, i) => ({ type: 'node', name, ip: `10.0.0.${i + 1}` }))
const everywhere = (storage: string, plugintype: string) =>
  ['pve1', 'pve2', 'pve3'].map(node => ({ type: 'storage', storage, node, status: 'available', plugintype }))

const ROWS = [
  { node: 'pve1', status: 'online', cpu: 0.6, maxcpu: 8, mem: 60, maxmem: 100 },
  { node: 'pve2', status: 'online', cpu: 0.1, maxcpu: 8, mem: 10, maxmem: 100 },
  { node: 'pve3', status: 'online', cpu: 0, maxcpu: 8, mem: 0, maxmem: 100 },
]

let nodeRows: unknown[]

async function get(id = 'conn-1') {
  const { GET } = await import('./route')
  const res = await callRoute(GET as Parameters<typeof callRoute>[0], { params: { id } })
  return { status: res.status, body: await readJson<any>(res) }
}

beforeEach(() => {
  checkPermissionMock.mockReset().mockResolvedValue(null)
  resolveCallerMock.mockReset().mockResolvedValue(iaas(['pve1', 'pve2']))
  getConnectionByIdMock.mockReset().mockResolvedValue({ id: 'conn-1' })
  vdcFindFirstMock.mockReset().mockResolvedValue({ primaryStorage: 'ceph', sdnZoneName: 'zvdc' })
  storageRows = [...everywhere('ceph', 'rbd'), ...everywhere('pbs-t', 'pbs')]
  zone = { type: 'vxlan', peers: '10.0.0.1,10.0.0.2,10.0.0.3' }
  nodeRows = ROWS
  pveFetchMock.mockReset().mockImplementation(async (_c: unknown, path: string) => {
    if (path === '/cluster/resources?type=storage') return storageRows
    if (path.startsWith('/cluster/sdn/zones/')) return zone
    if (path === '/cluster/status') return STATUS
    return nodeRows
  })
})

describe('GET vdc-placement', () => {
  it('answers the least loaded node of the tenant vDC', async () => {
    const { status, body } = await get()

    expect(status).toBe(200)
    expect(body).toEqual({ data: { node: 'pve2' } })
    expect(pveFetchMock).toHaveBeenCalledWith({ id: 'conn-1' }, '/cluster/resources?type=node')
  })

  it('skips the least loaded node when it does not hold the vDC primary storage', async () => {
    storageRows = [{ type: 'storage', storage: 'ceph', node: 'pve1', status: 'available', plugintype: 'rbd' }]

    const { body } = await get()

    expect(body).toEqual({ data: { node: 'pve1' } })
    expect(vdcFindFirstMock.mock.calls[0][0].where).toMatchObject({ tenantId: 'tenant-a', connectionId: 'conn-1', enabled: true })
  })

  it('skips a node that joined the cluster after the vDC zone was written (not a VXLAN peer)', async () => {
    // pve2 is the least loaded of the vDC nodes, but only pve1 is a peer.
    zone = { type: 'vxlan', peers: '10.0.0.1' }

    expect((await get()).body).toEqual({ data: { node: 'pve1' } })
  })

  it('skips a node that does not hold the backup storage of the vDC', async () => {
    storageRows = [...everywhere('ceph', 'rbd'), { type: 'storage', storage: 'pbs-t', node: 'pve1', status: 'available', plugintype: 'pbs' }]

    expect((await get()).body).toEqual({ data: { node: 'pve1' } })
  })

  it('prefers a node that holds every storage policy of the vDC', async () => {
    resolveCallerMock.mockResolvedValue({
      ...iaas(['pve1', 'pve2']),
      infra: { kind: 'iaas', vdcScope: { ...iaas(['pve1', 'pve2']).infra.vdcScope, storagesByConnection: new Map([['conn-1', new Set(['ceph', 'fast', 'pbs-t'])]]) } },
    })
    storageRows = [...everywhere('ceph', 'rbd'), ...everywhere('pbs-t', 'pbs'), { type: 'storage', storage: 'fast', node: 'pve1', status: 'available', plugintype: 'zfspool' }]

    expect((await get()).body).toEqual({ data: { node: 'pve1' } })
  })

  it('keeps the guest inside the vDC network before a storage policy held only outside it', async () => {
    resolveCallerMock.mockResolvedValue({
      ...iaas(['pve1', 'pve2', 'pve3']),
      infra: { kind: 'iaas', vdcScope: { ...iaas(['pve1', 'pve2', 'pve3']).infra.vdcScope, storagesByConnection: new Map([['conn-1', new Set(['ceph', 'fast', 'pbs-t'])]]) } },
    })
    storageRows = [...everywhere('ceph', 'rbd'), ...everywhere('pbs-t', 'pbs'), { type: 'storage', storage: 'fast', node: 'pve3', status: 'available', plugintype: 'zfspool' }]
    zone = { type: 'vxlan', peers: '10.0.0.1,10.0.0.2' }

    expect((await get()).body).toEqual({ data: { node: 'pve2' } })
  })

  it('a storage policy held by no usable node does not block the placement', async () => {
    resolveCallerMock.mockResolvedValue({
      ...iaas(['pve1', 'pve2']),
      infra: { kind: 'iaas', vdcScope: { ...iaas(['pve1', 'pve2']).infra.vdcScope, storagesByConnection: new Map([['conn-1', new Set(['ceph', 'fast', 'pbs-t'])]]) } },
    })
    storageRows = [...everywhere('ceph', 'rbd'), ...everywhere('pbs-t', 'pbs'), { type: 'storage', storage: 'fast', node: 'pve3', status: 'available', plugintype: 'zfspool' }]

    expect((await get()).body).toEqual({ data: { node: 'pve2' } })
  })

  it('still places when the only node holding the backup storage is offline', async () => {
    storageRows = [...everywhere('ceph', 'rbd'), { type: 'storage', storage: 'pbs-t', node: 'pve1', status: 'available', plugintype: 'pbs' }]
    nodeRows = ROWS.map(r => (r.node === 'pve1' ? { ...r, status: 'offline' } : r))

    expect((await get()).body).toEqual({ data: { node: 'pve2' } })
  })

  it('still places when the backup server is down everywhere, or the peers are on a transport network', async () => {
    storageRows = [...everywhere('ceph', 'rbd'), ...everywhere('pbs-t', 'pbs').map(r => ({ ...r, status: 'unknown' }))]
    zone = { type: 'vxlan', peers: '172.16.0.1,172.16.0.2' }

    expect((await get()).body).toEqual({ data: { node: 'pve2' } })
  })

  it('403 for the provider or an MSP tenant, without reading the cluster', async () => {
    resolveCallerMock.mockResolvedValue({ ok: true, tenantId: 'default', infra: { kind: 'provider' } })

    const { status } = await get()

    expect(status).toBe(403)
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  it('404 for a connection outside the tenant vDCs', async () => {
    const { status } = await get('conn-9')

    expect(status).toBe(404)
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  it('503 with its code when no node of the vDC can take a guest', async () => {
    nodeRows = ROWS.map(r => ({ ...r, status: 'offline' }))

    const { status, body } = await get()

    expect(status).toBe(503)
    expect(body).toEqual({
      error: 'No host of this virtual datacenter can take a new guest right now. Please retry in a moment.',
      code: 'VDC_PLACEMENT_UNAVAILABLE',
    })
  })

  it('503 with the same code when the cluster cannot be read', async () => {
    pveFetchMock.mockReset().mockRejectedValue(new Error('timeout 10.42.0.101'))

    const { status, body } = await get()

    expect(status).toBe(503)
    expect(body.code).toBe('VDC_PLACEMENT_UNAVAILABLE')
    expect(JSON.stringify(body)).not.toContain('10.42')
  })

  it('keeps the permission refusal', async () => {
    const { NextResponse } = await import('next/server')
    checkPermissionMock.mockResolvedValue(NextResponse.json({ error: 'Permission denied' }, { status: 403 }))

    const { status } = await get()

    expect(status).toBe(403)
    expect(resolveCallerMock).not.toHaveBeenCalled()
  })
})
