/**
 * roadmap#285: deleting a connection, a vDC or a tenant that still has VDI pools.
 * Refused by default. The administrator may give the pools up, those they were shown
 * and no other: the way out when the cluster is gone or the licence has lapsed. The
 * rows, the transactions and the journal are real; there is no VDI licence and no
 * right on the VDI here, and Proxmox and the directories are only there to be missed.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, testSchema } from '@/__tests__/setup/prisma-test'
import { callRoute } from '@/__tests__/setup/route-test'

import { access, desktop, NOW, pool, principal, resetVdi } from './vdiFixtures'

const m = vi.hoisted(() => ({ pve: vi.fn(), directory: vi.fn(), rights: [] as string[], features: [] as string[], unbind: vi.fn(), jobs: [] as unknown[], beforeRemoval: null as null | (() => Promise<unknown>), whileNaming: null as null | (() => Promise<unknown>) }))
const once = async (hook: 'beforeRemoval' | 'whileNaming') => { const f = m[hook]; m[hook] = null; await f?.() }
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))
vi.mock('@/lib/auth/principal', async io => ({ ...(await io<typeof import('@/lib/auth/principal')>()), getPrincipal: () => principal() }))
vi.mock('@/lib/auth/requireEnterprise', () => ({ hasServerFeature: async (f: string) => { m.features.push(f); return false } }))
vi.mock('@/lib/rbac', async io => ({
  ...(await io<typeof import('@/lib/rbac')>()),
  checkPermission: async (p: string) => { m.rights.push(p); return p.startsWith('vdi.') ? new Response(null, { status: 403 }) : null },
}))
vi.mock('@/lib/proxmox/client', async io => ({ ...(await io<typeof import('@/lib/proxmox/client')>()), pveFetch: (...a: unknown[]) => m.pve(...a) }))
vi.mock('@/lib/connections/getConnection', async io => ({ ...(await io<typeof import('@/lib/connections/getConnection')>()), getConnectionById: async (id: string) => ({ id }) }))
vi.mock('next/headers', () => ({ headers: async () => new Headers() }))
vi.mock('@/lib/audit', async io => {
  const real = await io<typeof import('@/lib/audit')>()
  return { ...real, audit: async (...a: Parameters<typeof real.audit>) => { if (a[0].action === 'vdi.desktop.abandon') await once('whileNaming'); return real.audit(...a) } }
})
vi.mock('@/lib/ssh/hostKeyAccess', () => ({ hostKeysOwnedBy: async () => { await once('beforeRemoval'); return [] }, forgetHostKeysOf: async () => {} }))
vi.mock('ldapts', async io => ({ ...(await io<typeof import('ldapts')>()), Client: m.directory }))
vi.mock('@/lib/orchestrator/client', () => ({
  getOrchestratorClient: () => ({ getReplicationJobs: async () => ({ data: m.jobs }), getRecoveryPlans: async () => ({ data: [] }), listRestoreDrillSchedules: async () => ({ data: { data: [] } }) }),
  orchestratorFetch: async () => ({ clusters: [] }), orchestratorPath: (s: TemplateStringsArray) => s.join(''),
}))
vi.mock('@/lib/db/vdcPbsBindings', () => ({ listBindingsForVdc: async () => [{ id: 'b1' }] }))
vi.mock('@/lib/vdc/pbsOrchestrator', () => ({ unbindFromVdc: m.unbind }))

const { endSessionRow } = await import('@/lib/vdi/sessionState')
const connections = await import('../../connections/[id]/route')
const vdcs = await import('../../admin/vdcs/[id]/route')
const tenants = await import('../../tenants/[id]/route')

const GUID = 'a1b2c3d4-0000-4000-8000-000000000001'
const closed = vi.fn(() => 1)
const STREAMS = Symbol.for('proxcenter.vdi.streams')

/** The three deletions, each of the place where the pools p1 and p2 are. */
const PLACES = {
  connection: { route: connections.DELETE, id: 'mine', in: { tenantId: 'default', connectionId: 'mine' }, code: 'CONNECTION_IN_USE', there: () => prismaTest.connection.count({ where: { id: 'mine' } }), journal: 'default' },
  vdc: { route: vdcs.DELETE, id: 'vdc-msp', in: { tenantId: 'msp', vdcId: 'vdc-msp' }, code: 'VDC_HAS_VDI_POOLS', there: () => prismaTest.vdc.count({ where: { id: 'vdc-msp' } }), journal: 'default' },
  tenant: { route: tenants.DELETE, id: 'gone', in: { tenantId: 'gone' }, code: 'TENANT_HAS_VDI_POOLS', there: () => prismaTest.tenant.count({ where: { id: 'gone' } }), journal: 'default' },
} as const
type Place = keyof typeof PLACES
const EACH = Object.keys(PLACES) as Place[]

