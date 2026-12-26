/**
 * roadmap#285: the domain of a pool. Only one lent to its tenant, only while the
 * pool has no desktop, also when somebody else changes either at that moment; and
 * what a tenant reads of a domain is its id and its name.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, testSchema } from '@/__tests__/setup/prisma-test'
import { callRoute } from '@/__tests__/setup/route-test'

import { access, desktop, guests, pool, resetVdi } from './vdiFixtures'

vi.hoisted(() => { process.env.APP_SECRET ||= 'pool-domain-test' })
const auditMock = vi.hoisted(() => vi.fn(async (_row: any) => 'a'))
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))
vi.mock('@/lib/audit', () => ({ audit: auditMock }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_spec: unknown, h: unknown) => h }))
vi.mock('@/lib/vdi/guard', async (io) => {
  const real = await io<typeof import('@/lib/vdi/guard')>()
  const gate = async () => (access.denied ? { denied: access.denied } : { denied: null, user: access.user })
  return { ...real, requireVdiManage: gate }
})
vi.mock('@/lib/vdi/reconcilerRuntime', () => ({ readGuests: async () => guests, readNodeCapacities: async () => null }))
const systems = vi.hoisted(() => new Map<number, string>())
vi.mock('@/lib/vdi/templateOs', () => ({ templateOs: async (p: { templateVmid: number }) => ({ type: systems.get(p.templateVmid) ?? 'windows', name: null }) }))
vi.mock('@/lib/vdi/templateDisplay', () => ({ readTemplateDisplay: async () => null, TEMPLATE_DISPLAY_TIMEOUT_MS: 4_000 }))

const { _impl: infra } = await import('@/lib/guestFileRestore/guestAddresses')
const pools = await import('../pools/route')
const onePool = await import('../pools/[poolId]/route')
const desktops = await import('../pools/[poolId]/desktops/route')
const options = await import('../options/route')
const overview = await import('../overview/route')
const domains = await import('../domains/route')
const { updateDomain } = await import('@/lib/vdi/domains')

/** All that a tenant must not read. */
const HIDDEN = {
  dnsName: 'hidden-dns.test', netbiosName: 'HIDDENNB', controllers: ['hidden-dc.hidden-dns.test'], caPem: 'hidden-ca', bindUser: 'hidden-user', bindPasswordEnc: 'hidden-password', computersOu: 'OU=Hidden,DC=hidden-dns,DC=test',
}
const domain = (id: string, tenantIds: string[] = [], over: Record<string, unknown> = {}) =>
  prismaTest.vdiDomain.create({ data: { id, name: `Domain ${id}`, ...HIDDEN, ...over, tenants: { create: tenantIds.map(tenantId => ({ tenantId })) } } as any })

const body = { name: 'office', connectionId: 'c1', vdcId: 'vdc-msp', templateVmid: 28700, templateNode: 'pve1', namePattern: 'vdi-{n}', minSize: 0, maxSize: 3, spareCount: 1, protocols: ['rdp'], desktopNetworks: ['10.7.0.0/25'] }
const ofMsp = { tenantId: 'msp', vdcId: 'vdc-msp', templateVmid: 28700, namePattern: 'vdi-{n}', protocols: ['rdp'], desktopNetworks: ['10.7.0.0/25'] }
const answer = async (res: Response) => ({ status: res.status, json: await res.json() })
const create = async (over: Record<string, unknown> = {}) => answer(await callRoute(pools.POST as any, { body: { ...body, ...over } }))
const patch = async (b: Record<string, unknown>) => answer(await callRoute(onePool.PATCH as any, { params: { poolId: 'p1' }, method: 'PATCH', body: b as any }))
const stored = () => prismaTest.vdiPool.findUniqueOrThrow({ where: { id: 'p1' } })
const asTenant = () => { access.user = { id: 'mspadmin', tenantId: 'msp' } }
const asProvider = () => { access.user = { id: 'admin', tenantId: 'default' } }
const NOT_FOUND = { status: 404, json: { error: 'domain_not_found' } }
const NEEDS_WINDOWS = { status: 400, json: { error: 'rdp_domain_windows_template' } }
const HAS_DESKTOPS = { status: 409, json: { error: 'pool_has_desktops' } }

