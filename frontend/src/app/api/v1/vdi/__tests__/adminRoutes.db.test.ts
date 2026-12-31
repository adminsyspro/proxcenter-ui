/**
 * roadmap#285: admin routes of the VDI pools. The caller is injected through
 * the guard (its own tests cover the licence, the session and the right):
 * what is checked here is the tenant scope, the validation and what each
 * action does to the rows.
 */
import { generateKeyPairSync } from 'node:crypto'

import { beforeEach, describe, expect, it, vi, onTestFinished } from 'vitest'

import { prismaTest, testSchema } from '@/__tests__/setup/prisma-test'
import { callRoute } from '@/__tests__/setup/route-test'
import { makeBuild } from '@/__tests__/setup/vdi-build'

import { access, desktop, guests, NOW, pool, resetVdi } from './vdiFixtures'

const auditMock = vi.hoisted(() => vi.fn(async () => 'a'))
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))
vi.mock('@/lib/audit', () => ({ audit: auditMock }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_spec: unknown, h: unknown) => h }))
vi.mock('@/lib/vdi/guard', async (io) => {
  const real = await io<typeof import('@/lib/vdi/guard')>()
  const gate = async () => (access.denied ? { denied: access.denied } : { denied: null, user: access.user })
  return { ...real, requireVdiManage: gate }
})
/** The desktops whose VM Proxmox itself still has, whatever the inventory cache says. */
const onPve = vi.hoisted(() => ({ kept: async (): Promise<string[]> => [] }))
vi.mock('@/lib/vdi/reconcilerRuntime', () => ({ readGuests: async () => guests, readNodeCapacities: async () => null, withoutVm: async (_p: unknown, rows: { id: string }[]) => { const kept = await onPve.kept(); return rows.map(d => d.id).filter(id => !kept.includes(id)) } }))
const loadHistory = vi.hoisted(() => vi.fn(async (_u: unknown, timeframe: string) => ({ timeframe, points: [], desktops: 0, missing: 0 })))
vi.mock('@/lib/vdi/loadHistory', async (io) => ({ ...(await io<typeof import('@/lib/vdi/loadHistory')>()), vdiLoadHistory: loadHistory }))
const systems = vi.hoisted(() => new Map<number, 'windows' | 'linux' | 'other'>())
const osRead = vi.hoisted(() => ({ during: null as null | (() => Promise<void>) }))
vi.mock('@/lib/vdi/templateOs', async (io) => ({ ...(await io<typeof import('@/lib/vdi/templateOs')>()),
  templateOs: async (p: { templateVmid: number }) => {
    const during = osRead.during
    osRead.during = null
    await during?.()
    return { type: systems.get(p.templateVmid) ?? 'windows', name: null }
  },
}))

const { _impl: infra } = await import('@/lib/guestFileRestore/guestAddresses')
const { infrastructureHosts } = infra
const pools = await import('../pools/route')
const onePool = await import('../pools/[poolId]/route')
const entitlements = await import('../pools/[poolId]/entitlements/route')
const desktops = await import('../pools/[poolId]/desktops/route')
const sessions = await import('../sessions/route')
const oneSession = await import('../sessions/[sessionId]/route')
const disconnect = await import('../sessions/[sessionId]/disconnect/route')
const overview = await import('../overview/route')
const load = await import('../overview/load/route')
const options = await import('../options/route')
const portals = await import('../portals/route')
const onePortal = await import('../portals/[portalId]/route')
const broker = await import('../broker/route')
const realms = await import('../realms/route')
const oneRealm = await import('../realms/[realmId]/route')
const vdiUsers = await import('../vdi-users/[vdiUserId]/route')
const { markBrokerConfigSeen } = await import('@/lib/vdi/broker/listenerState')

const body = { name: 'sales', connectionId: 'c1', templateVmid: 28600, templateNode: 'pve1', namePattern: 'vdi-sales-{n}', minSize: 2, maxSize: 4, spareCount: 1, desktopNetworks: ['10.42.0.224/27'] }

beforeEach(async () => {
  auditMock.mockClear()
  onPve.kept = async () => []
  systems.clear()
  osRead.during = null
  loadHistory.mockClear()
  infra.infrastructureHosts = infrastructureHosts
  // The connection of the fixtures is https://pve:8006.
  infra.resolve = async name => (name === 'pve' ? ['10.42.0.101'] : [])
  infra.localAddresses = () => ['127.0.0.1', '::1']
  await resetVdi()
  await prismaTest.vdiPortal.deleteMany({})
})

describe('POST /api/v1/vdi/pools', () => {
  it('creates a provider pool and journals it', async () => {
    const res = await callRoute(pools.POST as any, { body })
    expect(res.status).toBe(201)
    const { data } = await res.json()
    expect(data).toMatchObject({ name: 'sales', tenantId: 'default', vdcId: null, protocols: ['rdp'], maxConcurrentPerNode: 2, enabled: true })
    expect((await prismaTest.vdiPool.findFirstOrThrow()).protocols).toEqual(['rdp'])
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'vdi.pool.create', category: 'vdi', resourceId: data.id }))
  })

  it.each([
    [{ minSize: 5, maxSize: 2 }],
    [{ namePattern: 'vdi-sales' }],
    [{ namePattern: 'vdi {n}' }],
    [{ protocols: ['rdp'] }],
    [{ protocols: ['novnc', 'spice'] }],
    [{ sshPort: 22 }],
    [{ protocols: [] }],
    [{ maxConcurrentPerNode: 10 }],
    [{ targetNode: 'pve9' }],
  ])('refuses %j', async (over) => {
    expect((await callRoute(pools.POST as any, { body: { ...body, ...over } })).status).toBe(400)
  })

  it('refuses a template that does not exist, is not a template or sits on another node', async () => {
    for (const over of [{ templateVmid: 99999 }, { templateNode: 'pve2' }]) {
      const res = await callRoute(pools.POST as any, { body: { ...body, ...over } })
      expect(res.status).toBe(404)
      expect(await res.json()).toEqual({ error: 'template_not_found' })
    }
  })

  it('refuses a name already taken in the tenant', async () => {
    await pool()
    expect((await callRoute(pools.POST as any, { body })).status).toBe(409)
  })

  it('makes a vDC tenant build its pool in its own vDC, from a template of that vDC', async () => {
    access.user = { id: 'mspadmin', tenantId: 'msp' }
    expect((await callRoute(pools.POST as any, { body })).status).toBe(400)
    await vdcSubnets()
    await allow(['10.7.0.0/24'])
    const outside = await callRoute(pools.POST as any, { body: { ...body, vdcId: 'vdc-msp' } })
    expect(outside.status).toBe(404)
    expect(await outside.json()).toEqual({ error: 'template_not_found' })
    const ok = await callRoute(pools.POST as any, { body: { ...body, vdcId: 'vdc-msp', templateVmid: 28700, desktopNetworks: ['10.7.0.0/25'] } })
    expect(ok.status).toBe(201)
    expect((await ok.json()).data).toMatchObject({ tenantId: 'msp', vdcId: 'vdc-msp' })
  })

  it('answers a bare 404 for a vDC of another tenant', async () => {
    access.user = { id: 'admin', tenantId: 'default' }
    const res = await callRoute(pools.POST as any, { body: { ...body, vdcId: 'vdc-msp', templateVmid: 28700 } })
    expect(res.status).toBe(404)
    expect(JSON.stringify(await res.json())).not.toMatch(/MSP|vdc-msp-pool/)
  })

  it('hands back the guard refusal', async () => {
    access.denied = Response.json({ error: 'feature_required' }, { status: 403 })
    expect((await callRoute(pools.POST as any, { body })).status).toBe(403)
    expect(await prismaTest.vdiPool.count()).toBe(0)
  })
})

/** Gives the vDC of the fixtures a VNet with its own subnet, and a stretched network whose subnet belongs to the tenant network. */
async function vdcSubnets() {
  await prismaTest.tenantNetwork.deleteMany({})
  await prismaTest.vdcVnet.create({ data: { id: 'vn1', vdcId: 'vdc-msp', pveName: 'vn1', tag: 101, subnet: { create: { id: 'sn1', cidr: '10.7.0.0/24', gateway: '10.7.0.1' } } } })
  await prismaTest.vdcVnet.create({ data: { id: 'vn2', vdcId: 'vdc-msp', pveName: 'vn2', tag: 102 } })
  await prismaTest.tenantNetwork.create({ data: { id: 'tn1', tenantId: 'msp', name: 'stretched', pveName: 'tn1', vni: 9001, subnet: { create: { id: 'sn2', cidr: '10.8.0.0/24', gateway: '10.8.0.1' } } } })
  await prismaTest.tenantNetworkMember.create({ data: { id: 'tm1', tenantNetworkId: 'tn1', vdcId: 'vdc-msp', vnetId: 'vn2' } })
}

/** The networks the provider allows a tenant. */
const allow = (networks: string[], tenantId = 'msp') => prismaTest.vdiTenantNetworks.upsert({ where: { tenantId }, update: { networks }, create: { tenantId, networks } })