async function remove(place: Place, abandonVdiPools?: string) {
  const { route, id } = PLACES[place]
  const res = await callRoute(route as any, { method: 'DELETE', params: { id }, ...(abandonVdiPools !== undefined && { searchParams: { abandonVdiPools } }) })
  return { status: res.status, body: await res.json() }
}
/** What a refusal shows, wherever it is. */
const shown = (body: any) => body.vdiPools ?? body.usage?.vdiPools
const rows = async () => [await prismaTest.vdiPool.count(), await prismaTest.vdiDesktop.count(), await prismaTest.vdiSession.count()]
const left = () => prismaTest.auditLog.findMany({ where: { action: 'vdi.desktop.abandon' }, orderBy: { resourceId: 'asc' } })

async function twoPools(place: Place) {
  await prismaTest.vdiDomain.create({ data: { id: 'dom1', name: 'Customer', dnsName: 'customer.example', netbiosName: 'CUSTOMER', controllers: ['dc1.customer.example'], bindUser: 'svc', bindPasswordEnc: 'x', computersOu: 'OU=VDI,DC=customer,DC=example' } })
  await pool({ ...PLACES[place].in, domainId: 'dom1' })
  await pool({ ...PLACES[place].in, id: 'p2', name: 'accounting', deletingAt: NOW })
  await desktop('d1', 28601, 'in_use', { assignedVdiUserId: 'alice', adObjectGuid: GUID, adController: 'dc1.customer.example' })
  await desktop('d2', 28602, 'deleting', { error: 'ad_unreachable', adObjectGuid: GUID })
  await desktop('d3', 28603, 'ready', { poolId: 'p2', node: 'pve2' })
  await prismaTest.vdiSession.create({ data: { id: 's1', desktopId: 'd1', vdiUserId: 'alice', protocol: 'novnc' } })
  await prismaTest.vdiSession.create({ data: { id: 's0', desktopId: 'd1', vdiUserId: 'alice', protocol: 'novnc', endedAt: NOW } })
}

beforeEach(async () => {
  vi.clearAllMocks()
  m.beforeRemoval = m.whileNaming = null
  m.rights.length = m.features.length = m.jobs.length = 0
  m.pve.mockImplementation(async (_c, path: string) => (path.startsWith('/pools/') ? { members: [] } : []))
  ;(globalThis as any)[STREAMS] = { closeVdiStreams: closed }
  await resetVdi()
  await prismaTest.auditLog.deleteMany({})
  await prismaTest.connection.deleteMany({ where: { id: 'mine' } })
  await prismaTest.$transaction([
    prismaTest.connection.create({ data: { id: 'mine', name: 'PVE-GONE', type: 'pve', baseUrl: 'https://gone:8006', apiTokenEnc: 'x' } }),
    prismaTest.providerConnection.create({ data: { connectionId: 'mine' } }),
  ])
  await prismaTest.user.upsert({ where: { id: 'admin' }, update: {}, create: { id: 'admin', email: 'admin@x.test', createdAt: NOW, updatedAt: NOW } })
  await prismaTest.userTenant.upsert({ where: { userId_tenantId: { userId: 'admin', tenantId: 'default' } }, update: {}, create: { userId: 'admin', tenantId: 'default', joinedAt: NOW } })
  await prismaTest.tenant.upsert({ where: { id: 'gone' }, update: { operatingModel: 'msp' }, create: { id: 'gone', name: 'Gone', slug: 'gone', operatingModel: 'msp', createdAt: NOW, updatedAt: NOW } as any })
})
afterAll(async () => {
  delete (globalThis as any)[STREAMS]
  await prismaTest.vdiPool.deleteMany({})
  await prismaTest.vdiDomain.deleteMany({})
  await prismaTest.connection.deleteMany({ where: { id: 'mine' } })
  await prismaTest.tenant.deleteMany({ where: { id: 'gone' } })
  await prismaTest.auditLog.deleteMany({})
})