const reset = async () => {
  await resetVdi()
  await prismaTest.tenantNetwork.deleteMany({})
}
beforeEach(async () => {
  auditMock.mockClear()
  systems.clear()
  infra.resolve = async () => []
  infra.localAddresses = () => []
  await reset()
  await prismaTest.vdcVnet.create({ data: { id: 'vn1', vdcId: 'vdc-msp', pveName: 'vn1', tag: 101, subnet: { create: { id: 'sn1', cidr: '10.7.0.0/24', gateway: '10.7.0.1' } } } })
  await prismaTest.vdiTenantNetworks.create({ data: { tenantId: 'msp', networks: ['10.7.0.0/24'] } })
  asTenant()
})
afterAll(reset)

/** Runs `route` while another transaction has done `before` and not ended yet. */
async function during(before: (tx: any) => Promise<unknown>, route: () => Promise<{ status: number; json: any }>) {
  let end = () => {}
  let started = () => {}
  const ended = new Promise<void>(resolve => { end = resolve })
  const ready = new Promise<void>(resolve => { started = resolve })
  const other = prismaTest.$transaction(async tx => {
    await before(tx)
    started()
    await ended
  })
  await ready
  const mine = route()
  // It either waits for the other transaction or has written over it by then.
  await new Promise(resolve => setTimeout(resolve, 400))
  end()
  await other
  return mine
}

describe('the domain a new pool takes', () => {
  it('is one lent to its tenant, and is journaled', async () => {
    await domain('a', ['msp'])
    const r = await create({ domainId: 'a' })
    expect(r).toMatchObject({ status: 201, json: { data: { domainId: 'a' } } })
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'vdi.pool.create', details: expect.objectContaining({ domainId: 'a' }) }))
  })

  it.each([[undefined], [null]])('is none when it says %j: the automatic account', async (domainId) => {
    expect(await create({ domainId })).toMatchObject({ status: 201, json: { data: { domainId: null } } })
  })

  it('is refused with the same words when it was not lent and when there is none', async () => {
    await domain('a')
    expect(await create({ domainId: 'a' })).toEqual(NOT_FOUND)
    expect(await create({ domainId: 'nothing' })).toEqual(NOT_FOUND)
    expect(await prismaTest.vdiPool.count()).toBe(0)
  })

  it('may be any for the provider', async () => {
    await domain('a')
    asProvider()
    expect(await create({ vdcId: null, templateVmid: 28600, desktopNetworks: ['10.9.0.0/24'], domainId: 'a' })).toMatchObject({ status: 201, json: { data: { domainId: 'a' } } })
  })

  it('is refused when its loan is being withdrawn at that moment', async () => {
    await domain('a', ['msp'])
    const r = await during(async tx => {
      await tx.vdiDomain.updateMany({ where: { id: 'a' }, data: { updatedAt: new Date() } })
      await tx.vdiDomainTenant.deleteMany({ where: { domainId: 'a' } })
    }, () => create({ domainId: 'a' }))
    expect(r).toEqual(NOT_FOUND)
    expect(await prismaTest.vdiPool.count()).toBe(0)
  })

  it('never outlives its loan: of the two at once, one loses', async () => {
    for (let i = 0; i < 12; i++) {
      await domain(`a${i}`, ['msp'])
      const [made, withdrawn] = await Promise.all([
        create({ name: `office-${i}`, domainId: `a${i}` }),
        updateDomain(`a${i}`, { withdrawFrom: ['msp'] }).then(() => 'withdrawn', e => e.code),
      ])
      expect([[201, 'domain_in_use'], [404, 'withdrawn']]).toContainEqual([made.status, withdrawn])
    }
  })
})

