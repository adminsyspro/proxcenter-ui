import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  checkPermissionMock, getConnectionByIdMock, pveFetchMock, sdnOwnVnetsMock, managedZonesMock, managedVnetsMock,
} = vi.hoisted(() => ({
  checkPermissionMock: vi.fn(),
  getConnectionByIdMock: vi.fn(),
  pveFetchMock: vi.fn(),
  sdnOwnVnetsMock: vi.fn(),
  managedZonesMock: vi.fn(),
  managedVnetsMock: vi.fn(),
}))

vi.mock('@/lib/rbac', () => ({
  checkPermission: checkPermissionMock,
  PERMISSIONS: { CONNECTION_VIEW: 'connection.view', CONNECTION_MANAGE: 'connection.manage' },
}))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: getConnectionByIdMock }))
vi.mock('@/lib/proxmox/client', async () => ({
  PveApplicationError: (await vi.importActual<typeof import('@/lib/proxmox/client')>('@/lib/proxmox/client')).PveApplicationError,
  pveFetch: pveFetchMock,
}))
vi.mock('@/lib/vdc/sdnReadScope', async () => ({
  ...(await vi.importActual<typeof import('@/lib/vdc/sdnReadScope')>('@/lib/vdc/sdnReadScope')),
  sdnOwnVnets: sdnOwnVnetsMock,
}))
vi.mock('@/lib/sdn/managed', async () => ({
  ...(await vi.importActual<typeof import('@/lib/sdn/managed')>('@/lib/sdn/managed')),
  managedZones: managedZonesMock,
  managedVnets: managedVnetsMock,
}))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_o: unknown, handler: any) => handler }))

import { callRoute, readJson } from '@/__tests__/setup/route-test'

import { GET as getSubnets, POST as postSubnet } from './vnets/[vnet]/subnets/route'
import { DELETE as deleteSubnet, PUT as putSubnet } from './vnets/[vnet]/subnets/[subnet]/route'
import { DELETE as deleteVnet, PUT as putVnet } from './vnets/[vnet]/route'
import { GET as getVnets, POST as postVnet } from './vnets/route'

const CONN = { id: 'conn-1', name: 'PVE' }

// Cluster as Proxmox returns it with ?pending=1: zvl is applied, znew and its
// VNet vnew are staged only (values in `pending`).
const ZONES = [
  { zone: 'zvl', type: 'vlan', bridge: 'vmbr0' },
  { zone: 'znew', type: 'vxlan', state: 'new', pending: { peers: '10.0.0.1' } },
  { zone: 'acmeprod', type: 'vxlan' },
  { zone: 'zgone', type: 'simple', state: 'deleted' },
]
const VNETS: Record<string, any> = {
  vwan: { vnet: 'vwan', zone: 'zvl', tag: 200 },
  vnew: { vnet: 'vnew', type: 'vnet', state: 'new', pending: { zone: 'znew', tag: 5000 } },
  vacme: { vnet: 'vacme', zone: 'acmeprod', tag: 10000 },
  vstray: { vnet: 'vstray', zone: 'acmeprod', tag: 10009 },
}

function cluster(_c: unknown, path: string, init?: { method?: string }) {
  if (init?.method) return Promise.resolve(null)
  if (path === '/cluster/sdn/zones?pending=1') return Promise.resolve(ZONES)
  if (path === '/cluster/sdn/vnets?pending=1') return Promise.resolve(Object.values(VNETS))
  const v = /^\/cluster\/sdn\/vnets\/([a-z0-9]+)\?pending=1$/.exec(path)
  if (v) return Promise.resolve(VNETS[v[1]] ?? null)
  if (path === '/cluster/sdn/vnets/vwan/subnets?pending=1') {
    return Promise.resolve([{
      subnet: 'zvl-10.0.0.0-24', cidr: '10.0.0.0/24', state: 'new',
      pending: { gateway: '10.0.0.1', snat: 1, 'dhcp-range': ['end-address=10.0.0.20,start-address=10.0.0.10'] },
    }])
  }
  if (path === '/cluster/sdn/vnets/vwan/subnets/zvl-10.0.0.0-24?pending=1') return Promise.resolve({ cidr: '10.0.0.0/24' })
  return Promise.reject(new Error(`unexpected ${path}`))
}

function writes() {
  return pveFetchMock.mock.calls
    .filter(c => c[2]?.method)
    .map(c => ({ path: c[1], method: c[2].method, body: c[2].body ? [...(c[2].body as URLSearchParams).entries()] : undefined }))
}

