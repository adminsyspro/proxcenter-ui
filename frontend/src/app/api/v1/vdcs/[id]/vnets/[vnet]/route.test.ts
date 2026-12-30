import { beforeEach, describe, expect, it, vi } from 'vitest'

import { callRoute } from '@/__tests__/setup/route-test'

const h = vi.hoisted(() => ({
  checkVnetPermission: vi.fn(),
  isTenantVnetCaller: vi.fn(),
  resolveVnetTenant: vi.fn(),
  findMany: vi.fn(),
  updateVnet: vi.fn(),
  deleteVnet: vi.fn(),
}))

// Token paths are covered by vnetTokenScope.test.ts; the audit wrapper by its own tests.
vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_spec: unknown, handler: any) => handler }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { SDN_VNET_VIEW: 'sdn.vnet.view', SDN_VNET_EDIT: 'sdn.vnet.edit', SDN_VNET_DELETE: 'sdn.vnet.delete' } }))
vi.mock('@/lib/vdc/vnetPermission', () => ({
  checkVnetPermission: (...a: unknown[]) => h.checkVnetPermission(...a),
  isTenantVnetCaller: (...a: unknown[]) => h.isTenantVnetCaller(...a),
  resolveVnetTenant: (...a: unknown[]) => h.resolveVnetTenant(...a),
}))
vi.mock('@/lib/db/prisma', () => ({ prisma: { vdcVnet: { findMany: (...a: unknown[]) => h.findMany(...a) } } }))
vi.mock('@/lib/vdc/vnets', () => ({
  updateVnetForTenant: (...a: unknown[]) => h.updateVnet(...a),
  deleteVnetForTenant: (...a: unknown[]) => h.deleteVnet(...a),
}))

const created = new Date('2026-12-19T08:00:00Z')
const lan = {
  id: 'vnet-1', vdcId: 'vdc-1', pveName: 'v6bc065f', displayName: 'lan', description: null, tag: 10000,
  type: 'vxlan', bridge: null, zoneName: 'zmsppvep', firewall: true, createdBy: 'user-1', createdAt: created,
  subnet: { id: 'sub-1', vnetId: 'vnet-1', cidr: '10.15.15.0/24', gateway: '10.15.15.254', dnsServers: '1.1.1.1, 9.9.9.9', ipamEnabled: true, createdAt: created },
}

async function route() {
  return import('./route') as unknown as Promise<Record<'GET' | 'PUT' | 'DELETE', Parameters<typeof callRoute>[0]>>
}
const params = (vnet: string) => ({ params: { id: 'vdc-1', vnet } })

beforeEach(() => {
  vi.clearAllMocks()
  h.checkVnetPermission.mockResolvedValue(null)
  h.isTenantVnetCaller.mockResolvedValue(false)
  h.resolveVnetTenant.mockResolvedValue('tenant-1')
  h.findMany.mockResolvedValue([])
  h.updateVnet.mockResolvedValue({ id: 'vnet-1' })
  h.deleteVnet.mockResolvedValue({ deleted: true })
})

describe('GET /vdcs/{id}/vnets/{vnet}', () => {
  it('answers the VNet its Proxmox name names, with its subnet', async () => {
    h.findMany.mockResolvedValue([lan])
    const res = await callRoute((await route()).GET, params('v6bc065f'))

    expect(res.status).toBe(200)
    const { data } = await res.json()
    expect(data).toMatchObject({ pveName: 'v6bc065f', displayName: 'lan', firewall: true, createdAt: created.toISOString() })
    expect(data.subnet).toMatchObject({ cidr: '10.15.15.0/24', dnsServers: ['1.1.1.1', '9.9.9.9'] })
    expect(h.findMany.mock.calls[0]?.[0].where).toEqual({
      vdcId: 'vdc-1', vdc: { tenantId: 'tenant-1' }, OR: [{ displayName: 'v6bc065f' }, { pveName: 'v6bc065f' }, { id: 'v6bc065f' }],
    })
  })

  it('answers a pure L2 network with a null subnet and its defaults', async () => {
    h.findMany.mockResolvedValue([{ ...lan, subnet: null, displayName: null, type: null, firewall: null, zoneName: null, createdBy: null }])
    const { data } = await (await callRoute((await route()).GET, params('v6bc065f'))).json()

    expect(data).toMatchObject({ subnet: null, displayName: 'v6bc065f', type: 'vxlan', firewall: true, zoneName: null, createdBy: null })
  })

  it('answers an empty DNS list when the subnet has none', async () => {
    h.findMany.mockResolvedValue([{ ...lan, subnet: { ...lan.subnet, dnsServers: null } }])
    const { data } = await (await callRoute((await route()).GET, params('lan'))).json()

    expect(data.subnet.dnsServers).toEqual([])
  })

  it('404 when no VNet of the vDC answers to the reference', async () => {
    expect((await callRoute((await route()).GET, params('web'))).status).toBe(404)
  })

  it('answers the permission refusal before any lookup', async () => {
    h.checkVnetPermission.mockResolvedValue(Response.json({ error: 'Forbidden' }, { status: 403 }))

    expect((await callRoute((await route()).GET, params('lan'))).status).toBe(403)
    expect(h.findMany).not.toHaveBeenCalled()
  })

  it('500 with the message when the lookup throws', async () => {
    h.findMany.mockRejectedValue(new Error('db down'))
    const res = await callRoute((await route()).GET, params('lan'))

    expect(res.status).toBe(500)
    expect((await res.json()).error).toBe('db down')
  })
})

