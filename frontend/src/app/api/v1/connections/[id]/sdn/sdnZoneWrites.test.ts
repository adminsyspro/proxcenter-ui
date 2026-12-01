import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  checkPermissionMock, getConnectionByIdMock, pveFetchMock, sdnOwnVnetsMock, managedZonesMock,
} = vi.hoisted(() => ({
  checkPermissionMock: vi.fn(),
  getConnectionByIdMock: vi.fn(),
  pveFetchMock: vi.fn(),
  sdnOwnVnetsMock: vi.fn(),
  managedZonesMock: vi.fn(),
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
}))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_o: unknown, handler: any) => handler }))

import { NextResponse } from 'next/server'

import { callRoute, readJson } from '@/__tests__/setup/route-test'
import { PveApplicationError } from '@/lib/proxmox/client'

import { GET as getZoneOptions } from './zone-options/route'
import { DELETE as deleteZone, PUT as putZone } from './zones/[zone]/route'
import { GET as getZones, POST as postZone } from './zones/route'

const CONN = { id: 'conn-1', name: 'PVE' }

function sent(call: unknown[]) {
  const init = call[2] as { method: string; body: URLSearchParams }
  return { path: call[1], method: init?.method, body: init?.body ? Object.fromEntries(init.body.entries()) : undefined }
}

beforeEach(() => {
  vi.clearAllMocks()
  checkPermissionMock.mockResolvedValue(null)
  getConnectionByIdMock.mockResolvedValue(CONN)
  sdnOwnVnetsMock.mockResolvedValue(null)
  managedZonesMock.mockResolvedValue(new Map([['acmeprod', { kind: 'vdc', name: 'acme-prod' }]]))
  pveFetchMock.mockResolvedValue(null)
})