describe('changing the domain of a pool', () => {
  beforeEach(async () => {
    await domain('a', ['msp'])
    await domain('b', ['msp'])
    await domain('other')
  })

  it('is free while the pool has no desktop, back to the automatic account too', async () => {
    await pool(ofMsp)
    expect(await patch({ domainId: 'a' })).toMatchObject({ status: 200, json: { data: { domainId: 'a' } } })
    expect((await patch({ domainId: 'b' })).status).toBe(200)
    expect((await patch({ domainId: null })).status).toBe(200)
    expect((await stored()).domainId).toBeNull()
    expect(auditMock).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'vdi.pool.update', details: { changes: { domainId: null } } }))
  })

  it('refuses one that was not lent', async () => {
    await pool(ofMsp)
    expect(await patch({ domainId: 'other', name: 'renamed' })).toEqual(NOT_FOUND)
    expect(await stored()).toMatchObject({ domainId: null, name: 'sales' })
  })

  it.each(['provisioning', 'ready', 'assigned', 'in_use', 'error', 'deleting'])('is refused with one desktop, %s', async (state) => {
    await pool({ ...ofMsp, domainId: 'a' })
    await desktop('d1', 28701, state)
    expect(await patch({ domainId: 'b' })).toEqual(HAS_DESKTOPS)
    expect(await patch({ domainId: null })).toEqual(HAS_DESKTOPS)
    expect((await stored()).domainId).toBe('a')
    // The same one again is no change, as a form sends it.
    expect((await patch({ domainId: 'a', name: 'renamed' })).status).toBe(200)
  })

  it('is refused when a desktop is being created at that moment', async () => {
    await pool(ofMsp)
    const r = await during(tx => tx.vdiDesktop.create({ data: { id: 'd1', poolId: 'p1', vmid: 28701, node: 'pve1', name: 'vdi-1', state: 'provisioning' } }), () => patch({ domainId: 'a' }))
    expect(r).toEqual(HAS_DESKTOPS)
    expect((await stored()).domainId).toBeNull()
  })

  it('keeps a desktop from being created until it is written', async () => {
    await pool(ofMsp)
    for (let i = 0; i < 12; i++) {
      const before = (await stored()).domainId
      const wanted = before === 'a' ? 'b' : 'a'
      // As the reconciler: the desktop is of the pool as it is when its row is written.
      const [changed] = await Promise.all([patch({ domainId: wanted }), desktop('d1', 28701, 'provisioning')])
      const of = (await stored()).domainId
      expect([[200, wanted], [409, before]]).toContainEqual([changed.status, of])
      await prismaTest.vdiDesktop.deleteMany({})
    }
  })

  it('does not write over another change of the domain, nor over one of what it checked', async () => {
    await pool(ofMsp)
    const patchDuring = async (b: Record<string, unknown>, meanwhile: Record<string, unknown>) => {
      const req = { json: async () => { await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: meanwhile }); return b } }
      return answer(await (onePool.PATCH as any)(req, { params: Promise.resolve({ poolId: 'p1' }) }))
    }
    const changed = { status: 409, json: { error: 'pool_changed' } }
    expect(await patchDuring({ domainId: 'a' }, { domainId: 'b' })).toEqual(changed)
    expect((await stored()).domainId).toBe('b')
    expect(await patchDuring({ domainId: 'a' }, { maxSize: 9 })).toEqual(changed)
    // Unchanged in the form, changed by somebody else: theirs stays.
    expect((await patchDuring({ domainId: 'b', name: 'renamed' }, { domainId: 'a' })).status).toBe(200)
    expect(await stored()).toMatchObject({ domainId: 'a', name: 'renamed' })
  })

  it('checks an RDP pool as a whole: its desktops will be made anew', async () => {
    await pool(ofMsp)
    systems.set(28700, 'linux')
    expect(await patch({ domainId: 'a' })).toEqual(NEEDS_WINDOWS)
    expect((await patch({ domainId: null, name: 'renamed' })).status).toBe(200)
  })
})