describe.each(EACH)('deleting a %s that has VDI pools', place => {
  const { there, code, journal, id } = PLACES[place]
  beforeEach(() => twoPools(place))

  it.each([['without a word', undefined], ['with an empty one', ''], ['with a yes in place of the pools', 'true']])('is refused %s, and shows what is there', async (_what, said) => {
    const { status, body } = await remove(place, said)
    expect(status).toBe(409)
    expect(body.code).toBe(code)
    expect(shown(body)).toEqual([{ id: 'p2', name: 'accounting', desktops: 1, domain: false }, { id: 'p1', name: 'sales', desktops: 2, domain: true }])
    expect(await rows()).toEqual([2, 3, 2])
    expect(await there()).toBe(1)
    expect(await left()).toEqual([])
    expect(m.unbind).not.toHaveBeenCalled()
  })

  it('goes with them when they are the very pools shown, and names what stays behind', async () => {
    expect((await remove(place, 'p1,p2')).status).toBe(200)
    expect(await there()).toBe(0)
    expect(await rows()).toEqual([0, 0, 0])
    const vm = { poolId: 'p1', pool: 'sales', node: 'pve1', domainId: 'dom1', objectGuid: GUID }
    // A vDC goes before its tenant, which takes its journal with it: the provider keeps both.
    const whose = place === 'connection' ? {} : { tenantId: PLACES[place].in.tenantId }
    const journaled = await left()
    expect(journaled.map(({ resourceId, resourceName, errorMessage, details }) => ({ resourceId, resourceName, errorMessage, details }))).toEqual([
      { resourceId: 'd1', resourceName: 'vdi-sales-1', errorMessage: 'vm_and_computer_left', details: { ...vm, ...whose, vmid: 28601, endedSessions: ['s1'] } },
      { resourceId: 'd2', resourceName: 'vdi-sales-2', errorMessage: 'ad_forgotten', details: { ...vm, ...whose, vmid: 28602, vmGone: true } },
      { resourceId: 'd3', resourceName: 'vdi-sales-3', errorMessage: 'vm_left', details: { poolId: 'p2', pool: 'accounting', ...whose, vmid: 28603, node: 'pve2' } },
    ])
    for (const row of journaled) expect(row).toMatchObject({ category: 'vdi', resourceType: 'vdi_desktop', status: 'warning', tenantId: journal, userId: 'admin' })
    expect(JSON.stringify(journaled)).not.toContain('customer.example')
    // The row of the deletion itself says it too.
    const own = await prismaTest.auditLog.findFirstOrThrow({ where: { resourceId: id } })
    expect(own).toMatchObject({ status: 'success', details: { abandonedVdiPools: ['accounting', 'sales'] } })
  })

  it('closes the consoles open on them, and only those', async () => {
    await remove(place, 'p1,p2')
    expect(closed.mock.calls).toEqual([['s1', 'disconnected']])
  })

  it.each([['one that came since', 'p2'], ['one that is another', 'p1,p9'], ['one that has gone since', 'p1,p2,p3']])('is refused again when the pools have changed, %s', async (_what, said) => {
    const { status, body } = await remove(place, said)
    expect(status).toBe(409)
    expect(body.code).toBe(code)
    expect(shown(body).map((p: any) => p.id)).toEqual(['p2', 'p1'])
    expect([await rows(), await there(), await left()]).toEqual([[2, 3, 2], 1, []])
    expect(m.unbind).not.toHaveBeenCalled()
    expect(closed).not.toHaveBeenCalled()
  })

  it('goes on when all the pools shown have gone since: nothing more is lost than what was accepted', async () => {
    await prismaTest.vdiPool.deleteMany({})
    expect((await remove(place, 'p1,p2')).status).toBe(200)
    expect([await there(), await left()]).toEqual([0, []])
  })

  it('asks for the rights of the deletion alone, and speaks of the desktops to nobody', async () => {
    await remove(place, 'p1,p2')
    expect(m.rights.length).toBeGreaterThan(0)
    expect(m.rights.filter(r => r.startsWith('vdi.'))).toEqual([])
    expect(m.features).toEqual([])
    expect(m.directory).not.toHaveBeenCalled()
    // A vDC takes its own pool of Proxmox away, as ever; nothing is asked about a VM.
    const asked = m.pve.mock.calls.map(c => c[1] as string)
    expect(asked.filter(p => /qemu|2860\d|status/.test(p))).toEqual([])
    if (place !== 'vdc') expect(asked).toEqual([])
  })

  it('keeps everything, and names nothing, when one desktop cannot be written in the journal', async () => {
    await prismaTest.$executeRawUnsafe(`ALTER TABLE "${testSchema}".audit_logs ADD CONSTRAINT no_abandon CHECK (NOT (action = 'vdi.desktop.abandon' AND resource_id = 'd2'))`)
    try {
      await remove(place, 'p1,p2').catch(() => null)
    } finally {
      await prismaTest.$executeRawUnsafe(`ALTER TABLE "${testSchema}".audit_logs DROP CONSTRAINT no_abandon`)
    }
    expect([await rows(), await there(), await left()]).toEqual([[2, 3, 2], 1, []])
    expect(closed).not.toHaveBeenCalled()
  })
})