describe('networks of a pool', () => {
  const create = async (over: Record<string, unknown>) => {
    const res = await callRoute(pools.POST as any, { body: { ...body, ...over } })
    return { status: res.status, json: await res.json() }
  }
  const patch = async (b: Record<string, unknown>) => {
    const res = await callRoute(onePool.PATCH as any, { params: { poolId: 'p1' }, method: 'PATCH', body: b as any })
    return { status: res.status, json: await res.json() }
  }
  const stored = () => prismaTest.vdiPool.findUniqueOrThrow({ where: { id: 'p1' } })

  it('stores the rules of the sessions, and journals them, at the creation as in a change', async () => {
    const rules = { idleMinutes: 30, signOutMinutes: 0, powerPolicy: 'off_after_sign_out', allowRestart: false }
    const r = await create(rules)
    expect(r.status).toBe(201)
    expect(r.json.data).toMatchObject(rules)
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'vdi.pool.create', details: expect.objectContaining(rules) }))
    const { id } = r.json.data
    const changed = await callRoute(onePool.PATCH as any, { params: { poolId: id }, method: 'PATCH', body: { signOutMinutes: null, powerPolicy: 'always_on' } as any })
    expect(changed.status).toBe(200)
    expect(await prismaTest.vdiPool.findUnique({ where: { id } })).toMatchObject({ idleMinutes: 30, signOutMinutes: null, powerPolicy: 'always_on', allowRestart: false })
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'vdi.pool.update', details: expect.objectContaining({ changes: { signOutMinutes: null, powerPolicy: 'always_on' } }) }))
  })

  it('stores what goes in and out of the sessions, and refuses files without the clipboard they travel through', async () => {
    const { data } = (await create({})).json
    const fresh = { clipboardToDesktop: true, clipboardFromDesktop: false, filesToDesktop: true, filesFromDesktop: false, printing: false }
    expect(data).toMatchObject(fresh)
    const one = { where: { id: data.id as string } }
    // A pool made before this could be set: everything is allowed.
    const all = { clipboardToDesktop: true, clipboardFromDesktop: true, filesToDesktop: true, filesFromDesktop: true, printing: true }
    await prismaTest.vdiPool.update({ ...one, data: all })
    const patch = async (b: Record<string, unknown>) => {
      const res = await callRoute(onePool.PATCH as any, { params: { poolId: data.id }, method: 'PATCH', body: b as any })
      return { status: res.status, json: await res.json() }
    }
    expect(await patch({ clipboardFromDesktop: false })).toMatchObject({ status: 400, json: { error: 'files_need_clipboard' } })
    const out = { clipboardFromDesktop: false, filesFromDesktop: false }
    expect((await patch(out)).status).toBe(200)
    expect(await prismaTest.vdiPool.findUniqueOrThrow(one)).toMatchObject({ clipboardToDesktop: true, filesToDesktop: true, printing: true, ...out })
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'vdi.pool.update', details: expect.objectContaining({ changes: out }) }))
    expect((await patch({ filesFromDesktop: true })).status).toBe(400)
    await expect(prismaTest.vdiPool.update({ ...one, data: { filesFromDesktop: true } })).rejects.toThrow()
  })

  it('stores what is written over the sessions, in one order, and nothing on a new pool', async () => {
    const { data } = (await create({})).json
    expect(data.watermark).toEqual([])
    const patch = (watermark: string[]) => callRoute(onePool.PATCH as any, { params: { poolId: data.id }, method: 'PATCH', body: { watermark } as any })
    expect((await patch(['machine', 'user'])).status).toBe(200)
    expect((await prismaTest.vdiPool.findUniqueOrThrow({ where: { id: data.id as string } })).watermark).toEqual(['user', 'machine'])
    expect((await patch(['password'])).status).toBe(400)
  })

  it('stores the networks normalised, and journals them', async () => {
    const r = await create({ desktopNetworks: ['10.42.0.230/27'] })
    expect(r.status).toBe(201)
    expect(r.json.data).toMatchObject({ desktopNetworks: ['10.42.0.224/27'], warnings: [] })
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'vdi.pool.create', details: expect.objectContaining({ desktopNetworks: ['10.42.0.224/27'] }) }))
  })

  it.each([
    ['network_invalid', ['10.42.0.224']],
    ['network_too_wide', ['10.0.0.0/8']],
    ['network_contains_infrastructure', ['10.42.0.0/24']],
  ])('refuses to create with %s for %j, naming nothing', async (code, desktopNetworks) => {
    expect(await create({ desktopNetworks })).toEqual({ status: 400, json: { error: code } })
    expect(await prismaTest.vdiPool.count()).toBe(0)
  })

  it('answers 503 when the addresses of the infrastructure cannot be read', async () => {
    vi.spyOn(console, 'error').mockImplementationOnce(() => {})
    infra.infrastructureHosts = async () => { throw new Error('db down') }
    expect(await create({ desktopNetworks: ['10.42.0.224/27'] })).toEqual({ status: 503, json: { error: 'inventory_unavailable' } })
  })

  it('skips a host name that does not resolve instead of refusing every pool', async () => {
    infra.resolve = async () => []
    expect((await create({ desktopNetworks: ['10.42.0.0/24'] })).status).toBe(201)
  })

  it('compares the networks of a tenant with its own clusters with those only, never with the provider', async () => {
    await prismaTest.tenant.upsert({ where: { id: 'own' }, update: {}, create: { id: 'own', name: 'Own', slug: 'own', operatingModel: 'msp', createdAt: new Date(), updatedAt: new Date() } as any })
    await prismaTest.connection.create({
      data: { id: 'c-own', tenantId: 'own', name: 'PVE-OWN', type: 'pve', baseUrl: 'https://own-pve:8006', apiTokenEnc: 'x', hosts: { create: { tenantId: 'own', node: 'pve1', ip: '10.60.0.6' } } },
    })
    try {
      infra.resolve = async name => (name === 'pve' ? ['10.42.0.101'] : name === 'own-pve' ? ['10.60.0.5'] : [])
      access.user = { id: 'ownadmin', tenantId: 'own' }
      await allow(['10.42.0.0/16', '10.60.0.0/16'], 'own')
      const refused = { status: 400, json: { error: 'network_contains_infrastructure' } }
      expect(await create({ connectionId: 'c-own', desktopNetworks: ['10.60.0.6/32'] })).toEqual(refused)
      expect(await create({ connectionId: 'c-own', desktopNetworks: ['10.60.0.4/31'] })).toEqual(refused)
      const provider = await create({ connectionId: 'c-own', desktopNetworks: ['10.42.0.101/32'] })
      expect([provider.status, provider.json.data.warnings]).toEqual([201, []])
      const change = (desktopNetworks: string[]) => callRoute(onePool.PATCH as any, { params: { poolId: provider.json.data.id }, method: 'PATCH', body: { desktopNetworks } })
      expect((await change(['10.60.0.0/24'])).status).toBe(400)
      expect((await change(['10.42.0.0/24'])).status).toBe(200)
    } finally {
      await prismaTest.managedHost.deleteMany({ where: { connectionId: 'c-own' } })
      await prismaTest.connection.delete({ where: { id: 'c-own' } })
    }
  })

  it('does not hold the clusters of a tenant against a pool of the provider', async () => {
    await prismaTest.tenant.upsert({ where: { id: 'own' }, update: {}, create: { id: 'own', name: 'Own', slug: 'own', operatingModel: 'msp', createdAt: new Date(), updatedAt: new Date() } as any })
    await prismaTest.connection.create({ data: { id: 'c-own', tenantId: 'own', name: 'PVE-OWN', type: 'pve', baseUrl: 'https://10.42.0.230:8006', apiTokenEnc: 'x' } })
    try {
      expect((await create({ desktopNetworks: ['10.42.0.224/27'] })).status).toBe(201)
    } finally {
      await prismaTest.connection.delete({ where: { id: 'c-own' } })
    }
  })

  it('keeps a vDC pool inside the subnets of its vDC, those of a stretched network included', async () => {
    access.user = { id: 'mspadmin', tenantId: 'msp' }
    await vdcSubnets()
    await allow(['0.0.0.0/0'])
    const vdc = { vdcId: 'vdc-msp', templateVmid: 28700 }
    for (const outside of ['10.42.0.224/27', '10.42.0.0/24']) {
      expect(await create({ ...vdc, desktopNetworks: [outside] })).toEqual({ status: 400, json: { error: 'network_outside_vdc' } })
    }
    // Whatever the subnets: the tenant creates them.
    await prismaTest.vdcSubnet.update({ where: { id: 'sn1' }, data: { cidr: '0.0.0.0/0' } })
    expect(await create({ ...vdc, desktopNetworks: ['0.0.0.0/0'] })).toEqual({ status: 400, json: { error: 'network_too_wide' } })
    await prismaTest.vdcSubnet.update({ where: { id: 'sn1' }, data: { cidr: '10.7.0.0/24' } })
    const inside = await create({ ...vdc, desktopNetworks: ['10.7.0.0/25', '10.8.0.0/24'] })
    expect(inside.status).toBe(201)
    expect(inside.json.data.desktopNetworks).toEqual(['10.7.0.0/25', '10.8.0.0/24'])
  })

  it('changes the networks when they are sent, and keeps them otherwise', async () => {
    await pool()
    const ok = await patch({ desktopNetworks: ['10.42.0.230/27'] })
    expect(ok.status).toBe(200)
    expect(ok.json.data).toMatchObject({ desktopNetworks: ['10.42.0.224/27'] })
    expect((await patch({ name: 'renamed' })).status).toBe(200)
    expect(await stored()).toMatchObject({ name: 'renamed', desktopNetworks: ['10.42.0.224/27'] })
    expect(await patch({ desktopNetworks: ['10.0.0.0/8'] })).toEqual({ status: 400, json: { error: 'network_too_wide' } })
    expect((await stored()).desktopNetworks).toEqual(['10.42.0.224/27'])
  })

  it('still changes the rest of a pool whose stored networks would be refused today', async () => {
    await pool({ desktopNetworks: ['10.42.0.0/24'] })
    expect((await patch({ spareCount: 2 })).status).toBe(200)
    expect(await stored()).toMatchObject({ spareCount: 2, desktopNetworks: ['10.42.0.0/24'] })
  })

  it('warns the provider that a network overlaps the sources of a portal, on creation and on change', async () => {
    await prismaTest.vdiPortal.create({ data: { id: 'portal1', name: 'hq', publicKey: spki, allowedCidrs: ['192.0.2.9', '10.42.0.240/28'] } })
    expect((await create({ desktopNetworks: ['10.42.0.224/27'] })).json.data.warnings).toEqual(['overlaps_portal_sources'])
    await pool({ name: 'dev' })
    expect((await patch({ desktopNetworks: ['10.42.0.248/29'] })).json.data.warnings).toEqual(['overlaps_portal_sources'])
    expect((await patch({ desktopNetworks: ['192.0.2.0/24'] })).json.data.warnings).toEqual(['overlaps_portal_sources'])
    expect((await patch({ desktopNetworks: ['10.50.0.0/24'] })).json.data.warnings).toEqual([])
  })

  it('says nothing of the portals to a tenant', async () => {
    access.user = { id: 'mspadmin', tenantId: 'msp' }
    await vdcSubnets()
    await allow(['10.7.0.0/24'])
    await prismaTest.vdiPortal.create({ data: { id: 'portal1', name: 'hq', publicKey: spki, allowedCidrs: ['10.7.0.0/24'] } })
    const r = await create({ vdcId: 'vdc-msp', templateVmid: 28700, desktopNetworks: ['10.7.0.0/24'] })
    expect([r.status, r.json.data.warnings]).toEqual([201, []])
  })
})