describe('PUT /vdcs/{id}/vnets/{vnet}', () => {
  async function put(body: Record<string, any>, vnet = 'v6bc065f') {
    return callRoute((await route()).PUT, { ...params(vnet), method: 'PUT', body })
  }

  it('hands the reference and the cleaned patch to the update', async () => {
    const res = await put({ description: '  front  ', firewall: false, subnet: { dnsServers: [' 1.1.1.1 ', ''] } })

    expect(res.status).toBe(200)
    expect(h.updateVnet).toHaveBeenCalledWith('vdc-1', 'tenant-1', 'v6bc065f', { description: 'front', firewall: false, subnet: { dnsServers: ['1.1.1.1'] } })
  })

  it('accepts DNS servers as a comma-separated string', async () => {
    await put({ subnet: { dnsServers: '1.1.1.1, 9.9.9.9' } })

    expect(h.updateVnet.mock.calls[0]?.[3]).toEqual({ subnet: { dnsServers: ['1.1.1.1', '9.9.9.9'] } })
  })

  it("ignores a tenant's firewall value and an empty subnet object", async () => {
    h.isTenantVnetCaller.mockResolvedValue(true)
    await put({ firewall: false, subnet: {} })

    expect(h.updateVnet.mock.calls[0]?.[3]).toEqual({})
  })

  it.each([
    ['VNet "web" not found', 404],
    ['vDC not found', 404],
    ['VNet "lan" is managed by the provider', 403],
    ['VNet "lan" is a pure L2 network: it has no subnet and no DNS to edit.', 400],
    ['boom', 500],
  ])('maps "%s" to %i', async (message, status) => {
    h.updateVnet.mockRejectedValue(new Error(message))

    expect((await put({ description: 'x' })).status).toBe(status)
  })

  it('answers the permission refusal before reading the body', async () => {
    h.checkVnetPermission.mockResolvedValue(Response.json({ error: 'Forbidden' }, { status: 403 }))

    expect((await put({ description: 'x' })).status).toBe(403)
    expect(h.updateVnet).not.toHaveBeenCalled()
  })
})

describe('DELETE /vdcs/{id}/vnets/{vnet}', () => {
  async function del(vnet = 'v6bc065f') {
    return callRoute((await route()).DELETE, { ...params(vnet), method: 'DELETE' })
  }

  it('deletes the VNet the reference names', async () => {
    const res = await del()

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true })
    expect(h.deleteVnet).toHaveBeenCalledWith('vdc-1', 'tenant-1', 'v6bc065f')
  })

  it('409 with the attachment count while NICs still use it', async () => {
    h.deleteVnet.mockResolvedValue({ deleted: false, attachmentCount: 2 })
    const res = await del()

    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'VNet in use by 2 NIC(s)', attachmentCount: 2 })
  })

  it.each([
    ['VNet "web" not found', 404],
    ['vDC not found', 404],
    ['VNet "lan" is managed by the provider', 403],
    ['boom', 500],
  ])('maps "%s" to %i', async (message, status) => {
    h.deleteVnet.mockRejectedValue(new Error(message))

    expect((await del()).status).toBe(status)
  })

  it('answers the permission refusal before deleting anything', async () => {
    h.checkVnetPermission.mockResolvedValue(Response.json({ error: 'Forbidden' }, { status: 403 }))

    expect((await del()).status).toBe(403)
    expect(h.deleteVnet).not.toHaveBeenCalled()
  })
})