describe('any other reason to refuse', () => {
  it('still keeps a connection: a job of Site Recovery', async () => {
    await twoPools('connection')
    m.jobs.push({ id: 'j1', name: 'Web', source_cluster: 'mine', target_cluster: 'c1' })
    const { status, body } = await remove('connection', 'p1,p2')
    expect(status).toBe(409)
    expect(Object.keys(body.usage.blocking)).toEqual(['vdiPools', 'replicationJobs'])
    expect([await rows(), await PLACES.connection.there(), await left()]).toEqual([[2, 3, 2], 1, []])
  })

  it('still keeps a vDC: a VM in its pool of Proxmox', async () => {
    await twoPools('vdc')
    m.pve.mockImplementation(async (_c, path: string) => (path.startsWith('/pools/') ? { members: [{ type: 'qemu', vmid: 28601 }] } : [{ type: 'qemu', vmid: 28601 }]))
    const { status, body } = await remove('vdc', 'p1,p2')
    expect(status).toBe(409)
    expect(body.error).toMatch(/still contains 1 VM/)
    expect([await rows(), await PLACES.vdc.there(), await left()]).toEqual([[2, 3, 2], 1, []])
    // Its backup storages are still bound.
    expect(m.unbind).not.toHaveBeenCalled()
  })

  it('is not that the cluster of a vDC answers no more', async () => {
    await twoPools('vdc')
    m.pve.mockRejectedValue(new Error('fetch failed'))
    expect((await remove('vdc', 'p1,p2')).status).toBe(200)
    expect([await rows(), await PLACES.vdc.there()]).toEqual([[0, 0, 0], 0])
    expect(m.unbind).toHaveBeenCalledTimes(1)
  })

  it('still keeps a tenant: a vDC', async () => {
    await twoPools('tenant')
    await prismaTest.tenant.update({ where: { id: 'gone' }, data: { operatingModel: 'iaas' } })
    await prismaTest.vdc.create({ data: { id: 'vdc-gone', tenantId: 'gone', name: 'v', slug: 'v', connectionId: 'c1', pvePoolName: 'v' } as any })
    const { status, body } = await remove('tenant', 'p1,p2')
    expect([status, body.code]).toEqual([409, 'TENANT_HAS_VDCS'])
    expect([await rows(), await PLACES.tenant.there(), await left()]).toEqual([[2, 3, 2], 1, []])
  })
})