describe('what RDP asks of a pool', () => {
  const rdp = { ...body, namePattern: 'vdi-{n}' }
  const create = async (over: Record<string, unknown> = {}) => {
    const res = await callRoute(pools.POST as any, { body: { ...rdp, ...over } })
    return { status: res.status, json: await res.json() }
  }
  const patch = async (b: Record<string, unknown>) => {
    const res = await callRoute(onePool.PATCH as any, { params: { poolId: 'p1' }, method: 'PATCH', body: b as any })
    return { status: res.status, json: await res.json() }
  }
  const refused = (error: string) => ({ status: 400, json: { error } })
  const vdcPool = { vdcId: 'vdc-msp', templateVmid: 28700, desktopNetworks: ['10.7.0.0/25'] }
  const asTenant = async () => {
    access.user = { id: 'mspadmin', tenantId: 'msp' }
    await vdcSubnets()
  }

  it('creates a provider pool without any list', async () => {
    const r = await create({ maxSize: 500 })
    expect(r.status).toBe(201)
    expect(r.json.data).toMatchObject({ desktopNetworks: ['10.42.0.224/27'] })
  })

  it.each([[undefined], [[]]])('needs networks (%j)', async (desktopNetworks) => {
    expect(await create({ desktopNetworks })).toEqual(refused('networks_required'))
    expect(await prismaTest.vdiPool.count()).toBe(0)
  })

  it.each([['windows'], ['linux']] as const)('takes a %s template', async (os) => {
    systems.set(28600, os)
    expect((await create()).status).toBe(201)
  })

  it('refuses a template of another system, or that cannot be read', async () => {
    systems.set(28600, 'other')
    expect(await create()).toEqual(refused('rdp_template_os'))
    expect(await prismaTest.vdiPool.count()).toBe(0)
  })

  it.each([
    ['poste-comptabilite-{n}', 3],
    ['vdi.sales-{n}', 3],
    ['abcdefghijklm{n}', 100],
    ['vdi-{n}-', 3],
  ])('refuses the name pattern %s with %i desktops', async (namePattern, maxSize) => {
    expect(await create({ namePattern, maxSize, minSize: 0 })).toEqual(refused('rdp_name_pattern'))
  })

  it('refuses names made of digits only', async () => {
    expect(await create({ namePattern: '100{n}' })).toEqual(refused('rdp_name_pattern'))
  })

  it('accepts a name of exactly 15 characters', async () => {
    expect((await create({ namePattern: 'abcdefghijklm{n}', maxSize: 99 })).status).toBe(201)
  })

  it('still applies the network rules every pool has', async () => {
    expect(await create({ desktopNetworks: ['10.42.0.0/24'] })).toEqual(refused('network_contains_infrastructure'))
    expect(await create({ desktopNetworks: ['nope'] })).toEqual(refused('network_invalid'))
  })

  it.each([[null], [[]]])('does not let a tenant without a list (%j) create a pool', async (list) => {
    await asTenant()
    if (list) await allow(list)
    expect(await create(vdcPool)).toEqual(refused('tenant_networks_missing'))
    expect(await create({ ...vdcPool, desktopNetworks: [] })).toEqual(refused('tenant_networks_missing'))
    expect(await prismaTest.vdiPool.count()).toBe(0)
  })

  it('keeps a pool of a tenant inside its list, on top of the subnets of its vDC', async () => {
    await asTenant()
    await allow(['10.7.0.0/24', '10.99.0.0/24'])
    expect(await create({ ...vdcPool, desktopNetworks: ['10.7.0.0/25', '10.8.0.0/24'] })).toEqual(refused('network_not_allowed'))
    expect(await create({ ...vdcPool, desktopNetworks: ['10.99.0.0/24'] })).toEqual(refused('network_outside_vdc'))
    expect((await create(vdcPool)).status).toBe(201)
  })

  it('says network_not_allowed before anything about addresses, and names nothing', async () => {
    await prismaTest.tenant.upsert({ where: { id: 'own' }, update: {}, create: { id: 'own', name: 'Own', slug: 'own', operatingModel: 'msp', createdAt: new Date(), updatedAt: new Date() } as any })
    await prismaTest.connection.create({ data: { id: 'c-own', tenantId: 'own', name: 'PVE-OWN', type: 'pve', baseUrl: 'https://10.60.0.5:8006', apiTokenEnc: 'x' } })
    try {
      access.user = { id: 'ownadmin', tenantId: 'own' }
      const own = { connectionId: 'c-own', desktopNetworks: ['10.60.0.0/24'] }
      expect(await create(own)).toEqual(refused('tenant_networks_missing'))
      await prismaTest.vdiTenantNetworks.create({ data: { tenantId: 'own', networks: ['10.61.0.0/24'] } })
      expect(await create(own)).toEqual(refused('network_not_allowed'))
    } finally {
      await prismaTest.vdiTenantNetworks.deleteMany({ where: { tenantId: 'own' } })
      await prismaTest.connection.delete({ where: { id: 'c-own' } })
    }
  })

  describe('a pool made before RDP, which offers nothing', () => {
    /** Refused by every RDP rule: no network, another system, a name Windows does not take. */
    beforeEach(async () => {
      await pool({ protocols: [], namePattern: 'poste-comptabilite-{n}' })
      systems.set(28600, 'other')
    })
    const stored = () => prismaTest.vdiPool.findUniqueOrThrow({ where: { id: 'p1' } })

    it('is renamed, paused and resized without any of the rules, and still offers nothing', async () => {
      for (const change of [{ name: 'renamed' }, { enabled: false }, { maxSize: 9 }, { namePattern: 'comptabilite-paris-{n}' }, { desktopNetworks: ['10.42.0.224/27'] }, { desktopNetworks: [] }]) {
        const r = await patch(change)
        expect(r, JSON.stringify(change)).toMatchObject({ status: 200, json: { data: { ...change, protocols: [] } } })
        expect(await stored()).toMatchObject({ ...change, protocols: [] })
      }
    })

    it('cannot be given RDP', async () => {
      for (const protocols of [['rdp'], [], ['novnc']]) {
        expect(await patch({ name: 'renamed', protocols })).toMatchObject({ status: 400, json: { error: 'invalid_input' } })
      }
      expect(await stored()).toMatchObject({ name: 'sales', protocols: [] })
    })
  })

  it('does not let a pool lose its networks, or take a name or size Windows refuses', async () => {
    await pool({ desktopNetworks: ['10.42.0.224/27'], namePattern: 'abcdefghijklm{n}' })
    expect(await patch({ desktopNetworks: [] })).toEqual(refused('networks_required'))
    expect(await patch({ namePattern: 'poste-comptabilite-{n}' })).toEqual(refused('rdp_name_pattern'))
    expect(await patch({ maxSize: 100 })).toEqual(refused('rdp_name_pattern'))
  })

  it('renames, pauses and resizes a pool that the rules would refuse today, even when the form sends everything', async () => {
    await asTenant()
    await pool({ tenantId: 'msp', vdcId: 'vdc-msp', templateVmid: 28700, desktopNetworks: ['10.7.0.0/25'], namePattern: 'poste-comptabilite-{n}' })
    systems.set(28700, 'other')
    const unchanged = { desktopNetworks: ['10.7.0.0/25'], namePattern: 'poste-comptabilite-{n}', maxSize: 3 }
    expect((await patch({ ...unchanged, name: 'renamed', enabled: false, spareCount: 0 })).status).toBe(200)
    expect((await patch({ name: 'again' })).status).toBe(200)
  })

  it('checks a raised size as a whole: more desktops go into those networks', async () => {
    await asTenant()
    await pool({ tenantId: 'msp', vdcId: 'vdc-msp', templateVmid: 28700, desktopNetworks: ['10.7.0.0/25'], namePattern: 'vdi-{n}' })
    expect(await patch({ maxSize: 4 })).toEqual(refused('tenant_networks_missing'))
    await allow(['10.8.0.0/24'])
    expect(await patch({ maxSize: 4 })).toEqual(refused('network_not_allowed'))
    await allow(['10.7.0.0/24'])
    systems.set(28700, 'other')
    expect(await patch({ maxSize: 4 })).toEqual(refused('rdp_template_os'))
    systems.clear()
    expect((await patch({ maxSize: 4 })).status).toBe(200)
  })

  it('checks only the names when the pool shrinks or its name pattern changes, whatever its list became', async () => {
    await asTenant()
    await pool({ tenantId: 'msp', vdcId: 'vdc-msp', templateVmid: 28700, desktopNetworks: ['10.7.0.0/25'], namePattern: 'vdi-{n}' })
    systems.set(28700, 'other')
    expect((await patch({ maxSize: 2 })).status).toBe(200)
    expect((await patch({ namePattern: 'win-{n}' })).status).toBe(200)
    expect(await patch({ namePattern: 'poste-comptabilite-{n}' })).toEqual(refused('rdp_name_pattern'))
  })

  it('does not write a change checked against a pool that another change has moved meanwhile', async () => {
    await asTenant()
    await allow(['10.7.0.0/24'])
    await pool({ tenantId: 'msp', vdcId: 'vdc-msp', templateVmid: 28700, desktopNetworks: ['10.7.0.0/25'], namePattern: 'vdi-{n}' })
    let other: unknown
    // While the change that raises the size reads the template, another moves the networks it was checked against.
    osRead.during = async () => { other = (await patch({ desktopNetworks: ['10.7.0.128/25'] })).status }
    expect(await patch({ maxSize: 4 })).toEqual({ status: 409, json: { error: 'pool_changed' } })
    expect(other).toBe(200)
    expect(await prismaTest.vdiPool.findUniqueOrThrow({ where: { id: 'p1' } })).toMatchObject({ maxSize: 3, desktopNetworks: ['10.7.0.128/25'] })
  })

  /** A change of p1 during which `meanwhile` happens: after the route has read the pool, before it writes. */
  const patchDuring = async (b: Record<string, unknown>, meanwhile: Record<string, unknown>) => {
    const req = { json: async () => { await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: meanwhile }); return b } }
    const res = await (onePool.PATCH as any)(req, { params: Promise.resolve({ poolId: 'p1' }) })
    return { status: res.status, json: await res.json() }
  }
  const row = () => prismaTest.vdiPool.findUniqueOrThrow({ where: { id: 'p1' } })

  it('does not refuse a rename or a pause for a change of what it did not check', async () => {
    await pool()
    expect((await patchDuring({ name: 'renamed', enabled: false }, { desktopNetworks: ['10.42.0.224/27'], maxSize: 9 })).status).toBe(200)
    expect(await row()).toMatchObject({ name: 'renamed', enabled: false, maxSize: 9 })
  })

  it('does not let two changes of the sizes put the minimum above the maximum', async () => {
    await pool()
    expect(await patchDuring({ maxSize: 2 }, { minSize: 3 })).toEqual({ status: 409, json: { error: 'pool_changed' } })
    expect(await row()).toMatchObject({ minSize: 3, maxSize: 3 })
  })

  it('does not enable a pool that a deletion took meanwhile', async () => {
    await pool({ enabled: false })
    expect(await patchDuring({ enabled: true }, { deletingAt: new Date() })).toEqual({ status: 409, json: { error: 'pool_deleting' } })
    expect((await row()).enabled).toBe(false)
  })

  it('accepts a change that changes nothing', async () => {
    await pool()
    expect((await patch({})).status).toBe(200)
  })

  it('checks changed networks of a tenant pool against its list', async () => {
    await asTenant()
    await allow(['10.7.0.0/25'])
    await pool({ tenantId: 'msp', vdcId: 'vdc-msp', templateVmid: 28700, desktopNetworks: ['10.7.0.0/25'], namePattern: 'vdi-{n}' })
    expect(await patch({ desktopNetworks: ['10.7.0.0/24'] })).toEqual(refused('network_not_allowed'))
    expect((await patch({ desktopNetworks: ['10.7.0.0/26'] })).status).toBe(200)
  })
})

describe('GET /api/v1/vdi/pools', () => {
  it('lists the pools of the tenant only, with their desktop counts', async () => {
    await pool()
    await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'alice' })
    await desktop('d2', 28602, 'ready')
    await prismaTest.vdiPool.create({ data: { id: 'p2', tenantId: 'msp', vdcId: 'vdc-msp', connectionId: 'c1', name: 'msp-pool', templateVmid: 28700, templateNode: 'pve1', namePattern: 'm-{n}', minSize: 1, maxSize: 1, spareCount: 0 } })
    const { data } = await (await callRoute(pools.GET as any)).json()
    expect(data.map((p: any) => p.id)).toEqual(['p1'])
    expect(data[0].counts).toMatchObject({ total: 2, ready: 1, assigned: 1 })
  })

  it('counts the desktops prepared for RDP, and shows no fingerprint', async () => {
    await pool({ desktopNetworks: ['10.42.0.0/24'] })
    const rdpCertFingerprint = `sha256:${'ab:'.repeat(31)}ab`
    await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'alice', rdpCertFingerprint })
    await desktop('d2', 28602, 'provisioning', { prepStep: 'stop', rdpCertFingerprint })
    await desktop('d3', 28603, 'provisioning')
    // Verified, then failed: nobody can open it.
    await desktop('d4', 28604, 'error', { error: 'rdp_role_failed', rdpCertFingerprint })
    const params = { poolId: 'p1' }
    const answers = [
      (await (await callRoute(pools.GET as any)).json()).data[0],
      (await (await callRoute(onePool.GET as any, { params, method: 'GET' })).json()).data,
      (await (await callRoute(onePool.PATCH as any, { params, method: 'PATCH', body: { spareCount: 2 } })).json()).data,
    ]
    for (const a of answers) {
      expect(a.counts).toMatchObject({ total: 4, prepared: 1, provisioning: 2, error: 1 })
      expect(JSON.stringify(a)).not.toContain('sha256')
    }
  })
})

describe('PATCH and DELETE /api/v1/vdi/pools/[poolId]', () => {
  it('checks min <= max against the stored values', async () => {
    await pool({ maxSize: 3 })
    expect((await callRoute(onePool.PATCH as any, { params: { poolId: 'p1' }, method: 'PATCH', body: { minSize: 4 } })).status).toBe(400)
    const ok = await callRoute(onePool.PATCH as any, { params: { poolId: 'p1' }, method: 'PATCH', body: { minSize: 3, enabled: false } })
    expect(ok.status).toBe(200)
    expect(await prismaTest.vdiPool.findUnique({ where: { id: 'p1' } })).toMatchObject({ minSize: 3, enabled: false })
  })

  it('refuses to move a pool to another template or node', async () => {
    await pool()
    expect((await callRoute(onePool.PATCH as any, { params: { poolId: 'p1' }, method: 'PATCH', body: { templateVmid: 28700 } })).status).toBe(400)
    expect((await callRoute(onePool.PATCH as any, { params: { poolId: 'p1' }, method: 'PATCH', body: { targetNode: 'pve9' } })).status).toBe(400)
  })

  it('answers 404 for the pool of another tenant', async () => {
    await pool({ tenantId: 'msp', vdcId: 'vdc-msp' })
    expect((await callRoute(onePool.PATCH as any, { params: { poolId: 'p1' }, method: 'PATCH', body: { minSize: 1 } })).status).toBe(404)
    expect((await callRoute(onePool.DELETE as any, { params: { poolId: 'p1' }, method: 'DELETE' })).status).toBe(404)
  })

  it('deletes through the reconciler: desktops to destroy, pool disabled', async () => {
    await pool()
    await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'alice' })
    const res = await callRoute(onePool.DELETE as any, { params: { poolId: 'p1' }, method: 'DELETE' })
    expect(res.status).toBe(202)
    expect(await prismaTest.vdiPool.findUnique({ where: { id: 'p1' } })).toMatchObject({ enabled: false, deletingAt: expect.any(Date) })
    expect((await prismaTest.vdiDesktop.findUnique({ where: { id: 'd1' } }))?.state).toBe('deleting')
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'vdi.pool.delete' }))
  })
})