describe('POST /sdn/zones', () => {
  it('stages a VXLAN zone with connection.manage', async () => {
    const res = await callRoute(postZone, { params: { id: 'conn-1' }, method: 'POST', body: { zone: 'zvx', type: 'vxlan', peers: ['10.0.0.1', '10.0.0.2'], mtu: 1450 } })

    expect(res.status).toBe(201)
    expect(await readJson(res)).toEqual({ data: { zone: 'zvx' } })
    expect(checkPermissionMock).toHaveBeenCalledWith('connection.manage', 'connection', 'conn-1')
    expect(sent(pveFetchMock.mock.calls[0])).toEqual({
      path: '/cluster/sdn/zones', method: 'POST', body: { zone: 'zvx', type: 'vxlan', peers: '10.0.0.1,10.0.0.2', mtu: '1450' },
    })
  })

  it('refuses without connection.manage', async () => {
    checkPermissionMock.mockResolvedValue(NextResponse.json({ error: 'Forbidden' }, { status: 403 }))
    const res = await callRoute(postZone, { params: { id: 'conn-1' }, method: 'POST', body: { zone: 'zvx', type: 'simple' } })
    expect(res.status).toBe(403)
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  it('refuses a vDC tenant, whose view of the cluster is its own VNets', async () => {
    sdnOwnVnetsMock.mockResolvedValue(new Set(['vown']))
    const res = await callRoute(postZone, { params: { id: 'conn-1' }, method: 'POST', body: { zone: 'zvx', type: 'simple' } })
    expect(res.status).toBe(403)
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  it('answers 404 for an unknown connection', async () => {
    getConnectionByIdMock.mockResolvedValue(null)
    const res = await callRoute(postZone, { params: { id: 'conn-x' }, method: 'POST', body: { zone: 'zvx', type: 'simple' } })
    expect(res.status).toBe(404)
  })

  it('refuses an invalid body before reaching Proxmox', async () => {
    const res = await callRoute(postZone, { params: { id: 'conn-1' }, method: 'POST', body: { zone: 'zvx', type: 'evpn' } })
    expect(res.status).toBe(400)
    expect((await readJson<any>(res)).error).toMatch(/EVPN zones are declared/)
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  it('refuses a zone id a vDC already owns', async () => {
    const res = await callRoute(postZone, { params: { id: 'conn-1' }, method: 'POST', body: { zone: 'acmeprod', type: 'simple' } })
    expect(res.status).toBe(409)
    expect((await readJson<any>(res)).error).toContain('vDC "acme-prod"')
  })

  it('passes the Proxmox refusal on as a 400 with its text', async () => {
    pveFetchMock.mockRejectedValue(new PveApplicationError('PVE 400 /cluster/sdn/zones: {"errors":{"zone":"zone ID \'zvx\' already defined"}}', 400))
    const res = await callRoute(postZone, { params: { id: 'conn-1' }, method: 'POST', body: { zone: 'zvx', type: 'simple' } })
    expect(res.status).toBe(400)
    expect(await readJson(res)).toEqual({ error: "zone: zone ID 'zvx' already defined" })
  })

  it('passes a Proxmox 500 refusal on as a 400, and a 596 proxy timeout as 502', async () => {
    pveFetchMock.mockRejectedValueOnce(new PveApplicationError('PVE 500 /cluster/sdn/zones: {"message":"create sdn zone object failed: sdn zone object ID \'zvx\' already defined\\n"}', 500))
    const refused = await callRoute(postZone, { params: { id: 'conn-1' }, method: 'POST', body: { zone: 'zvx', type: 'simple' } })
    expect(refused.status).toBe(400)
    expect(await readJson(refused)).toEqual({ error: "create sdn zone object failed: sdn zone object ID 'zvx' already defined" })

    pveFetchMock.mockRejectedValueOnce(new PveApplicationError('PVE 596 /cluster/sdn/zones: proxy timeout', 596))
    const timeout = await callRoute(postZone, { params: { id: 'conn-1' }, method: 'POST', body: { zone: 'zvx', type: 'simple' } })
    expect(timeout.status).toBe(502)
  })

  it('maps an unreachable cluster to 502', async () => {
    pveFetchMock.mockRejectedValue(new Error('connect ETIMEDOUT'))
    const res = await callRoute(postZone, { params: { id: 'conn-1' }, method: 'POST', body: { zone: 'zvx', type: 'simple' } })
    expect(res.status).toBe(502)
  })
})

describe('PUT and DELETE /sdn/zones/{zone}', () => {
  it('updates with the type of the existing zone and clears empty fields', async () => {
    pveFetchMock.mockImplementation((_c: unknown, _path: string, init?: { method?: string }) =>
      Promise.resolve(!init?.method ? { zone: 'zvl', type: 'vlan', bridge: 'vmbr0' } : null))

    const res = await callRoute(putZone, { params: { id: 'conn-1', zone: 'zvl' }, method: 'PUT', body: { bridge: 'vmbr1', mtu: '', nodes: [] } })

    expect(res.status).toBe(200)
    expect(pveFetchMock.mock.calls[0][1]).toBe('/cluster/sdn/zones/zvl?pending=1')
    expect(sent(pveFetchMock.mock.calls[1])).toEqual({
      path: '/cluster/sdn/zones/zvl', method: 'PUT', body: { bridge: 'vmbr1', delete: 'nodes,mtu,ipam' },
    })
  })

  it('refuses to edit an EVPN zone', async () => {
    pveFetchMock.mockResolvedValue({ zone: 'zev', type: 'evpn' })
    const res = await callRoute(putZone, { params: { id: 'conn-1', zone: 'zev' }, method: 'PUT', body: { mtu: 1450 } })
    expect(res.status).toBe(400)
    expect(pveFetchMock).toHaveBeenCalledTimes(1)
  })

  it('refuses to edit or delete a managed zone without calling Proxmox', async () => {
    const put = await callRoute(putZone, { params: { id: 'conn-1', zone: 'acmeprod' }, method: 'PUT', body: { mtu: 1450 } })
    const del = await callRoute(deleteZone, { params: { id: 'conn-1', zone: 'acmeprod' }, method: 'DELETE' })
    expect([put.status, del.status]).toEqual([409, 409])
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  it('stages the removal of a provider zone', async () => {
    const res = await callRoute(deleteZone, { params: { id: 'conn-1', zone: 'zvx' }, method: 'DELETE' })
    expect(res.status).toBe(200)
    expect(sent(pveFetchMock.mock.calls[0])).toEqual({ path: '/cluster/sdn/zones/zvx', method: 'DELETE', body: undefined })
  })

  it('refuses an id that is not a zone id', async () => {
    const res = await callRoute(deleteZone, { params: { id: 'conn-1', zone: '..%2Fvnets' }, method: 'DELETE' })
    expect(res.status).toBe(400)
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  it('reports a missing zone as 404', async () => {
    pveFetchMock.mockRejectedValue(new PveApplicationError('PVE 404 /cluster/sdn/zones/zno: {"message":"no such zone"}', 404))
    const res = await callRoute(deleteZone, { params: { id: 'conn-1', zone: 'zno' }, method: 'DELETE' })
    expect(res.status).toBe(404)
  })
})

describe('GET /sdn/zones', () => {
  it('marks the zones ProxCenter manages for the provider', async () => {
    pveFetchMock.mockResolvedValue([{ zone: 'acmeprod', type: 'vxlan' }, { zone: 'zvx', type: 'vxlan' }])
    const body = await readJson<any>(await callRoute(getZones, { params: { id: 'conn-1' } }))
    expect(body.data.zones).toEqual([
      { zone: 'acmeprod', type: 'vxlan', managedBy: { kind: 'vdc', name: 'acme-prod' } },
      { zone: 'zvx', type: 'vxlan' },
    ])
  })

  it('still lists the zones when the database cannot be read', async () => {
    managedZonesMock.mockRejectedValue(new Error('db down'))
    pveFetchMock.mockResolvedValue([{ zone: 'zvx', type: 'vxlan' }])
    const body = await readJson<any>(await callRoute(getZones, { params: { id: 'conn-1' } }))
    expect(body.data.zones).toEqual([{ zone: 'zvx', type: 'vxlan' }])
  })
})

describe('GET /sdn/zone-options', () => {
  it('returns the nodes with their address and the bridges merged across nodes', async () => {
    pveFetchMock.mockImplementation((_c: unknown, path: string) => {
      if (path === '/cluster/status') {
        return Promise.resolve([
          { type: 'cluster', name: 'PVE' },
          { type: 'node', name: 'pve1', ip: '10.0.0.1' },
          { type: 'node', name: 'pve2', ip: '10.0.0.2' },
        ])
      }
      if (path === '/nodes') return Promise.resolve([{ node: 'pve2', status: 'online' }, { node: 'pve1', status: 'online' }, { node: 'pve3', status: 'offline' }])
      if (path.startsWith('/nodes/pve1/network')) {
        return Promise.resolve([
          { iface: 'vmbr0', type: 'bridge', bridge_vlan_aware: 1 },
          { iface: 'vnet1', type: 'vnet' },
        ])
      }
      if (path.startsWith('/nodes/pve2/network')) {
        return Promise.resolve([{ iface: 'vmbr0', type: 'bridge' }, { iface: 'ovs0', type: 'OVSBridge' }])
      }
      return Promise.reject(new Error(`unexpected ${path}`))
    })

    const body = await readJson<any>(await callRoute(getZoneOptions, { params: { id: 'conn-1' } }))

    expect(body.data.nodes).toEqual([
      { node: 'pve1', ip: '10.0.0.1', online: true },
      { node: 'pve2', ip: '10.0.0.2', online: true },
      { node: 'pve3', ip: null, online: false },
    ])
    expect(body.data.bridges).toEqual([
      { iface: 'ovs0', nodes: ['pve2'], vlanAware: true },
      { iface: 'vmbr0', nodes: ['pve1', 'pve2'], vlanAware: true },
    ])
    expect(pveFetchMock.mock.calls.map(c => c[1])).not.toContain('/nodes/pve3/network?type=any_bridge')
  })

  it('is refused to a vDC tenant', async () => {
    sdnOwnVnetsMock.mockResolvedValue(new Set())
    const res = await callRoute(getZoneOptions, { params: { id: 'conn-1' } })
    expect(res.status).toBe(403)
  })
})