// A vDC first has its own things taken out of Proxmox, a connection its host keys read: time for somebody to add a pool.
it.each(['connection', 'vdc'] as const)('keeps a %s whose pools change while it is being deleted, and says so', async place => {
  await twoPools(place)
  const add = () => pool({ ...PLACES[place].in, id: 'p3', name: 'new' })
  m.beforeRemoval = add
  if (place === 'vdc') m.pve.mockImplementation(async (_c, path: string, init?: { method?: string }) => { if (init?.method === 'DELETE') await once('beforeRemoval'); return path.startsWith('/pools/') ? { members: [] } : [] })
  const { status, body } = await remove(place, 'p1,p2')
  expect([status, body.code]).toEqual([409, PLACES[place].code])
  expect(shown(body).map((p: any) => p.id)).toEqual(['p2', 'p3', 'p1'])
  expect([await rows(), await PLACES[place].there(), await left()]).toEqual([[3, 3, 2], 1, []])
})

it('lets no desktop in that it would not name', async () => {
  await twoPools('connection')
  let late: Promise<string> | undefined
  m.whileNaming = async () => {
    late = desktop('d9', 28609, 'provisioning').then(() => 'came in', () => 'refused')
    await new Promise(r => setTimeout(r, 300))
  }
  expect((await remove('connection', 'p1,p2')).status).toBe(200)
  expect(await late).toBe('refused')
  expect(await left()).toHaveLength(3)
})

// The controller is recorded before the directory is asked for the computer, its GUID after (domainJoin.ts, claimComputer).
it('says that a computer may be left when its making had begun', async () => {
  await twoPools('connection')
  await desktop('d4', 28604, 'provisioning', { adController: 'dc1.customer.example' })
  expect((await remove('connection', 'p1,p2')).status).toBe(200)
  const row = (await left()).find(r => r.resourceId === 'd4')
  expect(row).toMatchObject({ errorMessage: 'vm_left_computer_unsure', details: { domainId: 'dom1', objectGuid: null, vmid: 28604 } })
  expect(JSON.stringify(row)).not.toContain('customer.example')
})

it('lets no computer be made for a desktop it has named without one', async () => {
  await twoPools('connection')
  await desktop('d4', 28604, 'provisioning')
  let recorded: Promise<number> | undefined
  m.whileNaming = async () => {
    recorded = prismaTest.vdiDesktop.updateMany({ where: { id: 'd4' }, data: { adController: 'dc1.customer.example' } }).then(r => r.count)
    await new Promise(r => setTimeout(r, 300))
  }
  expect((await remove('connection', 'p1,p2')).status).toBe(200)
  expect(await recorded).toBe(0)
  expect((await left()).find(r => r.resourceId === 'd4')?.errorMessage).toBe('vm_left')
})

// The end of a session holds its row, then asks for its desktop. PostgreSQL looks for a deadlock one second after
// a wait begins and cancels the one who looks: past that second it is the deletion, no longer the end of the session.
it('is not cancelled by a session that ends while the desktops are being named', async () => {
  await twoPools('connection')
  let ended: Promise<boolean> | undefined
  m.whileNaming = async () => {
    ended = endSessionRow('s1', 'closed', NOW)
    ended.catch(() => {})
    await new Promise(r => setTimeout(r, 2000))
  }
  expect((await remove('connection', 'p1,p2')).status).toBe(200)
  expect(await ended).toBe(false)
  expect(await rows()).toEqual([0, 0, 0])
  expect((await left()).find(r => r.resourceId === 'd1')?.details).toMatchObject({ endedSessions: ['s1'] })
})

it('takes nothing of another place with it', async () => {
  await twoPools('connection')
  await pool({ id: 'p3', name: 'elsewhere' })
  await desktop('d4', 28604, 'ready', { poolId: 'p3' })
  expect((await remove('connection', 'p1,p2')).status).toBe(200)
  expect(await prismaTest.vdiDesktop.findMany({ select: { id: true } })).toEqual([{ id: 'd4' }])
  expect(access.user.tenantId).toBe('default')
})