describe('entitlements', () => {
  it('grants a user of the tenant and an IdP group, and refuses a duplicate', async () => {
    await pool()
    const post = (b: unknown) => callRoute(entitlements.POST as any, { params: { poolId: 'p1' }, body: b as any })
    expect((await post({ vdiUserId: 'alice' })).status).toBe(201)
    expect((await post({ realmId: 'r-default', groupRef: 'CN=VDI-Sales,OU=Groups' })).status).toBe(201)
    expect((await post({ vdiUserId: 'alice' })).status).toBe(409)
    expect((await post({ realmId: 'r-default', groupRef: 'CN=VDI-Sales,OU=Groups' })).status).toBe(409)
    expect((await post({ vdiUserId: 'alice', groupRef: 'x' })).status).toBe(400)
    expect((await post({ vdiUserId: 'alice', realmId: 'r-default' })).status).toBe(400)
    const { data } = await (await callRoute(entitlements.GET as any, { params: { poolId: 'p1' } })).json()
    expect(data.map((e: any) => e.vdiUserEmail ?? e.groupRef).sort()).toEqual(['CN=VDI-Sales,OU=Groups', 'alice@x.test'])
    // A user entitlement carries the realm of the user, like a group does.
    expect(data.find((e: any) => e.vdiUserId === 'alice')).toMatchObject({ realmName: 'corp', realmKind: 'ldap' })
  })

  it('binds a group to a realm: refuses a group without realm, a realm of another tenant, accepts the same group in two realms', async () => {
    await pool()
    await prismaTest.vdiRealm.create({ data: { id: 'r-sso', tenantId: 'default', kind: 'oidc', name: 'sso' } })
    const post = (b: unknown) => callRoute(entitlements.POST as any, { params: { poolId: 'p1' }, body: b as any })
    const bare = await post({ groupRef: 'g' })
    expect([bare.status, (await bare.json()).error]).toEqual([400, 'invalid_input'])
    const foreign = await post({ realmId: 'r-msp', groupRef: 'g' })
    expect([foreign.status, await foreign.json()]).toEqual([404, { error: 'realm_not_found' }])
    const first = await post({ realmId: 'r-default', groupRef: 'g' })
    expect(first.status).toBe(201)
    expect((await first.json()).data.realmId).toBe('r-default')
    expect((await post({ realmId: 'r-sso', groupRef: 'g' })).status).toBe(201)
    const { data } = await (await callRoute(entitlements.GET as any, { params: { poolId: 'p1' } })).json()
    expect(data.map((e: any) => [e.realmName, e.realmKind, e.groupRef]).sort()).toEqual([['corp', 'ldap', 'g'], ['sso', 'oidc', 'g']])
  })

  it('refuses a user of another tenant without naming it', async () => {
    await pool()
    const res = await callRoute(entitlements.POST as any, { params: { poolId: 'p1' }, body: { vdiUserId: 'mspuser' } })
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'user_not_found' })
  })

  it('answers 404 for a VdiUser that does not exist at all, same code', async () => {
    await pool()
    const res = await callRoute(entitlements.POST as any, { params: { poolId: 'p1' }, body: { vdiUserId: 'ghost' } })
    expect([res.status, await res.json()]).toEqual([404, { error: 'user_not_found' }])
  })

  it('removes an entitlement of this pool only', async () => {
    await pool()
    await prismaTest.vdiEntitlement.create({ data: { id: 'e1', poolId: 'p1', vdiUserId: 'alice' } })
    expect((await callRoute(entitlements.DELETE as any, { params: { poolId: 'p1' }, method: 'DELETE', searchParams: { id: 'e1' } })).status).toBe(200)
    expect(await prismaTest.vdiEntitlement.count()).toBe(0)
    expect((await callRoute(entitlements.DELETE as any, { params: { poolId: 'p1' }, method: 'DELETE', searchParams: { id: 'e1' } })).status).toBe(404)
  })
})

describe('desktops', () => {
  const act = (b: unknown) => callRoute(desktops.POST as any, { params: { poolId: 'p1' }, body: b as any })

  it('lists the desktops with their power state from the inventory and their user', async () => {
    await pool()
    guests.set(28601, { node: 'pve1', status: 'running', template: false })
    await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'alice' })
    const { data } = await (await callRoute(desktops.GET as any, { params: { poolId: 'p1' } })).json()
    expect(data[0]).toMatchObject({ id: 'd1', power: 'running', assignedVdiUser: { email: 'alice@x.test', name: 'ALICE', realmName: 'corp', realmKind: 'ldap' } })
  })

  it('gives each desktop the portal of its open session, none when closed, hidden from tenants', async () => {
    await pool()
    await prismaTest.vdiPortal.create({ data: { id: 'portal1', name: 'hq-portal', publicKey: spki, allowedCidrs: [] } })
    await desktop('d1', 28601, 'in_use', { assignedVdiUserId: 'alice' })
    await desktop('d2', 28602, 'assigned', { assignedVdiUserId: 'bob' })
    await desktop('d3', 28603, 'ready')
    await prismaTest.vdiSession.create({ data: { id: 'so', desktopId: 'd1', vdiUserId: 'alice', portalId: 'portal1', protocol: 'spice' } })
    await prismaTest.vdiSession.create({ data: { id: 'sc', desktopId: 'd2', vdiUserId: 'bob', portalId: 'portal1', protocol: 'novnc', endedAt: new Date() } })
    const { data } = await (await callRoute(desktops.GET as any, { params: { poolId: 'p1' } })).json()
    const by = (id: string) => data.find((d: any) => d.id === id)
    expect(by('d1').portalName).toBe('hq-portal')
    expect(by('d2').portalName).toBeNull()
    expect(by('d3').portalName).toBeNull()
  })

  it('never names the portal to a tenant that is not the provider', async () => {
    await pool({ id: 'pm', tenantId: 'msp', name: 'msp-pool' })
    await prismaTest.vdiPortal.create({ data: { id: 'portal1', name: 'hq-portal', publicKey: spki, allowedCidrs: [] } })
    await prismaTest.vdiDesktop.create({ data: { id: 'dm', poolId: 'pm', vmid: 28701, node: 'pve1', name: 'm1', state: 'in_use', assignedVdiUserId: 'mspuser' } })
    await prismaTest.vdiSession.create({ data: { id: 'sm', desktopId: 'dm', vdiUserId: 'mspuser', portalId: 'portal1', protocol: 'spice' } })
    access.user = { id: 'mspadmin', tenantId: 'msp' }
    const { data } = await (await callRoute(desktops.GET as any, { params: { poolId: 'pm' } })).json()
    expect(data[0].portalName).toBeNull()
  })

  it('never answers with the Windows account of a desktop, listing it or acting on it', async () => {
    await pool()
    const secrets = { windowsAccount: 'win-account-value', windowsPasswordEnc: 'win-password-value', machineSid: 'S-1-5-21-value', rdpCertFingerprint: 'sha256:cert-value' }
    await desktop('d1', 28601, 'error', { ...secrets, assignedVdiUserId: 'alice' })
    const answers = [
      await callRoute(desktops.GET as any, { params: { poolId: 'p1' } }),
      await act({ action: 'retry', desktopId: 'd1' }),
    ]
    for (const res of answers) {
      expect(res.status).toBe(200)
      const text = await res.text()
      expect(text).toContain('"id":"d1"')
      expect(text).toContain('alice@x.test')
      for (const [key, value] of Object.entries(secrets)) {
        expect(text).not.toContain(key)
        expect(text).not.toContain(value)
      }
    }
  })

  it('does not hand out a desktop that carried the account of somebody', async () => {
    await pool()
    await desktop('d1', 28601, 'ready', { windowsPasswordEnc: 'enc' })
    const res = await act({ action: 'assign', desktopId: 'd1', vdiUserId: 'alice' })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'not_ready' })
  })

  it('assigns a ready desktop to a user of the tenant, once per pool', async () => {
    await pool()
    const rdpCertFingerprint = `sha256:${'ab:'.repeat(31)}ab`
    await desktop('d1', 28601, 'ready', { rdpCertFingerprint }); await desktop('d2', 28602, 'ready', { rdpCertFingerprint })
    expect((await act({ action: 'assign', desktopId: 'd1', vdiUserId: 'alice' })).status).toBe(200)
    expect((await prismaTest.vdiDesktop.findUnique({ where: { id: 'd1' } }))).toMatchObject({ state: 'assigned', assignedVdiUserId: 'alice' })
    expect((await act({ action: 'assign', desktopId: 'd2', vdiUserId: 'alice' })).status).toBe(409)
    expect((await act({ action: 'assign', desktopId: 'd2', vdiUserId: 'mspuser' })).status).toBe(404)
  })

  it('refuses to assign a desktop to a VdiUser of another tenant, naming nothing', async () => {
    await pool()
    await desktop('d1', 28601)
    const res = await act({ action: 'assign', desktopId: 'd1', vdiUserId: 'mspuser' })
    expect(res.status).toBe(404)
    const text = JSON.stringify(await res.json())
    expect(text).toBe('{"error":"user_not_found"}')
    expect(text).not.toMatch(/msp/i)
    expect(await prismaTest.vdiDesktop.findUnique({ where: { id: 'd1' } })).toMatchObject({ state: 'ready', assignedVdiUserId: null })
  })

  it('refuses to assign a desktop to a disabled VdiUser', async () => {
    await pool()
    await desktop('d1', 28601)
    await prismaTest.vdiUser.update({ where: { id: 'alice' }, data: { disabled: true } })
    expect((await act({ action: 'assign', desktopId: 'd1', vdiUserId: 'alice' })).status).toBe(404)
  })

  it('frees an assigned desktop by resetting it, refuses one in use or not assigned', async () => {
    await pool()
    await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'alice' })
    await desktop('d2', 28602, 'in_use', { assignedVdiUserId: 'bob' })
    await desktop('d3', 28603, 'ready')
    expect((await act({ action: 'unassign', desktopId: 'd1' })).status).toBe(200)
    expect(await prismaTest.vdiDesktop.findUnique({ where: { id: 'd1' } })).toMatchObject({ state: 'deleting', assignedVdiUserId: null })
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'vdi.desktop.unassign', resourceId: 'd1', details: expect.objectContaining({ reset: true, vdiUserId: 'alice' }) }))
    const inUse = await act({ action: 'unassign', desktopId: 'd2' })
    expect(inUse.status).toBe(409)
    expect(await inUse.json()).toEqual({ error: 'in_use' })
    expect(await prismaTest.vdiDesktop.findUnique({ where: { id: 'd2' } })).toMatchObject({ state: 'in_use', assignedVdiUserId: 'bob' })
    const ready = await act({ action: 'unassign', desktopId: 'd3' })
    expect(ready.status).toBe(409)
    expect(await ready.json()).toEqual({ error: 'not_assigned' })
    expect(await prismaTest.vdiDesktop.findUnique({ where: { id: 'd3' } })).toMatchObject({ state: 'ready' })
  })

  it('retries a desktop in error and deletes any desktop through the reconciler', async () => {
    await pool()
    await desktop('d1', 28601, 'error', { error: 'vm_missing' })
    await desktop('d2', 28602, 'ready')
    expect((await act({ action: 'retry', desktopId: 'd2' })).status).toBe(409)
    expect((await act({ action: 'retry', desktopId: 'd1' })).status).toBe(200)
    expect((await act({ action: 'delete', desktopId: 'd2' })).status).toBe(200)
    const states = (await prismaTest.vdiDesktop.findMany({ orderBy: { id: 'asc' } })).map(d => d.state)
    expect(states).toEqual(['deleting', 'deleting'])
  })

  it('neither deletes nor rebuilds a desktop still being cloned', async () => {
    await pool()
    await desktop('d1', 28620, 'provisioning')
    const del = await act({ action: 'delete', desktopId: 'd1' })
    expect([del.status, await del.json()]).toEqual([409, { error: 'provisioning' }])
    const retry = await act({ action: 'retry', desktopId: 'd1' })
    expect([retry.status, await retry.json()]).toEqual([409, { error: 'provisioning' }])
    expect((await prismaTest.vdiDesktop.findUnique({ where: { id: 'd1' } }))?.state).toBe('provisioning')
  })

  it('deletes or rebuilds a desktop that waits for its first boot, not one further in its preparation', async () => {
    await pool()
    const state = async (id: string) => (await prismaTest.vdiDesktop.findUnique({ where: { id } }))?.state
    let vmid = 28620
    for (const action of ['delete', 'retry'] as const) {
      await desktop(`${action}-boot`, vmid++, 'provisioning', { prepStep: 'boot' })
      expect((await act({ action, desktopId: `${action}-boot` })).status).toBe(200)
      expect(await state(`${action}-boot`)).toBe('deleting')
      for (const prepStep of ['configure', 'verify', 'stop']) {
        const id = `${action}-${prepStep}`
        await desktop(id, vmid++, 'provisioning', { prepStep })
        const res = await act({ action, desktopId: id })
        expect([res.status, await res.json()], id).toEqual([409, { error: 'provisioning' }])
        expect(await state(id)).toBe('provisioning')
      }
    }
  })

  it('answers 404 for a desktop of another pool', async () => {
    await pool()
    expect((await act({ action: 'delete', desktopId: 'nope' })).status).toBe(404)
  })
})