beforeEach(() => {
  vi.clearAllMocks()
  checkPermissionMock.mockResolvedValue(null)
  getConnectionByIdMock.mockResolvedValue(CONN)
  sdnOwnVnetsMock.mockResolvedValue(null)
  managedZonesMock.mockResolvedValue(new Map([['acmeprod', { kind: 'vdc', name: 'acme-prod' }]]))
  managedVnetsMock.mockResolvedValue(new Map([
    ['vacme', { kind: 'vdc', name: 'acme-prod' }],
    ['vwan', { kind: 'sharedUplink', name: 'globex' }],
  ]))
  pveFetchMock.mockImplementation(cluster)
})

describe('GET /sdn/vnets', () => {
  it('marks the VNets a vDC owns, shares, or holds in its zone', async () => {
    const body = await readJson<any>(await callRoute(getVnets, { params: { id: 'conn-1' } }))
    const by = Object.fromEntries(body.data.vnets.map((v: any) => [v.vnet, v.managedBy ?? null]))
    expect(by).toEqual({
      vwan: { kind: 'sharedUplink', name: 'globex' },
      vnew: null,
      vacme: { kind: 'vdc', name: 'acme-prod' },
      vstray: { kind: 'vdc', name: 'acme-prod' },
    })
  })

  it('keeps a tenant on its own VNets, without annotations', async () => {
    sdnOwnVnetsMock.mockResolvedValue(new Set(['vacme']))
    const body = await readJson<any>(await callRoute(getVnets, { params: { id: 'conn-1' } }))
    expect(body.data.vnets).toEqual([VNETS.vacme])
    expect(managedVnetsMock).not.toHaveBeenCalled()
  })

  it('still lists the VNets when the database cannot be read', async () => {
    managedVnetsMock.mockRejectedValue(new Error('db down'))
    const body = await readJson<any>(await callRoute(getVnets, { params: { id: 'conn-1' } }))
    expect(body.data.vnets).toHaveLength(4)
  })
})

describe('POST /sdn/vnets', () => {
  it('creates a VNet in a zone that is staged only', async () => {
    const res = await callRoute(postVnet, { params: { id: 'conn-1' }, method: 'POST', body: { vnet: 'vlab', zone: 'znew', tag: 5001, alias: 'lab' } })
    expect(res.status).toBe(201)
    expect(writes()).toEqual([{ path: '/cluster/sdn/vnets', method: 'POST', body: [['vnet', 'vlab'], ['zone', 'znew'], ['alias', 'lab'], ['tag', '5001']] }])
  })

  it('refuses a VNet in a managed zone, an id a vDC holds, and an unknown or removed zone', async () => {
    const inManaged = await callRoute(postVnet, { params: { id: 'conn-1' }, method: 'POST', body: { vnet: 'vlab', zone: 'acmeprod', tag: 10 } })
    const taken = await callRoute(postVnet, { params: { id: 'conn-1' }, method: 'POST', body: { vnet: 'vacme', zone: 'zvl', tag: 10 } })
    const unknown = await callRoute(postVnet, { params: { id: 'conn-1' }, method: 'POST', body: { vnet: 'vlab', zone: 'zzz', tag: 10 } })
    const removed = await callRoute(postVnet, { params: { id: 'conn-1' }, method: 'POST', body: { vnet: 'vlab', zone: 'zgone' } })
    expect([inManaged.status, taken.status, unknown.status, removed.status]).toEqual([409, 409, 400, 400])
    expect((await readJson<any>(unknown)).error).toContain('does not exist')
    expect((await readJson<any>(removed)).error).toContain('staged for removal')
    expect(writes()).toEqual([])
  })

  it('is refused to a vDC tenant', async () => {
    sdnOwnVnetsMock.mockResolvedValue(new Set(['vacme']))
    const res = await callRoute(postVnet, { params: { id: 'conn-1' }, method: 'POST', body: { vnet: 'vlab', zone: 'zvl', tag: 10 } })
    expect(res.status).toBe(403)
  })
})