describe('a domain and a template that is not Windows', () => {
  beforeEach(async () => { await domain('a', ['msp']) })

  it.each(['linux', 'other'])('is refused for a new pool (%s)', async (os) => {
    systems.set(28700, os)
    expect(await create({ domainId: 'a' })).toEqual(NEEDS_WINDOWS)
    expect(await prismaTest.vdiPool.count()).toBe(0)
  })

  it('is refused whichever of the domain and the protocol comes last, or both at once', async () => {
    systems.set(28700, 'linux')
    await pool({ ...ofMsp, protocols: ['novnc'] })
    expect(await patch({ domainId: 'a', protocols: ['novnc', 'rdp'] })).toEqual(NEEDS_WINDOWS)
    // Without RDP no desktop joins anything.
    expect((await patch({ domainId: 'a' })).status).toBe(200)
    expect(await patch({ protocols: ['novnc', 'rdp'] })).toEqual(NEEDS_WINDOWS)
    expect((await patch({ protocols: ['novnc', 'rdp'], domainId: null })).status).toBe(200)
    expect(await patch({ domainId: 'a' })).toEqual(NEEDS_WINDOWS)
    expect(await stored()).toMatchObject({ protocols: ['novnc', 'rdp'], domainId: null })
  })

  it('is refused more desktops, should the template have changed since', async () => {
    await pool({ ...ofMsp, domainId: 'a' })
    systems.set(28700, 'linux')
    expect(await patch({ maxSize: 9 })).toEqual(NEEDS_WINDOWS)
    expect((await patch({ name: 'renamed' })).status).toBe(200)
  })
})

describe('what is read of a domain', () => {
  const read = async (handler: unknown, over: Record<string, unknown> = {}) => {
    const res = await callRoute(handler as any, over)
    return res.text()
  }

  it('offers a tenant the domains lent to it, by id and name, and the provider all of them', async () => {
    await domain('a', ['msp'])
    await domain('b')
    const offered = async () => JSON.parse(await read(options.GET)).data.domains
    expect(await offered()).toEqual([{ id: 'a', name: 'Domain a' }])
    asProvider()
    expect(await offered()).toEqual([{ id: 'a', name: 'Domain a' }, { id: 'b', name: 'Domain b' }])
  })

  it('never gives a tenant more than an id and a name, whatever it asks', async () => {
    await domain('a', ['msp'])
    await domain('b', [], { name: 'Not lent' })
    await pool({ ...ofMsp, domainId: 'a' })
    await desktop('d1', 28701, 'deleting', { error: 'ad_unreachable', adController: 'hidden-dc.hidden-dns.test', adObjectGuid: 'hidden-guid', windowsAccountSid: 'hidden-sid', adJoinedAt: new Date() })
    await desktop('d2', 28702, 'error', { error: 'rdp_domain_not_found', adController: 'hidden-dc.hidden-dns.test' })
    const params = { poolId: 'p1' }
    const told = [
      await read(pools.GET), await read(onePool.GET, { params }), await read(options.GET), await read(overview.GET), await read(domains.GET),
      await read(desktops.GET, { params }), await read(desktops.POST, { params, body: { action: 'retry', desktopId: 'd2' } }),
      await read(onePool.PATCH, { params, method: 'PATCH', body: { name: 'renamed' } }),
      await read(pools.POST, { body: { ...body, domainId: 'a' } }), await read(pools.POST, { body: { ...body, name: 'x', domainId: 'b' } }),
      await read(onePool.PATCH, { params, method: 'PATCH', body: { domainId: 'b' } }),
    ]
    for (const text of told) expect(text).not.toMatch(/hidden|not lent|netbios|bindUser|controller/i)
    // Its own journal too.
    expect(JSON.stringify(auditMock.mock.calls)).not.toMatch(/hidden/i)
  })
})

describe('the desktops of a pool with a domain', () => {
  const list = async () => (await (await callRoute(desktops.GET as any, { params: { poolId: 'p1' } })).json()).data

  it('say which account of the domain their user has', async () => {
    await domain('a', ['msp'])
    await pool({ ...ofMsp, domainId: 'a' })
    await desktop('d1', 28701, 'assigned', { assignedVdiUserId: 'mspuser', windowsAccount: 'jdoe' })
    await desktop('d2', 28702)
    expect((await list()).map((d: any) => d.domainAccount)).toEqual(['jdoe', null])
  })

  it('never an automatic one', async () => {
    await pool(ofMsp)
    await desktop('d1', 28701, 'assigned', { assignedVdiUserId: 'mspuser', windowsAccount: 'win-account-value' })
    const [d] = await list()
    expect(d.domainAccount).toBeNull()
    expect(JSON.stringify(d)).not.toContain('win-account-value')
  })
})