describe('forgetting the computers a domain will not give back', () => {
  const forget = (...desktopIds: string[]) => callRoute(desktops.POST as any, { params: { poolId: 'p1' }, body: { action: 'forget', desktopIds } })
  const GUID = 'a1b2c3d4-0000-4000-8000-000000000001'
  const stuck = (id: string, vmid: number, over = {}) => desktop(id, vmid, 'deleting', { error: 'ad_unreachable', adObjectGuid: GUID, adController: 'dc1.customer.example', ...over })
  const left = async () => (await prismaTest.vdiDesktop.findMany({ orderBy: { id: 'asc' } })).map(d => d.id)
  const journal = () => auditMock.mock.calls.map(c => (c as any[])[0])

  beforeEach(async () => {
    await prismaTest.vdiDomain.create({ data: { id: 'dom1', name: 'Customer', dnsName: 'customer.example', netbiosName: 'CUSTOMER', controllers: ['dc1.customer.example'], bindUser: 'svc', bindPasswordEnc: 'x', computersOu: 'OU=VDI,DC=customer,DC=example' } })
    await pool({ domainId: 'dom1', deletingAt: NOW })
  })

  it('lets those go that were asked for, each named in the journal with the VM it no longer has, and says nothing of the directory', async () => {
    await stuck('d1', 28601)
    await stuck('d2', 28602, { error: 'ad_refused' })
    await stuck('d3', 28603)
    const res = await forget('d1', 'd2')
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({ forgotten: ['d1', 'd2'] })
    expect(await left()).toEqual(['d3'])
    expect(journal()).toEqual([28601, 28602].map(vmid => ({
      action: 'vdi.desktop.domain_leave', category: 'vdi', resourceType: 'vdi_desktop', resourceId: `d${vmid - 28600}`, resourceName: `vdi-sales-${vmid - 28600}`, tenantId: 'default',
      status: 'warning', errorMessage: 'ad_forgotten', details: { poolId: 'p1', vmid, node: 'pve1', vmGone: true, domainId: 'dom1', objectGuid: GUID },
    })))
    // In the transaction that lets the desktop go.
    for (const call of auditMock.mock.calls as any[]) expect(call[1]).toHaveProperty('vdiDesktop')
    expect(JSON.stringify(journal())).not.toContain('customer.example')
  })

  it('says in the journal that it was a server, in a pool of applications', async () => {
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { type: 'apps' } })
    await stuck('d1', 28601)
    expect((await forget('d1')).status).toBe(200)
    expect(journal()).toEqual([expect.objectContaining({ errorMessage: 'ad_forgotten', details: expect.objectContaining({ server: true }) })])
  })

  it.each([
    ['whose VM is still being destroyed', 'deleting', null],
    ['whose VM could not be destroyed', 'deleting', 'destroy_failed'],
    ['in error', 'error', 'ad_unreachable'],
    ['in use', 'in_use', 'ad_refused'],
  ])('never one %s', async (_what, state, error) => {
    await desktop('d1', 28601, state, { error, adObjectGuid: GUID })
    const res = await forget('d1')
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'computer_not_stuck' })
    expect(await left()).toEqual(['d1'])
    expect(journal()).toEqual([])
  })

  it('never one whose VM Proxmox shows again: the others go', async () => {
    await stuck('d1', 28601)
    await stuck('d2', 28602)
    onPve.kept = async () => ['d1']
    expect((await (await forget('d1', 'd2')).json()).data).toEqual({ forgotten: ['d2'] })
    const res = await forget('d1')
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'computer_not_stuck' })
    expect(await left()).toEqual(['d1'])
  })

  it('never while Proxmox cannot say whether the VM is gone', async () => {
    await stuck('d1', 28601)
    onPve.kept = async () => { throw new Error('connect ECONNREFUSED') }
    const res = await forget('d1')
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'inventory_unavailable' })
    expect(await left()).toEqual(['d1'])
  })

  it('never one of another pool, nor for a tenant that does not own the pool, nor for nobody', async () => {
    await prismaTest.vdiPool.create({ data: { id: 'p2', tenantId: 'default', connectionId: 'c1', name: 'other', templateVmid: 28600, templateNode: 'pve1', namePattern: 'o-{n}', minSize: 0, maxSize: 1, spareCount: 0 } })
    await stuck('d9', 28609, { poolId: 'p2' })
    expect((await forget('d9')).status).toBe(409)
    expect((await forget()).status).toBe(400)
    await stuck('d1', 28601)
    access.user = { id: 'other', tenantId: 'msp' }
    expect((await forget('d1')).status).toBe(404)
    expect(await left()).toEqual(['d1', 'd9'])
  })

  it('is asked once by two administrators at the same time', async () => {
    await stuck('d1', 28601)
    const answers = await Promise.all([forget('d1'), forget('d1')])
    expect(answers.map(r => r.status).sort()).toEqual([200, 409])
    expect(journal()).toHaveLength(1)
  })

  it('shows them in the list of the pools, by their names, and counts them in the overview', async () => {
    await stuck('d2', 28602)
    await stuck('d1', 28601, { error: 'ad_refused' })
    await desktop('d3', 28603, 'deleting')
    const listed = (await (await callRoute(pools.GET as any)).json()).data[0]
    expect(listed.stuckComputers).toEqual([{ id: 'd1', name: 'vdi-sales-1' }, { id: 'd2', name: 'vdi-sales-2' }])
    const { alerts } = (await (await callRoute(overview.GET as any)).json()).data
    expect(alerts.filter((a: any) => a.kind === 'computers_stuck')).toEqual([{ kind: 'computers_stuck', poolId: 'p1', name: 'sales', count: 2 }])
  })
})

describe('GET /api/v1/vdi/sessions', () => {
  it('lists the sessions of the tenant pools, newest first, paginated and filtered', async () => {
    await pool()
    await desktop('d1', 28601, 'in_use', { assignedVdiUserId: 'alice' })
    for (let i = 0; i < 3; i++) {
      await prismaTest.vdiSession.create({ data: { id: `s${i}`, desktopId: 'd1', vdiUserId: 'alice', portalId: 'portal1', protocol: 'novnc', startedAt: new Date(Date.UTC(2026, 11, 1, i)), endedAt: i < 2 ? new Date(Date.UTC(2026, 11, 1, i, 30)) : null } })
    }
    await prismaTest.vdiPortal.create({ data: { id: 'portal1', name: 'hq-portal', publicKey: spki, allowedCidrs: [] } })
    const page = await (await callRoute(sessions.GET as any, { searchParams: { pageSize: '2' } })).json()
    expect(page.total).toBe(3)
    expect(page.data.map((s: any) => s.id)).toEqual(['s2', 's1'])
    expect(page.data[0]).toMatchObject({ desktopName: 'vdi-sales-1', poolName: 'sales', vdiUserId: 'alice', vdiUserEmail: 'alice@x.test', vdiUserName: 'ALICE', portalId: 'portal1', portalName: 'hq-portal', vdiUserRealm: 'corp' })
    const mine = await (await callRoute(sessions.GET as any, { searchParams: { vdiUserId: 'bob' } })).json()
    expect(mine.total).toBe(0)
    const open = await (await callRoute(sessions.GET as any, { searchParams: { open: '1' } })).json()
    expect(open.data.map((s: any) => s.id)).toEqual(['s2'])
    access.user = { id: 'mspadmin', tenantId: 'msp' }
    expect((await (await callRoute(sessions.GET as any)).json()).total).toBe(0)
  })

  it('tells a server from a desktop, even without an application opened', async () => {
    await pool()
    await pool({ id: 'pa', name: 'office', type: 'apps' })
    await desktop('d1', 28601, 'in_use', { assignedVdiUserId: 'alice' })
    await desktop('srv', 28650, 'ready', { poolId: 'pa' })
    for (const desktopId of ['d1', 'srv']) await prismaTest.vdiSession.create({ data: { id: `s-${desktopId}`, desktopId, vdiUserId: 'alice', protocol: 'rdp' } })
    const { data } = await (await callRoute(sessions.GET as any)).json()
    expect(Object.fromEntries(data.map((s: any) => [s.id, [s.poolType, s.apps]]))).toEqual({ 's-d1': ['persistent', []], 's-srv': ['apps', []] })
  })
})

describe('GET /api/v1/vdi/sessions/{sessionId}', () => {
  it('returns the detail of a session of the tenant, 404 for another tenant', async () => {
    await pool()
    await desktop('d1', 28601, 'in_use', { assignedVdiUserId: 'alice' })
    await prismaTest.vdiSession.create({ data: { id: 's1', desktopId: 'd1', vdiUserId: 'alice', protocol: 'novnc', clientIp: '10.1.1.1' } })
    const res = await callRoute(oneSession.GET as any, { params: { sessionId: 's1' } })
    expect(res.status).toBe(200)
    const { data } = await res.json()
    expect(data.session).toMatchObject({ id: 's1', desktopName: 'vdi-sales-1', closeReason: null })
    expect(data.desktop).toMatchObject({ id: 'd1', poolName: 'sales', vmid: 28601 })
    expect(data.user).toMatchObject({ email: 'alice@x.test', realmKind: 'ldap' })
    expect(data.client).toMatchObject({ ip: '10.1.1.1', browser: null })
    expect(Array.isArray(data.timeline)).toBe(true)
    access.user = { id: 'mspadmin', tenantId: 'msp' }
    const other = await callRoute(oneSession.GET as any, { params: { sessionId: 's1' } })
    expect(other.status).toBe(404)
    expect(await other.json()).toEqual({ error: 'not_found' })
  })
})

describe('POST /api/v1/vdi/sessions/{sessionId}/disconnect', () => {
  it('closes an open session as disconnected, keeps the desktop assigned and journals by admin', async () => {
    await pool()
    await desktop('d1', 28601, 'in_use', { assignedVdiUserId: 'alice' })
    await prismaTest.vdiSession.create({ data: { id: 's1', desktopId: 'd1', vdiUserId: 'alice', protocol: 'novnc' } })
    auditMock.mockClear()
    const res = await callRoute(disconnect.POST as any, { params: { sessionId: 's1' }, method: 'POST' })
    expect(res.status).toBe(200)
    expect(await prismaTest.vdiSession.findUnique({ where: { id: 's1' } })).toMatchObject({ closeReason: 'disconnected' })
    expect((await prismaTest.vdiSession.findUnique({ where: { id: 's1' } }))!.endedAt).not.toBeNull()
    expect(await prismaTest.vdiDesktop.findUnique({ where: { id: 'd1' } })).toMatchObject({ state: 'assigned', assignedVdiUserId: 'alice' })
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({
      action: 'vdi.session.disconnect', category: 'vdi', resourceId: 'd1',
      details: expect.objectContaining({ sessionId: 's1', by: 'admin' }),
    }))
  })

  it('still answers 200 when the journal cannot be written (the session is already closed)', async () => {
    await pool()
    await desktop('d1', 28601, 'in_use', { assignedVdiUserId: 'alice' })
    await prismaTest.vdiSession.create({ data: { id: 's1', desktopId: 'd1', vdiUserId: 'alice', protocol: 'novnc' } })
    auditMock.mockRejectedValueOnce(new Error('audit down'))
    const res = await callRoute(disconnect.POST as any, { params: { sessionId: 's1' }, method: 'POST' })
    expect(res.status).toBe(200)
    expect((await prismaTest.vdiSession.findUnique({ where: { id: 's1' } }))!.endedAt).not.toBeNull()
  })

  it('answers 404 for a closed session, an unknown one and another tenant', async () => {
    await pool()
    await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'alice' })
    await prismaTest.vdiSession.create({ data: { id: 'sc', desktopId: 'd1', vdiUserId: 'alice', protocol: 'novnc', endedAt: new Date(), closeReason: 'closed' } })
    await prismaTest.vdiSession.create({ data: { id: 'so', desktopId: 'd1', vdiUserId: 'alice', protocol: 'novnc' } })
    expect((await callRoute(disconnect.POST as any, { params: { sessionId: 'sc' }, method: 'POST' })).status).toBe(404)
    expect((await callRoute(disconnect.POST as any, { params: { sessionId: 'nope' }, method: 'POST' })).status).toBe(404)
    access.user = { id: 'mspadmin', tenantId: 'msp' }
    expect((await callRoute(disconnect.POST as any, { params: { sessionId: 'so' }, method: 'POST' })).status).toBe(404)
    expect((await prismaTest.vdiSession.findUnique({ where: { id: 'so' } }))!.endedAt).toBeNull()
  })
})