describe('PUT and DELETE /sdn/vnets/{vnet}', () => {
  it('edits a staged VNet with the type of its staged zone', async () => {
    const res = await callRoute(putVnet, { params: { id: 'conn-1', vnet: 'vnew' }, method: 'PUT', body: { alias: 'lab', tag: 6000 } })
    expect(res.status).toBe(200)
    expect(writes()).toEqual([{ path: '/cluster/sdn/vnets/vnew', method: 'PUT', body: [['alias', 'lab'], ['tag', '6000'], ['delete', 'vlanaware']] }])
  })

  it('lets the provider edit a shared uplink but not delete it', async () => {
    const put = await callRoute(putVnet, { params: { id: 'conn-1', vnet: 'vwan' }, method: 'PUT', body: { alias: 'WAN', tag: 200 } })
    const del = await callRoute(deleteVnet, { params: { id: 'conn-1', vnet: 'vwan' }, method: 'DELETE' })
    expect(put.status).toBe(200)
    expect(del.status).toBe(409)
    expect((await readJson<any>(del)).error).toContain('shared uplink of the vDC "globex"')
  })

  it('refuses a vDC VNet, and a stray VNet inside a vDC zone', async () => {
    const own = await callRoute(deleteVnet, { params: { id: 'conn-1', vnet: 'vacme' }, method: 'DELETE' })
    const stray = await callRoute(putVnet, { params: { id: 'conn-1', vnet: 'vstray' }, method: 'PUT', body: { tag: 10010 } })
    expect([own.status, stray.status]).toEqual([409, 409])
    expect(writes()).toEqual([])
  })

  it('stages the removal of a provider VNet', async () => {
    const res = await callRoute(deleteVnet, { params: { id: 'conn-1', vnet: 'vnew' }, method: 'DELETE' })
    expect(res.status).toBe(200)
    expect(writes()).toEqual([{ path: '/cluster/sdn/vnets/vnew', method: 'DELETE', body: undefined }])
  })

  it('refuses a VNet without zone', async () => {
    VNETS.vorphan = { vnet: 'vorphan' }
    const res = await callRoute(putVnet, { params: { id: 'conn-1', vnet: 'vorphan' }, method: 'PUT', body: {} })
    delete VNETS.vorphan
    expect(res.status).toBe(400)
  })
})

describe('subnets', () => {
  it('lists the subnets with their staged values', async () => {
    const body = await readJson<any>(await callRoute(getSubnets, { params: { id: 'conn-1', vnet: 'vwan' } }))
    expect(body.data.subnets).toEqual([{
      subnet: 'zvl-10.0.0.0-24', cidr: '10.0.0.0/24', gateway: '10.0.0.1', snat: true,
      dhcpRanges: [{ start: '10.0.0.10', end: '10.0.0.20' }], dnszoneprefix: null, state: 'new',
    }])
  })

  it('creates a subnet on a provider VNet', async () => {
    const res = await callRoute(postSubnet, {
      params: { id: 'conn-1', vnet: 'vnew' }, method: 'POST',
      body: { cidr: '10.50.0.0/24', gateway: '10.50.0.1', snat: true, dhcpRanges: ['10.50.0.100-10.50.0.199'] },
    })
    expect(res.status).toBe(201)
    expect(await readJson(res)).toEqual({ data: { vnet: 'vnew', cidr: '10.50.0.0/24' } })
    expect(writes()[0].path).toBe('/cluster/sdn/vnets/vnew/subnets')
    expect(writes()[0].body).toContainEqual(['dhcp-range', 'start-address=10.50.0.100,end-address=10.50.0.199'])
  })

  it('edits a subnet with its own CIDR, and deletes it', async () => {
    const put = await callRoute(putSubnet, {
      params: { id: 'conn-1', vnet: 'vwan', subnet: 'zvl-10.0.0.0-24' }, method: 'PUT', body: { gateway: '10.0.0.254', dnszoneprefix: 'wan.example' },
    })
    const del = await callRoute(deleteSubnet, { params: { id: 'conn-1', vnet: 'vwan', subnet: 'zvl-10.0.0.0-24' }, method: 'DELETE' })
    expect([put.status, del.status]).toEqual([200, 200])
    expect(writes()).toEqual([
      { path: '/cluster/sdn/vnets/vwan/subnets/zvl-10.0.0.0-24', method: 'PUT', body: [['gateway', '10.0.0.254'], ['dnszoneprefix', 'wan.example'], ['delete', 'snat,dhcp-range']] },
      { path: '/cluster/sdn/vnets/vwan/subnets/zvl-10.0.0.0-24', method: 'DELETE', body: undefined },
    ])
  })

  it('refuses the subnets of a vDC VNet and a malformed subnet id', async () => {
    const own = await callRoute(postSubnet, { params: { id: 'conn-1', vnet: 'vacme' }, method: 'POST', body: { cidr: '10.9.0.0/24' } })
    const bad = await callRoute(deleteSubnet, { params: { id: 'conn-1', vnet: 'vwan', subnet: 'nope' }, method: 'DELETE' })
    expect([own.status, bad.status]).toEqual([409, 400])
    expect(writes()).toEqual([])
  })
})
