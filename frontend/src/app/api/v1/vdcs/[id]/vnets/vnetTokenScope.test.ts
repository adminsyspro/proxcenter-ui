/**
 * The vDC VNet routes check sdn.vnet.* without a resource and resolve the vDC
 * connection themselves (perimeter "handler"). An API token reaches the vDCs
 * of its own tenant only (404 otherwise, like a session of another tenant),
 * on a connection inside its perimeter, and is judged on that connection; a
 * session keeps the resource-less check. Real routes, real guard, real
 * perimeter resolution; the principal, tenant, DB rows, RBAC and the VNet
 * library are stubbed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  headers: vi.fn<() => Promise<Headers>>(),
  currentTenant: vi.fn<() => Promise<string>>(),
  tenantMember: vi.fn<(...a: any[]) => Promise<boolean>>(),
  getPrincipal: vi.fn<(...a: any[]) => Promise<any>>(),
  infra: vi.fn<(...a: any[]) => Promise<any>>(),
  checkPermission: vi.fn<(...a: any[]) => Promise<Response | null>>(),
  creator: vi.fn<(...a: any[]) => Promise<boolean>>(),
  audit: vi.fn<(...a: any[]) => Promise<string>>(),
  vdcFindUnique: vi.fn<(...a: any[]) => Promise<any>>(),
  vnetFindMany: vi.fn<(...a: any[]) => Promise<any>>(),
  listVnets: vi.fn<(...a: any[]) => Promise<any[]>>(),
  createVnet: vi.fn<(...a: any[]) => Promise<any>>(),
  updateVnet: vi.fn<(...a: any[]) => Promise<any>>(),
  deleteVnet: vi.fn<(...a: any[]) => Promise<any>>(),
}))

vi.mock('next/headers', () => ({ headers: h.headers }))
vi.mock('@/lib/auth/principal', async io => ({
  ...await io<typeof import('@/lib/auth/principal')>(),
  getPrincipal: (...a: any[]) => h.getPrincipal(...a),
}))
vi.mock('@/lib/api-tokens/creatorCheck', () => ({ creatorStillHolds: (...a: any[]) => h.creator(...a) }))
vi.mock('@/lib/tenant/infraScope', async io => ({
  ...await io<typeof import('@/lib/tenant/infraScope')>(),
  getTenantInfrastructureScope: (...a: any[]) => h.infra(...a),
}))
vi.mock('@/lib/tenant', () => ({
  getCurrentTenantId: () => h.currentTenant(),
  userHasAccessToTenant: (...a: any[]) => h.tenantMember(...a),
  getTenantConnectionIds: async () => new Set(['c1', 'c2']),
  DEFAULT_TENANT_ID: 'default',
}))
vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    vdc: { findUnique: (...a: any[]) => h.vdcFindUnique(...a) },
    vdcVnet: { findMany: (...a: any[]) => h.vnetFindMany(...a) },
  },
}))
vi.mock('@/lib/rbac', () => ({
  checkPermission: (...a: any[]) => h.checkPermission(...a),
  PERMISSIONS: { SDN_VNET_VIEW: 'sdn.vnet.view', SDN_VNET_CREATE: 'sdn.vnet.create', SDN_VNET_EDIT: 'sdn.vnet.edit', SDN_VNET_DELETE: 'sdn.vnet.delete' },
}))
vi.mock('@/lib/vdc/vnets', () => ({
  listVnetsForTenant: (...a: any[]) => h.listVnets(...a),
  createVnetForTenant: (...a: any[]) => h.createVnet(...a),
  updateVnetForTenant: (...a: any[]) => h.updateVnet(...a),
  deleteVnetForTenant: (...a: any[]) => h.deleteVnet(...a),
}))
vi.mock('@/lib/vdc/ipam', () => ({ getSubnetUsage: async () => ({ used: 0, usable: 0 }) }))
vi.mock('@/lib/audit', () => ({ audit: (...a: any[]) => h.audit(...a) }))

import { GET as LIST, POST as CREATE } from './route'
import { DELETE, GET, PUT } from './[vnet]/route'

const TOKEN_A = {
  kind: 'token', tokenId: 'tok-a', tenantId: 'tenant-a', creatorUserId: 'u-a', connectionIds: null,
  scopes: ['network:write'], permissions: new Set(['node.view', 'connection.view', 'node.network', 'connection.manage', 'sdn.vnet.view', 'sdn.vnet.create', 'sdn.vnet.edit', 'sdn.vnet.delete']),
}
const SESSION = { kind: 'session', userId: 'u-1', tenantId: 'tenant-a', connectionIds: null }
const VDC_A = { id: 'vdc-a', tenantId: 'tenant-a', connectionId: 'c1' }
const VDC_B = { id: 'vdc-b', tenantId: 'tenant-b', connectionId: 'c1' }

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE'
const ENTRY: Record<string, string> = {
  'GET list': 'vdc-vnets-list', 'POST list': 'vdc-vnet-create',
  'GET item': 'vdc-vnet-get', 'PUT item': 'vdc-vnet-update', 'DELETE item': 'vdc-vnet-delete',
}

function tokenRequest(method: Method, vdcId: string, item: boolean) {
  const path = `/api/v1/vdcs/${vdcId}/vnets${item ? '/lan' : ''}`
  h.headers.mockResolvedValue(new Headers({
    authorization: 'Bearer pxc_abcdefgh_secret', 'x-pxc-method': method, 'x-pxc-path': path,
    'x-pxc-entry': ENTRY[`${method} ${item ? 'item' : 'list'}`],
  }))
  const withBody = method === 'POST' || method === 'PUT'
  return new Request(`http://test.local${path}`, {
    method,
    ...(withBody ? { body: JSON.stringify({ displayName: 'lan', description: 'x' }), headers: { 'content-type': 'application/json' } } : {}),
  })
}

const listParams = (id: string) => ({ params: Promise.resolve({ id }) })
const itemParams = (id: string) => ({ params: Promise.resolve({ id, vnet: 'lan' }) })

const CALLS = [
  ['GET list', (vdc: string) => LIST(tokenRequest('GET', vdc, false), listParams(vdc))],
  ['POST list', (vdc: string) => CREATE(tokenRequest('POST', vdc, false), listParams(vdc))],
  ['GET item', (vdc: string) => GET(tokenRequest('GET', vdc, true), itemParams(vdc))],
  ['PUT item', (vdc: string) => PUT(tokenRequest('PUT', vdc, true), itemParams(vdc))],
  ['DELETE item', (vdc: string) => DELETE(tokenRequest('DELETE', vdc, true), itemParams(vdc))],
] as const

beforeEach(() => {
  vi.clearAllMocks()
  h.getPrincipal.mockResolvedValue({ ok: true, principal: TOKEN_A })
  h.currentTenant.mockResolvedValue('tenant-a')
  h.tenantMember.mockResolvedValue(false)
  h.infra.mockResolvedValue({ kind: 'iaas' })
  h.creator.mockResolvedValue(true)
  h.checkPermission.mockResolvedValue(null)
  h.audit.mockResolvedValue('audit-1')
  h.vdcFindUnique.mockImplementation(async ({ where }: any) => [VDC_A, VDC_B].find(v => v.id === where.id) ?? null)
  h.vnetFindMany.mockResolvedValue([])
  h.listVnets.mockResolvedValue([])
  h.createVnet.mockResolvedValue({ id: 'vnet-1' })
  h.updateVnet.mockResolvedValue({ id: 'vnet-1' })
  h.deleteVnet.mockResolvedValue({ deleted: true })
})

describe('vDC VNets with an API token of tenant A', () => {
  it.each(CALLS)('%s on a vDC of tenant B: 404, nothing read or written', async (_name, call) => {
    const res = await call('vdc-b')

    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'vDC not found' })
    expect(h.checkPermission).not.toHaveBeenCalled()
    for (const lib of [h.listVnets, h.createVnet, h.updateVnet, h.deleteVnet, h.vnetFindMany]) expect(lib).not.toHaveBeenCalled()
  })

  it.each(CALLS)('%s when the vDC lookup fails: 503 with a generic message, nothing read or written', async (_name, call) => {
    h.vdcFindUnique.mockRejectedValue(new Error('db down: secret details'))
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const res = await call('vdc-a')

    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'Unable to verify token scope' })
    expect(h.checkPermission).not.toHaveBeenCalled()
    for (const lib of [h.listVnets, h.createVnet, h.updateVnet, h.deleteVnet]) expect(lib).not.toHaveBeenCalled()
    errSpy.mockRestore()
  })

  it.each(CALLS)('%s on an unknown vDC: 404', async (_name, call) => {
    expect((await call('vdc-none')).status).toBe(404)
  })

  it.each(CALLS)('%s when the vDC connection is outside the token perimeter: 403', async (_name, call) => {
    h.getPrincipal.mockResolvedValue({ ok: true, principal: { ...TOKEN_A, connectionIds: ['c2'] } })

    const res = await call('vdc-a')

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'Connection not in token scope', connection: 'c1' })
    expect(h.checkPermission).not.toHaveBeenCalled()
  })

  it('a provider token on a tenant vDC reads its VNet list, as a provider session does', async () => {
    h.getPrincipal.mockResolvedValue({ ok: true, principal: { ...TOKEN_A, tenantId: 'default' } })
    h.infra.mockResolvedValue({ kind: 'provider' })

    const res = await LIST(tokenRequest('GET', 'vdc-b', false), listParams('vdc-b'))

    expect(res.status).toBe(200)
    expect(h.checkPermission).toHaveBeenCalledWith('sdn.vnet.view', 'connection', 'c1')
  })

  it.each(CALLS)('%s when the vDC lookup fails: an error, no library call', async (_name, call) => {
    h.vdcFindUnique.mockRejectedValue(new Error('database unavailable'))

    const res = await call('vdc-a')

    expect(res.status).toBeGreaterThanOrEqual(400)
    expect(h.checkPermission).not.toHaveBeenCalled()
    for (const lib of [h.listVnets, h.createVnet, h.updateVnet, h.deleteVnet, h.vnetFindMany]) expect(lib).not.toHaveBeenCalled()
  })

  it('creates on its own vDC, judged on the vDC connection, with no creating user', async () => {
    const res = await CREATE(tokenRequest('POST', 'vdc-a', false), listParams('vdc-a'))

    expect(res.status).toBe(201)
    expect(h.checkPermission).toHaveBeenCalledWith('sdn.vnet.create', 'connection', 'c1')
    expect(h.createVnet).toHaveBeenCalledWith(expect.objectContaining({ vdcId: 'vdc-a', tenantId: 'tenant-a', createdBy: null }))
  })

  it.each([
    ['PUT', 'sdn.vnet.edit', () => PUT(tokenRequest('PUT', 'vdc-a', true), itemParams('vdc-a'))],
    ['DELETE', 'sdn.vnet.delete', () => DELETE(tokenRequest('DELETE', 'vdc-a', true), itemParams('vdc-a'))],
    ['GET', 'sdn.vnet.view', () => GET(tokenRequest('GET', 'vdc-a', true), itemParams('vdc-a'))],
  ] as const)('%s on its own vDC is judged on the vDC connection', async (_m, permission, call) => {
    await call()

    expect(h.checkPermission).toHaveBeenCalledWith(permission, 'connection', 'c1')
  })
})

describe('vDC VNets of a tenant vDC, reached by a provider token (#1404)', () => {
  beforeEach(() => {
    h.getPrincipal.mockResolvedValue({ ok: true, principal: { ...TOKEN_A, tenantId: 'default' } })
    h.currentTenant.mockResolvedValue('default')
    h.infra.mockResolvedValue({ kind: 'provider' })
  })

  it('POST creates the VNet in the tenant that owns the vDC', async () => {
    const res = await CREATE(tokenRequest('POST', 'vdc-b', false), listParams('vdc-b'))

    expect(res.status).toBe(201)
    expect(h.checkPermission).toHaveBeenCalledWith('sdn.vnet.create', 'connection', 'c1')
    expect(h.createVnet).toHaveBeenCalledWith(expect.objectContaining({ vdcId: 'vdc-b', tenantId: 'tenant-b', createdBy: null }))
  })

  it('PUT updates the VNet in the tenant that owns the vDC', async () => {
    await PUT(tokenRequest('PUT', 'vdc-b', true), itemParams('vdc-b'))

    expect(h.updateVnet).toHaveBeenCalledWith('vdc-b', 'tenant-b', 'lan', expect.anything())
  })

  it('DELETE removes the VNet in the tenant that owns the vDC', async () => {
    await DELETE(tokenRequest('DELETE', 'vdc-b', true), itemParams('vdc-b'))

    expect(h.deleteVnet).toHaveBeenCalledWith('vdc-b', 'tenant-b', 'lan')
  })

  it('GET looks the VNet up in the tenant that owns the vDC', async () => {
    await GET(tokenRequest('GET', 'vdc-b', true), itemParams('vdc-b'))

    expect(h.vnetFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { vdcId: 'vdc-b', vdc: { tenantId: 'tenant-b' }, OR: [{ displayName: 'lan' }, { pveName: 'lan' }, { id: 'lan' }] } }))
  })

  it('stays inside its connection perimeter: a tenant vDC on another connection is refused', async () => {
    h.getPrincipal.mockResolvedValue({ ok: true, principal: { ...TOKEN_A, tenantId: 'default', connectionIds: ['c2'] } })

    const res = await CREATE(tokenRequest('POST', 'vdc-b', false), listParams('vdc-b'))

    expect(res.status).toBe(403)
    expect(h.createVnet).not.toHaveBeenCalled()
  })
})

describe('vDC VNets with a session', () => {
  const json = (method: string) => ({ method, body: JSON.stringify({ displayName: 'lan' }), headers: { 'content-type': 'application/json' } })
  const SESSION_CALLS = [
    ['GET list', (vdc: string) => LIST(new Request('http://test.local/x'), listParams(vdc))],
    ['POST list', (vdc: string) => CREATE(new Request('http://test.local/x', json('POST')), listParams(vdc))],
    ['GET item', (vdc: string) => GET(new Request('http://test.local/x'), itemParams(vdc))],
    ['PUT item', (vdc: string) => PUT(new Request('http://test.local/x', json('PUT')), itemParams(vdc))],
    ['DELETE item', (vdc: string) => DELETE(new Request('http://test.local/x', { method: 'DELETE' }), itemParams(vdc))],
  ] as const

  beforeEach(() => {
    h.getPrincipal.mockResolvedValue({ ok: true, principal: SESSION })
  })

  it('keeps the resource-less sdn.vnet.* checks and the session user as creator on its own vDC', async () => {
    expect((await CREATE(new Request('http://test.local/x', json('POST')), listParams('vdc-a'))).status).toBe(201)
    expect(h.checkPermission).toHaveBeenLastCalledWith('sdn.vnet.create')
    expect(h.createVnet).toHaveBeenCalledWith(expect.objectContaining({ createdBy: 'u-1' }))

    expect((await LIST(new Request('http://test.local/x'), listParams('vdc-a'))).status).toBe(200)
    expect(h.checkPermission).toHaveBeenLastCalledWith('sdn.vnet.view')
    expect(h.listVnets).toHaveBeenCalledWith('vdc-a')
    await PUT(new Request('http://test.local/x', json('PUT')), itemParams('vdc-a'))
    expect(h.checkPermission).toHaveBeenLastCalledWith('sdn.vnet.edit')
    expect(h.updateVnet).toHaveBeenCalledWith('vdc-a', 'tenant-a', 'lan', expect.anything())
    await DELETE(new Request('http://test.local/x', { method: 'DELETE' }), itemParams('vdc-a'))
    expect(h.checkPermission).toHaveBeenLastCalledWith('sdn.vnet.delete')
    expect(h.deleteVnet).toHaveBeenCalledWith('vdc-a', 'tenant-a', 'lan')
    await GET(new Request('http://test.local/x'), itemParams('vdc-a'))
    expect(h.checkPermission).toHaveBeenLastCalledWith('sdn.vnet.view')
  })

  it.each(SESSION_CALLS)('%s of tenant A on a vDC of tenant B: 404 like a missing vDC, nothing read or written', async (_name, call) => {
    const foreign = await call('vdc-b')
    const missing = await call('vdc-none')

    expect(foreign.status).toBe(404)
    expect(await foreign.json()).toEqual({ error: 'vDC not found' })
    expect(missing.status).toBe(404)
    expect(await missing.json()).toEqual({ error: 'vDC not found' })
    for (const lib of [h.listVnets, h.createVnet, h.updateVnet, h.deleteVnet, h.vnetFindMany]) expect(lib).not.toHaveBeenCalled()
  })

  it.each(SESSION_CALLS)('%s without the permission: 403 before any vDC lookup', async (_name, call) => {
    h.checkPermission.mockResolvedValue(new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 }))

    expect((await call('vdc-b')).status).toBe(403)
    expect(h.vdcFindUnique).not.toHaveBeenCalled()
  })

  it.each(SESSION_CALLS)('%s when the vDC lookup fails: 503 with a generic message, nothing read or written', async (_name, call) => {
    h.vdcFindUnique.mockRejectedValue(new Error('db down: secret details'))
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const res = await call('vdc-a')

    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'Unable to verify vDC access' })
    for (const lib of [h.listVnets, h.createVnet, h.updateVnet, h.deleteVnet, h.vnetFindMany]) expect(lib).not.toHaveBeenCalled()
    errSpy.mockRestore()
  })

  it('a provider session keeps its fleet view: lists the VNets of a tenant vDC, no vDC lookup', async () => {
    h.getPrincipal.mockResolvedValue({ ok: true, principal: { ...SESSION, tenantId: 'default' } })
    h.currentTenant.mockResolvedValue('default')

    const res = await LIST(new Request('http://test.local/x'), listParams('vdc-b'))

    expect(res.status).toBe(200)
    expect(h.checkPermission).toHaveBeenLastCalledWith('sdn.vnet.view')
    expect(h.listVnets).toHaveBeenCalledWith('vdc-b')
    expect(h.vdcFindUnique).not.toHaveBeenCalled()
    // getCurrentTenantId only answers 'default' to a real provider member now
    // (roadmap#79): no second membership lookup here.
    expect(h.tenantMember).not.toHaveBeenCalled()
  })

  it('a provider session writes on a tenant vDC in the tenant that owns it (#1404)', async () => {
    h.getPrincipal.mockResolvedValue({ ok: true, principal: { ...SESSION, tenantId: 'default' } })
    h.currentTenant.mockResolvedValue('default')

    expect((await CREATE(new Request('http://test.local/x', json('POST')), listParams('vdc-b'))).status).toBe(201)
    expect(h.createVnet).toHaveBeenCalledWith(expect.objectContaining({ vdcId: 'vdc-b', tenantId: 'tenant-b', createdBy: 'u-1' }))
    await PUT(new Request('http://test.local/x', json('PUT')), itemParams('vdc-b'))
    expect(h.updateVnet).toHaveBeenCalledWith('vdc-b', 'tenant-b', 'lan', expect.anything())
    await DELETE(new Request('http://test.local/x', { method: 'DELETE' }), itemParams('vdc-b'))
    expect(h.deleteVnet).toHaveBeenCalledWith('vdc-b', 'tenant-b', 'lan')
  })

  it('a provider session on an unknown vDC stays in its own tenant: the library answers its 404', async () => {
    h.getPrincipal.mockResolvedValue({ ok: true, principal: { ...SESSION, tenantId: 'default' } })
    h.currentTenant.mockResolvedValue('default')
    h.deleteVnet.mockRejectedValue(new Error('vDC not found'))

    const res = await DELETE(new Request('http://test.local/x', { method: 'DELETE' }), itemParams('vdc-none'))

    expect(res.status).toBe(404)
    expect(h.deleteVnet).toHaveBeenCalledWith('vdc-none', 'default', 'lan')
  })

  it.each(SESSION_CALLS)('%s of a session whose tenant is refused (disabled, stale): 503, nothing read or written', async (_name, call) => {
    // getCurrentTenantId fails closed instead of answering 'default' (roadmap#79).
    h.getPrincipal.mockResolvedValue({ ok: true, principal: { ...SESSION, tenantId: 'default' } })
    h.currentTenant.mockRejectedValue(Object.assign(new Error('Tenant not available for this session'), { name: 'TenantAccessError' }))
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const res = await call('vdc-b')

    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'Unable to verify vDC access' })
    for (const lib of [h.listVnets, h.createVnet, h.updateVnet, h.deleteVnet, h.vnetFindMany, h.vdcFindUnique]) expect(lib).not.toHaveBeenCalled()
    errSpy.mockRestore()
  })
})

describe('the VNet firewall switch stays the provider\'s (#1539)', () => {
  function withBody(method: 'POST' | 'PUT', vdcId: string, body: Record<string, unknown>) {
    const req = tokenRequest(method, vdcId, method === 'PUT')
    return new Request(req.url, { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })
  }
  const asProvider = () => {
    h.getPrincipal.mockResolvedValue({ ok: true, principal: { ...TOKEN_A, tenantId: 'default' } })
    h.currentTenant.mockResolvedValue('default')
    h.infra.mockResolvedValue({ kind: 'provider' })
  }

  it('a tenant switching the firewall off on its VNet changes only the rest', async () => {
    const res = await PUT(withBody('PUT', 'vdc-a', { description: 'x', firewall: false }), itemParams('vdc-a'))

    expect(res.status).toBe(200)
    expect(h.updateVnet).toHaveBeenCalledWith('vdc-a', 'tenant-a', 'lan', { description: 'x' })
  })

  it('a tenant VNet is created with its firewall on, whatever the tenant sends', async () => {
    const res = await CREATE(withBody('POST', 'vdc-a', { displayName: 'lan', firewall: false }), listParams('vdc-a'))

    expect(res.status).toBe(201)
    expect(h.createVnet).toHaveBeenCalledWith(expect.objectContaining({ firewall: true }))
  })

  it('the provider keeps the switch on a tenant VNet', async () => {
    asProvider()

    await PUT(withBody('PUT', 'vdc-b', { firewall: false }), itemParams('vdc-b'))
    await CREATE(withBody('POST', 'vdc-b', { displayName: 'lan', firewall: false }), listParams('vdc-b'))

    expect(h.updateVnet).toHaveBeenCalledWith('vdc-b', 'tenant-b', 'lan', { firewall: false })
    expect(h.createVnet).toHaveBeenCalledWith(expect.objectContaining({ firewall: false }))
  })
})