describe('portal name in sessions', () => {
  it('is for the provider only, a tenant sees no portal name', async () => {
    await pool({ id: 'pm', tenantId: 'msp', name: 'msp-pool' })
    await prismaTest.vdiDesktop.create({ data: { id: 'dm', poolId: 'pm', vmid: 28701, node: 'pve1', name: 'm1', state: 'in_use', assignedVdiUserId: 'mspuser' } })
    await prismaTest.vdiPortal.create({ data: { id: 'portal1', name: 'hq-portal', publicKey: spki, allowedCidrs: [] } })
    await prismaTest.vdiSession.create({ data: { id: 'sm', desktopId: 'dm', vdiUserId: 'mspuser', portalId: 'portal1', protocol: 'spice' } })
    access.user = { id: 'mspadmin', tenantId: 'msp' }
    const { data } = await (await callRoute(sessions.GET as any)).json()
    expect(data[0]).toMatchObject({ id: 'sm', portalId: 'portal1', portalName: null })
  })
})

describe('GET /api/v1/vdi/options', () => {
  it('lists the groups of each realm apart, and the realms of the tenant even when disabled', async () => {
    await prismaTest.vdiRealm.create({ data: { id: 'r-sso', tenantId: 'default', kind: 'oidc', name: 'sso', enabled: false } })
    await prismaTest.vdiUser.update({ where: { id: 'alice' }, data: { groups: ['admins'] } })
    await prismaTest.vdiUser.create({ data: { id: 'sam', realmId: 'r-sso', tenantId: 'default', subject: 'sam', email: 'sam@x.test', groups: ['ops'] } })
    const { data } = await (await callRoute(options.GET as any)).json()
    expect(data.groupsByRealm['r-default']).toEqual(['admins'])
    expect(data.groupsByRealm['r-default']).not.toContain('ops')
    expect(data.realms.map((r: any) => r.id).sort()).toEqual(['r-default', 'r-sso'])
  })

  it('offers a vDC tenant its vDC, the templates of its vDC pool and its VdiUsers and groups', async () => {
    access.user = { id: 'mspadmin', tenantId: 'msp' }
    await prismaTest.vdiUser.update({ where: { id: 'mspuser' }, data: { groups: ['vdi-users'] } })
    guests.set(28700, { node: 'pve1', status: 'stopped', template: true, type: 'qemu', pool: 'vdc-msp-pool', name: 'win11-tpl' })
    await vdcSubnets()
    const { data } = await (await callRoute(options.GET as any)).json()
    expect(data.vdcs).toEqual([{ id: 'vdc-msp', name: 'MSP-vDC', connectionId: 'c1', networks: ['10.7.0.0/24', '10.8.0.0/24'], proposedNetworks: [] }])
    expect(data.templates).toEqual([{ connectionId: 'c1', vdcId: 'vdc-msp', vmid: 28700, node: 'pve1', name: 'win11-tpl', version: null, os: { type: 'windows', name: null } }])
    expect(data.allowedNetworks).toEqual([])
    expect(data.vdiUsers.map((u: any) => u.id)).toEqual(['mspuser'])
    expect(data.groupsByRealm).toEqual({ 'r-msp': ['vdi-users'] })
    expect(data.realms).toEqual([{ id: 'r-msp', name: 'msp-idp', kind: 'oidc' }])
    expect(JSON.stringify(data)).not.toMatch(/PVE-PROD|28600/)
  })

  it('names the versions of a template after it, the newest first, and leaves out the one being destroyed', async () => {
    await prismaTest.vdiTemplateBuild.deleteMany({})
    await prismaTest.vdiTemplate.deleteMany({})
    guests.clear()
    const there = (vmid: number, name: string) => guests.set(vmid, { node: 'pve1', status: 'stopped', template: true, type: 'qemu', name })
    there(101, 'by-hand'); there(103, 'win'); there(110, 'other'); there(123, 'win-v2'); there(124, 'win-v3'); there(130, 'theirs-v4')
    await makeBuild({ id: 'b1', step: 'done', vmid: 103, templateName: 'Windows' })
    await makeBuild({ id: 'b2', step: 'done', vmid: 123, templateId: 'b1', version: 2 })
    await makeBuild({ id: 'b3', step: 'deleting', finishedAt: NOW, vmid: 124, templateId: 'b1', version: 3 })
    // Another tenant's names stay its own.
    await makeBuild({ id: 't1', step: 'done', vmid: 130, tenantId: 'msp', templateName: 'secret', version: 4 })
    const { data } = await (await callRoute(options.GET as any)).json()
    expect(data.templates.map((x: any) => [x.vmid, x.name, x.version])).toEqual([[101, 'by-hand', null], [123, 'Windows', 2], [103, 'Windows', 1], [110, 'other', null], [130, 'theirs-v4', null]])
  })

  it('gives each template its system, and a tenant the networks it was allowed', async () => {
    systems.set(28600, 'linux')
    await prismaTest.vdiTenantNetworks.create({ data: { tenantId: 'msp', networks: ['10.7.0.0/24'] } })
    const provider = (await (await callRoute(options.GET as any)).json()).data
    expect(provider.templates.map((t: any) => [t.vmid, t.os.type])).toEqual([[28600, 'linux'], [28700, 'windows']])
    expect(provider.allowedNetworks).toEqual([])
    access.user = { id: 'mspadmin', tenantId: 'msp' }
    expect((await (await callRoute(options.GET as any)).json()).data.allowedNetworks).toEqual(['10.7.0.0/24'])
  })

  /** Beside the vDC of vdcSubnets, one on 10.9.0.0/24 and one with no subnet, each on a cluster of its own as a tenant has one vDC per cluster. */
  const moreVdcs = async () => {
    await vdcSubnets()
    onTestFinished(async () => {
      await prismaTest.vdc.deleteMany({})
      await prismaTest.$transaction([
        prismaTest.providerConnection.deleteMany({ where: { connectionId: { in: ['c-two', 'c-bare'] } } }),
        prismaTest.connection.deleteMany({ where: { id: { in: ['c-two', 'c-bare'] } } }),
      ])
    })
    for (const id of ['two', 'bare']) {
      // A provider's connection has both rows at once, as in vdiFixtures.
      await prismaTest.$transaction([
        prismaTest.connection.create({ data: { id: `c-${id}`, name: id, type: 'pve', baseUrl: `https://${id}:8006`, apiTokenEnc: 'x' } }),
        prismaTest.providerConnection.create({ data: { connectionId: `c-${id}` } }),
      ])
    }
    for (const id of ['two', 'bare']) await prismaTest.vdc.create({ data: { id: `vdc-${id}`, tenantId: 'msp', name: id, slug: id, connectionId: `c-${id}`, pvePoolName: `pool-${id}` } as any })
    await prismaTest.vdcVnet.create({ data: { id: 'vn3', vdcId: 'vdc-two', pveName: 'vn3', tag: 103, subnet: { create: { id: 'sn3', cidr: '10.9.0.0/24', gateway: '10.9.0.1' } } } })
  }

  it.each([
    ['ranges wider than the subnets give the subnets', ['10.0.0.0/8'], { 'vdc-msp': ['10.7.0.0/24', '10.8.0.0/24'], 'vdc-two': ['10.9.0.0/24'] }],
    ['a /16 over a /24 gives the /24', ['10.7.0.0/16'], { 'vdc-msp': ['10.7.0.0/24'], 'vdc-two': [] }],
    ['ranges inside a subnet are given themselves', ['10.9.0.128/25', '10.7.0.0/26'], { 'vdc-msp': ['10.7.0.0/26'], 'vdc-two': ['10.9.0.128/25'] }],
    ['the same network in both is given once', ['10.7.0.0/24'], { 'vdc-msp': ['10.7.0.0/24'], 'vdc-two': [] }],
    ['nothing in common gives nothing', ['192.168.0.0/24'], { 'vdc-msp': [], 'vdc-two': [] }],
    ['nothing allowed gives nothing', [], { 'vdc-msp': [], 'vdc-two': [] }],
  ])('proposes to a new pool of each vDC only what the API takes: %s', async (_what, allowed, expected) => {
    access.user = { id: 'mspadmin', tenantId: 'msp' }
    await moreVdcs()
    await allow(allowed)
    const { data } = await (await callRoute(options.GET as any)).json()
    expect(Object.fromEntries(data.vdcs.map((v: any) => [v.id, [...v.proposedNetworks].sort()]))).toEqual({ ...expected, 'vdc-bare': [] })
  })

  it('allows the provider nothing to propose, and a customer with its own clusters its whole list', async () => {
    const provider = (await (await callRoute(options.GET as any)).json()).data
    expect([provider.vdcs, provider.allowedNetworks]).toEqual([[], []])
    // A tenant that owns a vDC cannot leave that model.
    await prismaTest.vdc.deleteMany({})
    await prismaTest.tenant.update({ where: { id: 'msp' }, data: { operatingModel: 'msp' } })
    await allow(['10.7.0.0/16'])
    access.user = { id: 'mspadmin', tenantId: 'msp' }
    const customer = (await (await callRoute(options.GET as any)).json()).data
    expect([customer.vdcs, customer.allowedNetworks]).toEqual([[], ['10.7.0.0/16']])
  })

  it('waits 4 s at most for the system of a template', async () => {
    osRead.during = () => new Promise<void>(() => {})
    const from = Date.now()
    const { data } = await (await callRoute(options.GET as any)).json()
    expect(Date.now() - from).toBeGreaterThanOrEqual(3_900)
    expect(data.templates.map((t: any) => [t.vmid, t.os.type])).toEqual([[28600, 'other'], [28700, 'windows']])
  }, 15_000)

  it('offers the provider its connections and every template', async () => {
    const { data } = await (await callRoute(options.GET as any)).json()
    expect(data.connections).toEqual([{ id: 'c1', name: 'PVE-PROD', online: true }])
    expect(data.templates.map((t: any) => t.vmid).sort()).toEqual([28600, 28700])
  })

  it('offers the VdiUsers of the tenant with their realm, and their groups, never another tenant', async () => {
    await prismaTest.vdiUser.update({ where: { id: 'alice' }, data: { groups: ['CN=Sales'] } })
    await prismaTest.vdiUser.update({ where: { id: 'bob' }, data: { disabled: true, groups: ['CN=Gone'] } })
    await prismaTest.vdiUser.update({ where: { id: 'mspuser' }, data: { groups: ['CN=Msp'] } })
    const { data } = await (await callRoute(options.GET as any)).json()
    expect(data.users).toBeUndefined()
    expect(data.vdiUsers).toEqual([{ id: 'alice', email: 'alice@x.test', displayName: 'ALICE', realmName: 'corp', realmKind: 'ldap' }])
    expect(data.groups).toBeUndefined()
    expect(data.groupsByRealm).toEqual({ 'r-default': ['CN=Sales'] })
    expect(data.realms).toEqual([{ id: 'r-default', name: 'corp', kind: 'ldap' }])
    access.user = { id: 'mspadmin', tenantId: 'msp' }
    const msp = (await (await callRoute(options.GET as any)).json()).data
    expect(msp.vdiUsers.map((u: any) => u.id)).toEqual(['mspuser'])
    expect(msp.vdiUsers[0].realmName).toBe('msp-idp')
  })
})

const ed = generateKeyPairSync('ed25519')
const spki = ed.publicKey.export({ type: 'spki', format: 'pem' }).toString()
const raw = (ed.publicKey.export({ type: 'spki', format: 'der' }) as Buffer).subarray(-32).toString('base64url')
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' }).toString()
const portalBody = { name: 'hq', publicKey: spki, allowedCidrs: ['10.0.0.0/24', '2001:db8::/32', '192.168.1.5'] }

describe('portals', () => {
  it('pairs a portal from an SPKI PEM or a raw base64url key and journals it', async () => {
    const res = await callRoute(portals.POST as any, { body: portalBody })
    expect(res.status).toBe(201)
    const { data } = await res.json()
    expect(data).toMatchObject({ name: 'hq', enabled: true, allowedCidrs: portalBody.allowedCidrs, lastSeenAt: null })
    expect(data.publicKey).toBe(spki)
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'vdi.portal.create', category: 'vdi', resourceId: data.id }))
    const second = await callRoute(portals.POST as any, { body: { ...portalBody, name: 'dr', publicKey: raw } })
    expect(second.status).toBe(201)
    expect((await second.json()).data.publicKey).toBe(spki)
    expect((await callRoute(portals.POST as any, { body: portalBody })).status).toBe(409)
    expect((await (await callRoute(portals.GET as any)).json()).data.map((p: any) => p.name)).toEqual(['dr', 'hq'])
  })

  it('answers a bare 404 to a tenant that is not the provider', async () => {
    access.user = { id: 'mspadmin', tenantId: 'msp' }
    for (const res of [await callRoute(portals.GET as any), await callRoute(portals.POST as any, { body: portalBody })]) {
      expect(res.status).toBe(404)
      expect(await res.json()).toEqual({ error: 'not_found' })
    }
    expect(await prismaTest.vdiPortal.count()).toBe(0)
  })

  it('refuses a key that is not Ed25519', async () => {
    for (const publicKey of [rsa, 'AAAA', 'not a key', Buffer.alloc(31).toString('base64url')]) {
      const res = await callRoute(portals.POST as any, { body: { ...portalBody, publicKey } })
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ error: 'bad_public_key' })
    }
  })

  it.each([[['10.0.0.0/33']], [['nope']], [['10.0.0.0/']], [['::1/129']], [['10.0.0.0/24', 'x']]])('refuses the CIDRs %j', async (allowedCidrs) => {
    const res = await callRoute(portals.POST as any, { body: { ...portalBody, allowedCidrs } })
    expect(res.status).toBe(400)
  })

  it('refuses an empty CIDR list, on creation and on change', async () => {
    expect((await callRoute(portals.POST as any, { body: { ...portalBody, allowedCidrs: [] } })).status).toBe(400)
    expect((await callRoute(portals.POST as any, { body: { name: 'hq', publicKey: spki } })).status).toBe(400)
    expect(await prismaTest.vdiPortal.count()).toBe(0)
    const { data } = await (await callRoute(portals.POST as any, { body: portalBody })).json()
    const cleared = await callRoute(onePortal.PATCH as any, { params: { portalId: data.id }, body: { allowedCidrs: [] } })
    expect(cleared.status).toBe(400)
    expect((await cleared.json()).error).toBe('invalid_input')
    expect((await prismaTest.vdiPortal.findUniqueOrThrow({ where: { id: data.id } })).allowedCidrs).toEqual(portalBody.allowedCidrs)
  })

  it.each(['0.0.0.0/0', '::/0', '1.2.3.4/0', '1.2.3.4/00', '::ffff:0:0/96', '0:0:0:0:0:ffff:0:0/96', '::ffff:1.2.3.4/0'])('refuses %s, which lets any address in', async (cidr) => {
    const res = await callRoute(portals.POST as any, { body: { ...portalBody, allowedCidrs: ['10.0.0.0/24', cidr] } })
    expect(res.status).toBe(400)
    await prismaTest.vdiPortal.create({ data: { id: 'portal1', name: 'old', publicKey: spki, allowedCidrs: ['10.0.0.0/24'] } })
    expect((await callRoute(onePortal.PATCH as any, { params: { portalId: 'portal1' }, body: { allowedCidrs: [cidr] } })).status).toBe(400)
  })

  it('still changes a portal paired without sources when the change does not mention them', async () => {
    await prismaTest.vdiPortal.create({ data: { id: 'portal1', name: 'old', publicKey: spki } })
    const res = await callRoute(onePortal.PATCH as any, { params: { portalId: 'portal1' }, body: { name: 'older' } })
    expect(res.status).toBe(200)
    expect((await res.json()).data).toMatchObject({ name: 'older', allowedCidrs: [] })
  })

  it('refuses a private key PEM and journals no key, only the fingerprint of an accepted one', async () => {
    const priv = ed.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const rsaPriv = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    for (const publicKey of [priv, rsaPriv, `${spki}${priv}`]) {
      const res = await callRoute(portals.POST as any, { body: { ...portalBody, publicKey } })
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ error: 'bad_public_key' })
    }
    expect(await prismaTest.vdiPortal.count()).toBe(0)
    expect(JSON.stringify(auditMock.mock.calls)).not.toMatch(/PRIVATE|BEGIN/)
    await callRoute(portals.POST as any, { body: portalBody })
    const details = (auditMock.mock.calls as any[]).find(c => c[0].action === 'vdi.portal.create')[0].details
    expect(details.keyFingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.stringify(details)).not.toMatch(/BEGIN/)
  })

  it('changes name, CIDRs and enabled, never the key, and deletes', async () => {
    const { data } = await (await callRoute(portals.POST as any, { body: portalBody })).json()
    const patched = await callRoute(onePortal.PATCH as any, { params: { portalId: data.id }, body: { enabled: false, allowedCidrs: ['10.1.0.0/16'], name: 'hq2' } })
    expect(patched.status).toBe(200)
    expect((await patched.json()).data).toMatchObject({ enabled: false, allowedCidrs: ['10.1.0.0/16'], name: 'hq2', publicKey: spki })
    expect((await callRoute(onePortal.PATCH as any, { params: { portalId: data.id }, body: { publicKey: spki } })).status).toBe(400)
    expect((await callRoute(onePortal.PATCH as any, { params: { portalId: data.id }, body: { allowedCidrs: ['x'] } })).status).toBe(400)
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'vdi.portal.update', resourceId: data.id }))
    expect((await callRoute(onePortal.DELETE as any, { params: { portalId: data.id } })).status).toBe(200)
    expect(await prismaTest.vdiPortal.count()).toBe(0)
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'vdi.portal.delete', resourceId: data.id }))
    expect((await callRoute(onePortal.DELETE as any, { params: { portalId: data.id } })).status).toBe(404)
  })

  it('takes the addresses the desktops see it come from, written one way, and gives them back', async () => {
    const { data } = await (await callRoute(portals.POST as any, { body: portalBody })).json()
    expect(data.rdpSources).toEqual([])
    const set = async (rdpSources: unknown) => {
      const res = await callRoute(onePortal.PATCH as any, { params: { portalId: data.id }, body: { rdpSources } })
      return { status: res.status, stored: (await prismaTest.vdiPortal.findUniqueOrThrow({ where: { id: data.id } })).rdpSources }
    }
    expect(await set(['10.77.0.1', ' 10.1.2.3/16 ', '10.77.0.1/32', 'FD00::5'])).toEqual({ status: 200, stored: ['10.77.0.1/32', '10.1.0.0/16', 'fd00::5/128'] })
    for (const bad of [['x'], ['0.0.0.0/0'], ['::/0'], ['10.0.0.0/33'], '10.0.0.1', [null]]) expect(await set(bad)).toMatchObject({ status: 400, stored: expect.arrayContaining(['10.77.0.1/32']) })
    expect(await set([])).toEqual({ status: 200, stored: [] })
    // From its creation: one without any opens every desktop to any address.
    const made = await (await callRoute(portals.POST as any, { body: { ...portalBody, name: 'second', rdpSources: ['10.77.0.2'] } })).json()
    expect(made.data.rdpSources).toEqual(['10.77.0.2/32'])
  })

  it('answers 404 to a tenant that is not the provider on one portal', async () => {
    const { data } = await (await callRoute(portals.POST as any, { body: portalBody })).json()
    access.user = { id: 'mspadmin', tenantId: 'msp' }
    expect((await callRoute(onePortal.PATCH as any, { params: { portalId: data.id }, body: { enabled: false } })).status).toBe(404)
    expect((await callRoute(onePortal.DELETE as any, { params: { portalId: data.id } })).status).toBe(404)
    expect(await prismaTest.vdiPortal.count()).toBe(1)
  })
})

describe('GET /api/v1/vdi/broker', () => {
  const was = process.env.VDI_BROKER_PORT
  const restore = () => { if (was === undefined) delete process.env.VDI_BROKER_PORT; else process.env.VDI_BROKER_PORT = was }

  it('gives the certificate fingerprint, the port and the listener state', async () => {
    await prismaTest.vdiBrokerIdentity.deleteMany({})
    process.env.VDI_BROKER_PORT = '11443'
    process.env.APP_SECRET ||= 'vdi-secret'
    try {
      markBrokerConfigSeen(new Date(Date.now() - 5000))
      const { data } = await (await callRoute(broker.GET as any)).json()
      expect(data.fingerprint).toMatch(/^[0-9a-f]{64}$/)
      expect(data).toMatchObject({ port: 11443, listener: 'active' })
      expect((await prismaTest.vdiBrokerIdentity.findUniqueOrThrow({ where: { id: 'default' } })).fingerprint).toBe(data.fingerprint)
      expect(JSON.stringify(data)).not.toMatch(/PRIVATE|keyEnc/)
      markBrokerConfigSeen(new Date(Date.now() - 120000))
      expect((await (await callRoute(broker.GET as any)).json()).data.listener).toBe('inactive')
      delete process.env.VDI_BROKER_PORT
      expect((await (await callRoute(broker.GET as any)).json()).data).toMatchObject({ port: null, listener: 'disabled' })
    } finally { restore() }
  })

  it('answers 404 to a tenant that is not the provider', async () => {
    access.user = { id: 'mspadmin', tenantId: 'msp' }
    expect((await callRoute(broker.GET as any)).status).toBe(404)
  })
})

describe('realms', () => {
  it('lists the realms of the tenant, creates one and journals it', async () => {
    const list = (await (await callRoute(realms.GET as any)).json()).data
    expect(list).toEqual([expect.objectContaining({ id: 'r-default', name: 'corp', kind: 'ldap', tenantId: 'default', userCount: 2 })])
    const res = await callRoute(realms.POST as any, { body: { name: 'azure', kind: 'oidc' } })
    expect(res.status).toBe(201)
    const { data } = await res.json()
    expect(data).toMatchObject({ name: 'azure', kind: 'oidc', tenantId: 'default', enabled: true, emailsVerified: false })
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'vdi.realm.create', category: 'vdi', resourceId: data.id }))
    expect((await callRoute(realms.POST as any, { body: { name: 'azure', kind: 'ldap' } })).status).toBe(409)
    expect((await callRoute(realms.POST as any, { body: { name: 'x', kind: 'saml' } })).status).toBe(400)
  })

  it('lets the provider choose the tenant, and refuses it to a tenant', async () => {
    const ok = await callRoute(realms.POST as any, { body: { name: 'azure', kind: 'oidc', tenantId: 'msp' } })
    expect(ok.status).toBe(201)
    expect((await ok.json()).data.tenantId).toBe('msp')
    expect((await callRoute(realms.POST as any, { body: { name: 'a', kind: 'oidc', tenantId: 'nope' } })).status).toBe(404)
    const listed = (await (await callRoute(realms.GET as any, { searchParams: { tenantId: 'msp' } })).json()).data
    expect(listed.map((r: any) => r.name).sort()).toEqual(['azure', 'msp-idp'])
    access.user = { id: 'mspadmin', tenantId: 'msp' }
    expect((await callRoute(realms.POST as any, { body: { name: 'b', kind: 'oidc', tenantId: 'default' } })).status).toBe(404)
    expect((await callRoute(realms.GET as any, { searchParams: { tenantId: 'default' } })).status).toBe(404)
  })

  it('lists the realms of every tenant with the name of their tenant, for the provider only', async () => {
    // The fixtures keep the tenants other test files created, under their own name.
    const name = async (id: string) => (await prismaTest.tenant.findUniqueOrThrow({ where: { id } })).name
    const all = (await (await callRoute(realms.GET as any, { searchParams: { allTenants: '1' } })).json()).data
    expect(all.map((r: any) => [r.id, r.tenantId, r.tenantName])).toEqual([['r-default', 'default', await name('default')], ['r-msp', 'msp', await name('msp')]])
    const own = (await (await callRoute(realms.GET as any)).json()).data
    expect(own.map((r: any) => r.id)).toEqual(['r-default'])
    access.user = { id: 'mspadmin', tenantId: 'msp' }
    const refused = await callRoute(realms.GET as any, { searchParams: { allTenants: '1' } })
    expect(refused.status).toBe(404)
    expect(await refused.json()).toEqual({ error: 'not_found' })
  })

  it('renames and disables a realm, never changes its kind', async () => {
    const res = await callRoute(oneRealm.PATCH as any, { params: { realmId: 'r-default' }, body: { enabled: false, name: 'corp2' } })
    expect(res.status).toBe(200)
    expect(await prismaTest.vdiRealm.findUnique({ where: { id: 'r-default' } })).toMatchObject({ enabled: false, name: 'corp2', kind: 'ldap' })
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'vdi.realm.update', resourceId: 'r-default' }))
    expect((await callRoute(oneRealm.PATCH as any, { params: { realmId: 'r-default' }, body: { kind: 'oidc' } })).status).toBe(400)
  })

  it('says that the addresses of a realm may be believed, and journals it', async () => {
    const { data } = await (await callRoute(realms.POST as any, { body: { name: 'azure', kind: 'oidc', emailsVerified: true } })).json()
    expect(data.emailsVerified).toBe(true)
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'vdi.realm.create', details: expect.objectContaining({ emailsVerified: true }) }))
    const res = await callRoute(oneRealm.PATCH as any, { params: { realmId: data.id }, body: { emailsVerified: false } })
    expect((await res.json()).data.emailsVerified).toBe(false)
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'vdi.realm.update', details: expect.objectContaining({ changes: { emailsVerified: false } }) }))
  })

  it('answers a bare 404 for the realm of another tenant', async () => {
    access.user = { id: 'mspadmin', tenantId: 'msp' }
    for (const h of [oneRealm.PATCH, oneRealm.DELETE]) {
      const res = await callRoute(h as any, { params: { realmId: 'r-default' }, body: { enabled: false } })
      expect(res.status).toBe(404)
      expect(await res.json()).toEqual({ error: 'not_found' })
    }
    expect(await prismaTest.vdiRealm.findUnique({ where: { id: 'r-default' } })).toMatchObject({ enabled: true })
  })

  it('refuses to delete a realm whose user has a desktop, deletes it otherwise', async () => {
    await pool()
    await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'alice' })
    const refused = await callRoute(oneRealm.DELETE as any, { params: { realmId: 'r-default' } })
    expect(refused.status).toBe(409)
    expect(await refused.json()).toEqual({ error: 'realm_in_use' })
    await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { assignedVdiUserId: null } })
    expect((await callRoute(oneRealm.DELETE as any, { params: { realmId: 'r-default' } })).status).toBe(200)
    expect(await prismaTest.vdiRealm.count({ where: { id: 'r-default' } })).toBe(0)
    expect(await prismaTest.vdiUser.count({ where: { realmId: 'r-default' } })).toBe(0)
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'vdi.realm.delete', resourceId: 'r-default' }))
  })
})

describe('PATCH /api/v1/vdi/vdi-users/[vdiUserId]', () => {
  it('disables and re-enables a user of the tenant and journals it', async () => {
    const res = await callRoute(vdiUsers.PATCH as any, { params: { vdiUserId: 'alice' }, body: { disabled: true } })
    expect(res.status).toBe(200)
    expect((await res.json()).data).toMatchObject({ id: 'alice', disabled: true, email: 'alice@x.test' })
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'vdi.user.disable', category: 'vdi', resourceId: 'alice' }))
    await callRoute(vdiUsers.PATCH as any, { params: { vdiUserId: 'alice' }, body: { disabled: false } })
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'vdi.user.enable', resourceId: 'alice' }))
    expect(await prismaTest.vdiUser.findUnique({ where: { id: 'alice' } })).toMatchObject({ disabled: false })
    expect((await callRoute(vdiUsers.PATCH as any, { params: { vdiUserId: 'alice' }, body: { disabled: 'yes' } })).status).toBe(400)
  })

  it.each([['ALICE', 'ALICE'], [null, 'alice']])('names in the journal a user without an email, called %s', async (displayName, name) => {
    await prismaTest.vdiUser.update({ where: { id: 'alice' }, data: { email: '', displayName } })
    await callRoute(vdiUsers.PATCH as any, { params: { vdiUserId: 'alice' }, body: { disabled: true } })
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'vdi.user.disable', resourceId: 'alice', resourceName: name }))
  })

  it('answers a bare 404 for a user of another tenant', async () => {
    access.user = { id: 'mspadmin', tenantId: 'msp' }
    const res = await callRoute(vdiUsers.PATCH as any, { params: { vdiUserId: 'alice' }, body: { disabled: true } })
    expect(res.status).toBe(404)
    expect(await prismaTest.vdiUser.findUnique({ where: { id: 'alice' } })).toMatchObject({ disabled: false })
  })
})

describe('GET /api/v1/vdi/overview', () => {
  it('refuses a caller without the right', async () => {
    access.denied = Response.json({ error: 'forbidden' }, { status: 403 })
    expect((await callRoute(overview.GET as any)).status).toBe(403)
    access.denied = Response.json({ error: 'unauthorized' }, { status: 401 })
    expect((await callRoute(overview.GET as any)).status).toBe(401)
  })

  it('answers the overview of the caller tenant', async () => {
    await pool()
    await desktop('d1', 28601, 'ready')
    const res = await callRoute(overview.GET as any)
    expect(res.status).toBe(200)
    const { data } = await res.json()
    expect(data.desktops.ready).toBe(1)
    expect(data.pools).toHaveLength(1)
    expect(data.portals).not.toBeNull()
  })
})

describe('GET /api/v1/vdi/overview/load', () => {
  it('refuses a caller without the right', async () => {
    access.denied = Response.json({ error: 'forbidden' }, { status: 403 })
    expect((await callRoute(load.GET as any, { searchParams: { timeframe: 'hour' } })).status).toBe(403)
  })

  it('answers 400 invalid_input on another timeframe, without reading', async () => {
    const res = await callRoute(load.GET as any, { searchParams: { timeframe: 'year' } })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('invalid_input')
    expect(loadHistory).not.toHaveBeenCalled()
  })

  it('answers the load of the caller tenant for a valid timeframe', async () => {
    for (const timeframe of ['hour', 'day', 'week']) {
      const res = await callRoute(load.GET as any, { searchParams: { timeframe } })
      expect(res.status).toBe(200)
      expect((await res.json()).data).toMatchObject({ timeframe, desktops: 0 })
    }
    expect(loadHistory).toHaveBeenCalledWith({ tenantId: 'default' }, 'week')
  })
})

describe('a pool of applications', () => {
  const apps = { type: 'apps', name: 'office', connectionId: 'c1', templateVmid: 28600, templateNode: 'pve1', namePattern: 'app-{n}', serverCount: 3, domainId: 'dom1', desktopNetworks: ['10.42.0.224/27'] }
  const create = (over: Record<string, unknown> = {}) => callRoute(pools.POST as any, { body: { ...apps, ...over } })
  const patch = (b: Record<string, unknown>, poolId = 'p1') => callRoute(onePool.PATCH as any, { params: { poolId }, method: 'PATCH', body: b as any })
  const appsPool = (over: Record<string, unknown> = {}) => pool({ type: 'apps', domainId: 'dom1', namePattern: 'app-{n}', minSize: 3, maxSize: 3, spareCount: 0, sessionsPerServer: 10, desktopNetworks: ['10.42.0.224/27'], ...over })

  beforeEach(async () => {
    await prismaTest.vdiDomain.create({ data: { id: 'dom1', name: 'Corp', dnsName: 'corp.test', netbiosName: 'CORP', controllers: ['dc1.corp.test'], bindUser: 'svc', bindPasswordEnc: 'enc', computersOu: 'OU=VDI,DC=corp,DC=test' } })
  })

  it('is stored with as many desktops as servers and none spare, and journalled', async () => {
    const res = await create({ licenseServer: 'lic.corp.test' })
    expect(res.status).toBe(201)
    const { data } = await res.json()
    expect(data).toMatchObject({ type: 'apps', protocols: ['rdp'], minSize: 3, maxSize: 3, spareCount: 0, sessionsPerServer: 10, licenseServer: 'lic.corp.test', domainId: 'dom1', servers: { extra: 0, maintenance: 0 } })
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'vdi.pool.create', details: expect.objectContaining({ type: 'apps', sessionsPerServer: 10, licenseServer: 'lic.corp.test' }) }))
  })

  it('leaves a pool of desktops as before', async () => {
    const { data } = await (await callRoute(pools.POST as any, { body })).json()
    expect(data).toMatchObject({ type: 'persistent', sessionsPerServer: null, licenseServer: null, servers: null })
  })

  it.each([
    ['without a domain', { domainId: null }, 'domain_required'],
    ['with no domain at all', { domainId: undefined }, 'domain_required'],
    ['with 21 servers', { serverCount: 21 }, 'invalid_input'],
    ['with no session', { sessionsPerServer: 0 }, 'invalid_input'],
  ])('is refused %s', async (_label, over, error) => {
    const res = await create(over)
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe(error)
    expect(await prismaTest.vdiPool.count()).toBe(0)
  })

  it('is refused with a Linux template', async () => {
    systems.set(28600, 'linux')
    const res = await create()
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'rdp_domain_windows_template' })
  })

  it('never loses its domain', async () => {
    await appsPool()
    const res = await patch({ domainId: null })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'domain_required' })
  })

  it('changes its servers, sessions and licence server', async () => {
    await appsPool()
    const res = await patch({ serverCount: 5, sessionsPerServer: 20, licenseServer: 'lic.corp.test' })
    expect(res.status).toBe(200)
    expect(await prismaTest.vdiPool.findUniqueOrThrow({ where: { id: 'p1' } })).toMatchObject({ minSize: 5, maxSize: 5, spareCount: 0, sessionsPerServer: 20, licenseServer: 'lic.corp.test' })
    expect((await patch({ licenseServer: null })).status).toBe(200)
    expect((await prismaTest.vdiPool.findUniqueOrThrow({ where: { id: 'p1' } })).licenseServer).toBeNull()
  })

  it('checks a raised number of servers as a whole', async () => {
    await appsPool()
    systems.set(28600, 'linux')
    expect(await (await patch({ serverCount: 4 })).json()).toEqual({ error: 'rdp_domain_windows_template' })
  })

  it.each([[{ type: 'persistent' }], [{ minSize: 1 }], [{ maxSize: 5 }], [{ spareCount: 1 }]])('refuses the change %j', async (change) => {
    await appsPool()
    const res = await patch(change)
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('invalid_input')
    expect(await prismaTest.vdiPool.findUniqueOrThrow({ where: { id: 'p1' } })).toMatchObject({ type: 'apps', minSize: 3, maxSize: 3, spareCount: 0 })
  })

  it.each([[{ type: 'apps' }], [{ serverCount: 2 }], [{ sessionsPerServer: 5 }], [{ licenseServer: 'lic.corp.test' }]])('refuses the change %j on a pool of desktops', async (change) => {
    await pool()
    const res = await patch(change)
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('invalid_input')
  })

  it('deletes no server when their number is lowered, and says how many are too many', async () => {
    await appsPool()
    for (const n of [1, 2, 3]) await desktop(`d${n}`, 28600 + n)
    const res = await patch({ serverCount: 1 })
    expect(res.status).toBe(200)
    expect((await res.json()).data).toMatchObject({ minSize: 1, maxSize: 1, servers: { extra: 2, maintenance: 0 } })
    expect((await prismaTest.vdiDesktop.findMany()).map(d => d.state)).toEqual(['ready', 'ready', 'ready'])
  })

  it('counts the servers in maintenance, and leaves those on their way out aside', async () => {
    await appsPool({ minSize: 1, maxSize: 1 })
    await desktop('d1', 28601, 'ready', { maintenanceAt: NOW })
    await desktop('d2', 28602)
    await desktop('d3', 28603, 'deleting', { maintenanceAt: NOW })
    const listed = (await (await callRoute(pools.GET as any, {})).json()).data
    expect(listed[0].servers).toEqual({ extra: 1, maintenance: 1 })
    const read = (await (await callRoute(onePool.GET as any, { params: { poolId: 'p1' } })).json()).data
    expect(read.servers).toEqual({ extra: 1, maintenance: 1 })
  })

  it('never gives a server to a user, nor takes it back', async () => {
    await appsPool()
    await desktop('d1', 28601, 'ready', { rdpCertFingerprint: 'sha256:x' })
    await desktop('d2', 28602, 'assigned', { assignedVdiUserId: 'alice' })
    for (const b of [{ action: 'assign', desktopId: 'd1', vdiUserId: 'bob' }, { action: 'unassign', desktopId: 'd2' }]) {
      const res = await callRoute(desktops.POST as any, { params: { poolId: 'p1' }, body: b })
      expect(res.status).toBe(409)
      expect(await res.json()).toEqual({ error: 'not_a_desktop' })
    }
    expect((await prismaTest.vdiDesktop.findMany({ orderBy: { id: 'asc' } })).map(d => d.state)).toEqual(['ready', 'assigned'])
  })

  it('takes no entitlement', async () => {
    await appsPool()
    for (const b of [{ vdiUserId: 'alice' }, { realmId: 'r-default', groupRef: 'cn=vdi' }]) {
      const res = await callRoute(entitlements.POST as any, { params: { poolId: 'p1' }, body: b })
      expect(res.status).toBe(409)
      expect(await res.json()).toEqual({ error: 'apps_pool_entitlements' })
    }
    expect(await prismaTest.vdiEntitlement.count()).toBe(0)
  })
})
