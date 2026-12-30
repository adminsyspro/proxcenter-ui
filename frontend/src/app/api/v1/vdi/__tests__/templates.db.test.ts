/**
 * roadmap#285: the templates as their administrators see them, and what may be
 * changed of one. How a template is prepared is in templateBuilds.db.test.ts.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, testSchema } from '@/__tests__/setup/prisma-test'
import { callRoute } from '@/__tests__/setup/route-test'
import { makeBuild } from '@/__tests__/setup/vdi-build'

import { access, desktop, grant, NOW, noRights, pool, resetVdi } from './vdiFixtures'

const auditMock = vi.hoisted(() => vi.fn(async (_: any) => 'a'))
const m = vi.hoisted(() => ({ guests: new Map<string, Map<number, any> | null>(), os: 'linux', pve: null as any, quota: vi.fn() }))
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))
vi.mock('@/lib/audit', () => ({ audit: auditMock }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_spec: unknown, h: unknown) => h }))
vi.mock('@/lib/auth/principal', async () => ({ getPrincipal: (await import('./vdiFixtures')).principal }))
vi.mock('@/lib/vdi/guard', async (io) => ({
  ...(await io<typeof import('@/lib/vdi/guard')>()),
  requireVdiManage: async () => (access.denied ? { denied: access.denied } : { denied: null, user: access.user }),
}))
vi.mock('@/lib/vdi/reconcilerRuntime', async (io) => ({ ...(await io<typeof import('@/lib/vdi/reconcilerRuntime')>()), readGuests: async (id: string) => m.guests.get(id) ?? null }))
vi.mock('@/lib/vdi/osWithin', () => ({ osWithin: async () => ({ type: m.os, name: null }) }))
vi.mock('@/lib/proxmox/client', async (io) => ({ ...(await io<typeof import('@/lib/proxmox/client')>()), pveFetch: (...a: [unknown, string, any]) => m.pve.fetch(...a) }))
vi.mock('@/lib/connections/getConnection', async (io) => ({ ...(await io<typeof import('@/lib/connections/getConnection')>()), getConnectionById: async (id: string) => ({ id }) }))
const cached = vi.hoisted(() => vi.fn())
vi.mock('@/lib/cache/inventoryCache', async (io) => ({ ...(await io<typeof import('@/lib/cache/inventoryCache')>()), setCachedGuestConfig: cached }))
vi.mock('@/lib/vdc/quota', async (io) => ({ ...(await io<typeof import('@/lib/vdc/quota')>()), checkVdcQuota: m.quota }))

const { FakePve } = await import('@/lib/vdi/__tests__/fakePve')
const templates = await import('../templates/route')
const oneTemplate = await import('../templates/[templateId]/route')

const GIB = 1024 ** 3
const row = (id: string, over: Record<string, unknown> = {}) =>
  makeBuild({ id, vmid: 501, system: 'windows', systemName: 'Windows 11', step: 'done', stepAt: NOW, createdAt: NOW, ...over })
/** The preparations go with their template. */
const none = async () => { await prismaTest.vdiPoolUpdate.deleteMany({}); await prismaTest.vdiTemplateBuild.deleteMany({}); await prismaTest.vdiTemplate.deleteMany({}) }
const list = async () => (await (await callRoute(templates.GET as any)).json()).data
const patch = async (templateId: string, body: unknown) => {
  const res = await callRoute(oneTemplate.PATCH as any, { method: 'PATCH', params: { templateId }, body: body as any })
  return [res.status, await res.json()]
}
const stored = (id = 'b1') => prismaTest.vdiTemplate.findUnique({ where: { id } })
const template = (over: Record<string, unknown> = {}) => ({ node: 'pve1', status: 'stopped', template: true, type: 'qemu', pool: null, name: 'win-tpl', maxcpu: 4, maxmem: 8 * GIB, ...over })
const inventory = (entries: Array<[number, any]> | null) => m.guests.set('c1', entries && new Map(entries))

beforeEach(async () => {
  await resetVdi()
  await none()
  await noRights()
  await grant(['vdi.manage', 'vm.config'])
  auditMock.mockClear()
  m.quota.mockReset().mockResolvedValue({ allowed: true, violations: [] })
  m.os = 'linux'
  cached.mockClear()
  m.pve = new FakePve()
  inventory([])
})
afterEach(() => { vi.restoreAllMocks() })
afterAll(none)

describe('GET /api/v1/vdi/templates', () => {
  it('counts the servers of a version apart from its desktops', async () => {
    await row('b1')
    await pool({ templateVmid: 501 })
    await pool({ id: 'p2', name: 'office', type: 'apps', templateVmid: 501 })
    await desktop('d1', 601, 'ready', { templateVmid: 501 })
    await desktop('d2', 602, 'ready', { templateVmid: 501, poolId: 'p2' })
    await desktop('d3', 603, 'ready', { templateVmid: 501, poolId: 'p2' })
    expect((await list())[0].versions).toMatchObject([{ desktops: 3, servers: 2 }])
  })

  it('shows a prepared template as it is now, with its source and its pools', async () => {
    await row('b1', { templateNote: 'Office 2024', note: 'First one' })
    await pool({ templateVmid: 501 })
    await desktop('d1', 601, 'ready', { templateVmid: 501 })
    await desktop('d2', 602, 'assigned', { templateVmid: 501, assignedVdiUserId: 'alice' })
    inventory([[501, template({ node: 'pve2', name: 'renamed-by-hand' })], [100, { node: 'pve3', status: 'running', template: false, type: 'qemu', pool: null, name: 'win-office' }]])
    expect(await list()).toEqual([{
      key: 'b1', templateId: 'b1', version: 1, build: expect.objectContaining({ id: 'b1', name: 'b1', step: 'done', note: 'First one' }),
      connectionId: 'c1', vdcId: null, location: 'PVE-PROD', vmid: 501, node: 'pve2', name: 'b1', note: 'Office 2024', system: 'windows', systemName: 'Windows 11',
      cpu: 4, memory: 8 * GIB, presence: 'there',
      source: { vmid: 100, name: 'win-office', node: 'pve3', power: 'running' },
      versions: [expect.objectContaining({ id: 'b1', version: 1, note: 'First one', finishedAt: NOW.toISOString(), presence: 'there', desktops: 2, servers: 0 })],
      pools: [{ id: 'p1', name: 'sales', type: 'persistent', enabled: true, total: 2, maxSize: 3, version: 1, older: 0, free: [expect.any(Number)], held: 1, sessions: 0, update: null }],
    }])
  })

  it('shows one line for all the versions, with those its pools have and the desktops that come from each', async () => {
    await row('b1', { templateName: 'win' })
    await row('b2', { templateId: 'b1', version: 2, vmid: 502, name: 'win-v2', systemName: 'Windows 11' })
    await row('b3', { templateId: 'b1', version: 3, vmid: 503, name: 'win-v3', step: 'boot', systemName: null })
    await pool({ templateVmid: 501, name: 'sales' })
    await pool({ id: 'p2', templateVmid: 502, name: 'crm' })
    await desktop('d1', 601, 'ready', { templateVmid: 501 })
    // An update that was stopped left it.
    await desktop('d2', 602, 'ready', { templateVmid: 501, poolId: 'p2' })
    inventory([[501, template({ maxcpu: 2 })], [502, template({ maxcpu: 6 })], [503, template({ template: false })]])
    const [shown, ...others] = await list()
    expect(others).toEqual([])
    expect(shown).toMatchObject({ key: 'b1', name: 'win', version: 2, vmid: 502, cpu: 6, presence: 'there', systemName: 'Windows 11', build: { id: 'b3', step: 'boot' } })
    expect(shown.versions.map((v: any) => [v.version, v.step, v.presence, v.desktops])).toEqual([[3, 'boot', 'unknown', 0], [2, 'done', 'there', 0], [1, 'done', 'there', 2]])
    expect(shown.pools.map((p: any) => [p.name, p.version, p.older])).toEqual([['crm', 2, 1], ['sales', 1, 0]])
  })

  it('says where the update of a pool stands, and nothing of one that went well', async () => {
    await row('b1')
    await row('b2', { templateId: 'b1', version: 2, vmid: 502 })
    await pool({ templateVmid: 502, type: 'apps', minSize: 3, maxSize: 3, spareCount: 0 })
    const on = (n: number) => ({ sessions: Array.from({ length: n }, (_, id) => ({ id: id + 2, sid: 's', account: 'a', connected: true })), trialDays: null, roleInService: true, overridden: [], welcomeMessage: false })
    await desktop('d1', 601, 'ready', { templateVmid: 501, maintenanceAt: NOW, serverInfo: on(5) })
    await desktop('d2', 602, 'ready', { templateVmid: 501, serverInfo: on(4) })
    await desktop('d3', 603, 'ready', { templateVmid: 502, serverInfo: on(1) })
    const update = await prismaTest.vdiPoolUpdate.create({ data: { id: 'u1', poolId: 'p1', buildId: 'b2', version: 2, fromVmid: 501, fromVersion: 1, startAt: NOW, state: 'running', total: 3, keepOpen: 2, createdBy: 'admin' } })
    const seen = async () => (await list())[0].pools[0]
    expect(await seen()).toMatchObject({ version: 2, older: 2, sessions: 10, update: { state: 'running', version: 2, fromVersion: 1, total: 3, done: 1, waitsFor: 5, keepOpen: 2, error: null } })
    expect(JSON.stringify(await seen())).not.toContain('admin')
    await prismaTest.vdiPoolUpdate.update({ where: { id: update.id }, data: { state: 'stopped', error: 'server_silent' } })
    expect((await seen()).update).toMatchObject({ state: 'stopped', error: 'server_silent', done: 1, waitsFor: 0 })
    for (const state of ['done', 'cancelled']) {
      await prismaTest.vdiPoolUpdate.update({ where: { id: update.id }, data: { state } })
      expect((await seen()).update).toBeNull()
    }
  })

  it('adds the templates made by hand that a pool uses, once each and after the others', async () => {
    await row('b1')
    await pool({ id: 'p1', name: 'sales' })
    await pool({ id: 'p2', name: 'crm', enabled: false })
    await pool({ id: 'p3', name: 'gone', deletingAt: NOW, templateVmid: 28601 })
    inventory([[501, template()], [28600, template({ name: 'debian', maxcpu: 2, maxmem: 2 * GIB })], [28601, template()], [28602, template({ name: 'nobody uses it' })]])
    const rows = await list()
    expect(rows.map((r: any) => r.key)).toEqual(['b1', 'c1:28600'])
    expect(rows[1]).toEqual({
      key: 'c1:28600', templateId: null, version: null, versions: [], build: null, connectionId: 'c1', vdcId: null, location: 'PVE-PROD', vmid: 28600, node: 'pve1', name: 'debian', note: null, system: 'linux', systemName: null,
      cpu: 2, memory: 2 * GIB, presence: 'there', source: null,
      pools: [expect.objectContaining({ id: 'p2', name: 'crm', enabled: false, total: 0, version: null, older: 0 }), expect.objectContaining({ id: 'p1', name: 'sales', enabled: true })],
    })
  })

  it('says that a template is gone only when its cluster answers', async () => {
    await row('b1')
    await row('b2', { vmid: 502, step: 'boot' })
    await pool()
    const presences = async () => Object.fromEntries((await list()).map((r: any) => [r.key, r.presence]))
    expect(await presences()).toEqual({ b1: 'gone', b2: 'unknown', 'c1:28600': 'gone' })
    // Another VM by now.
    inventory([[501, template({ template: false })], [28600, template({ type: 'lxc' })]])
    expect(await presences()).toEqual({ b1: 'gone', b2: 'unknown', 'c1:28600': 'gone' })
    inventory(null)
    expect(await presences()).toEqual({ b1: 'unknown', b2: 'unknown', 'c1:28600': 'unknown' })
    expect((await list()).map((r: any) => [r.name, r.node, r.cpu])).toEqual([['b1', 'pve1', null], ['b2', 'pve1', null], ['#28600', 'pve1', null]])
  })

  it('leaves the number that Proxmox gave again, and its pools, to the newest', async () => {
    await row('old', { createdAt: new Date('2026-11-01T10:00:00Z') })
    await row('new')
    await pool({ templateVmid: 501 })
    inventory([[501, template()]])
    expect((await list()).map((r: any) => [r.key, r.presence, r.pools.length])).toEqual([['new', 'there', 1], ['old', 'gone', 0]])
  })

  it('reads the system that no preparation wrote down, and says nothing of one it cannot tell', async () => {
    await row('b1', { system: null, systemName: null })
    inventory([[501, template()]])
    m.os = 'windows'
    expect((await list())[0].system).toBe('windows')
    m.os = 'other'
    expect((await list())[0].system).toBeNull()
  })

  it('shows the templates and the pools of the caller tenant only, and to a vDC nothing of a VM outside its pool', async () => {
    await row('b1')
    await pool({ templateVmid: 501 })
    await row('theirs', { tenantId: 'msp', vdcId: 'vdc-msp', sourceVmid: 200 })
    access.user = { id: 'mspadmin', tenantId: 'msp' }
    for (const other of [null, 'another-pool']) {
      inventory([[501, template({ pool: other })], [200, { ...template({ pool: other, name: 'msp-win' }), template: false }]])
      expect(await list(), String(other)).toMatchObject([{ key: 'theirs', name: 'theirs', location: 'MSP-vDC', cpu: null, presence: 'gone', pools: [], source: { name: null, node: 'pve1', power: 'unknown' } }])
    }
    inventory([[501, template({ pool: 'vdc-msp-pool' })], [200, { ...template({ pool: 'vdc-msp-pool', name: 'msp-win' }), template: false }]])
    expect(await list()).toMatchObject([{ key: 'theirs', name: 'theirs', cpu: 4, presence: 'there', source: { name: 'msp-win', power: 'stopped' } }])
  })

  it('shows nothing of a cluster that is no longer the tenant own', async () => {
    await row('b1', { tenantId: 'msp' })
    await pool({ tenantId: 'msp' })
    access.user = { id: 'mspadmin', tenantId: 'msp' }
    inventory([[501, template()], [100, template({ name: 'win-office' })], [28600, template({ name: 'debian' })]])
    const nothing = { location: '-', cpu: null, memory: null, presence: 'unknown' }
    expect(await list()).toMatchObject([
      { key: 'b1', name: 'b1', ...nothing, source: { name: null, node: 'pve1', power: 'unknown' } },
      { key: 'c1:28600', name: '#28600', ...nothing },
    ])
  })

  it('asks for the right', async () => {
    access.denied = Response.json({ error: 'forbidden' }, { status: 403 })
    expect((await callRoute(templates.GET as any)).status).toBe(403)
  })
})

describe('PATCH /api/v1/vdi/templates/[templateId]', () => {
  const config = (over: Record<string, unknown> = {}) => ({ name: 'b1', description: 'notes\n\nproxcenter-vdi-build: b1\n', template: 1, cores: 2, sockets: 2, memory: '4096', ...over })
  const put = () => m.pve.writes().map((c: any) => c.params)
  beforeEach(async () => { await row('b1', { templateNote: 'before' }) })

  it('writes to Proxmox, then to the row, and journals what it was', async () => {
    m.pve.add({ vmid: 501, node: 'pve2', config: config() })
    expect(await patch('b1', { name: 'win-crm', note: ' Sage ', cores: 6, memoryMb: 8192 })).toEqual([200, { data: { id: 'b1', name: 'win-crm', note: 'Sage' } }])
    expect(put()).toEqual([{ name: 'win-crm', cores: '6', sockets: '1', memory: '8192', digest: 'digest-501-0' }])
    expect(await stored()).toMatchObject({ name: 'win-crm', note: 'Sage' })
    expect((await prismaTest.vdiTemplateBuild.findUnique({ where: { id: 'b1' } }))?.name).toBe('win-crm')
    expect(cached).toHaveBeenCalledExactlyOnceWith('c1', 'qemu', 501, { name: 'win-crm', cores: 6, memory: 8 * GIB })
    expect(auditMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      action: 'vdi.template.edit', category: 'vdi', resourceType: 'vdi_template', resourceId: 'b1', resourceName: 'win-crm',
      details: { vmid: 501, version: 1, before: { name: 'b1', cores: 4, memoryMb: 4096, note: 'before' }, after: { name: 'win-crm', cores: 6, memoryMb: 8192, note: 'Sage' } },
    }))
  })

  it('writes the note alone in the row, without a word to Proxmox, and takes it off', async () => {
    await noRights()
    expect((await patch('b1', { note: 'Office' }))[0]).toBe(200)
    expect((await stored())?.note).toBe('Office')
    expect((await patch('b1', { note: '' }))[0]).toBe(200)
    expect((await stored())?.note).toBeNull()
    expect(m.pve.calls).toEqual([])
  })

  it('writes only what changes: the rest of the memory line stays, a lower limit follows', async () => {
    m.pve.add({ vmid: 501, config: config({ memory: 'current=4096,max=16384', balloon: 4096 }) })
    expect((await patch('b1', { name: 'b1', cores: 4, memoryMb: 2048 }))[0]).toBe(200)
    expect(put()).toEqual([{ memory: 'current=2048,max=16384', balloon: '2048', digest: 'digest-501-0' }])
  })

  it('counts the processors a VM starts with, as the list does, and lets it start with all those asked for', async () => {
    m.pve.add({ vmid: 501, config: config({ vcpus: 2 }) })
    expect((await patch('b1', { cores: 2 }))[0]).toBe(200)
    expect(put()).toEqual([])
    expect((await patch('b1', { cores: 4 }))[0]).toBe(200)
    expect(put()).toEqual([{ cores: '4', sockets: '1', delete: 'vcpus', digest: 'digest-501-0' }])
    expect(cached).toHaveBeenLastCalledWith('c1', 'qemu', 501, expect.objectContaining({ cores: 4 }))
    expect(auditMock).toHaveBeenLastCalledWith(expect.objectContaining({ details: { vmid: 501, version: 1, before: expect.objectContaining({ cores: 2 }), after: expect.objectContaining({ cores: 4 }) } }))
  })

  it('journals what Proxmox took when the row then fails, and does the rest when it is asked again', async () => {
    m.pve.add({ vmid: 501, config: config() })
    const both = { name: 'win-crm', note: 'Sage' }
    vi.spyOn(prismaTest, '$transaction').mockRejectedValueOnce(new Error('database gone'))
    await expect(patch('b1', both)).rejects.toThrow('database gone')
    expect(await stored()).toMatchObject({ name: 'b1', note: 'before' })
    expect(auditMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ details: { vmid: 501, version: 1, before: { name: 'b1', cores: 4, memoryMb: 4096 }, after: { name: 'win-crm', cores: 4, memoryMb: 4096 } } }))
    m.pve.calls = []
    cached.mockClear()
    expect((await patch('b1', both))[0]).toBe(200)
    expect(put()).toEqual([])
    expect(await stored()).toMatchObject(both)
    // The list may still have shown the former one.
    expect(cached).toHaveBeenCalledExactlyOnceWith('c1', 'qemu', 501, { name: 'win-crm', cores: 4, memory: 4 * GIB })
  })

  it('leaves the change in the log when nothing can be written to the database', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    m.pve.add({ vmid: 501, config: config() })
    vi.spyOn(prismaTest, '$transaction').mockRejectedValueOnce(new Error('database gone'))
    auditMock.mockRejectedValueOnce(new Error('no journal'))
    await expect(patch('b1', { memoryMb: 8192 })).rejects.toThrow('database gone')
    expect(log.mock.calls.flat().join(' ')).toMatch(/"memoryMb":4096.*"memoryMb":8192.*no journal/)
  })

  it.each([
    [{}], [{ name: 'a name' }], [{ note: 'x'.repeat(201) }], [{ cores: 0 }], [{ cores: 129 }], [{ cores: 1.5 }], [{ memoryMb: 511 }], [{ memoryMb: '4096' }], [{ vmid: 502 }], [{ step: 'done' }], [null],
  ])('refuses %j', async body => {
    m.pve.add({ vmid: 501, config: config() })
    expect(await patch('b1', body)).toMatchObject([400, { error: 'invalid_input' }])
    expect(m.pve.calls).toEqual([])
  })

  it('changes the last version that is ready, and leaves those before it, and the one being prepared', async () => {
    await row('b2', { templateId: 'b1', version: 2, vmid: 502, name: 'b1-v2' })
    await row('b3', { templateId: 'b1', version: 3, vmid: 503, name: 'b1-v3', step: 'boot' })
    for (const [vmid, name, id] of [[501, 'b1', 'b1'], [502, 'b1-v2', 'b2'], [503, 'b1-v3', 'b3']] as const) m.pve.add({ vmid, config: config({ name, description: `proxcenter-vdi-build: ${id}` }) })
    expect((await patch('b1', { name: 'win-crm', cores: 6 }))[0]).toBe(200)
    expect(m.pve.writes().map((c: any) => [c.path.match(/qemu\/(\d+)/)[1], c.params.name, c.params.cores])).toEqual([['502', 'win-crm-v2', '6']])
    expect((await prismaTest.vdiTemplateBuild.findMany({ orderBy: { version: 'asc' } })).map(b => b.name)).toEqual(['b1', 'win-crm-v2', 'b1-v3'])
    expect((await stored())?.name).toBe('win-crm')
  })

  it('takes a name and a note while the first version is being prepared, without a word to Proxmox', async () => {
    await row('b2', { step: 'boot', vmid: 502 })
    expect((await patch('b2', { name: 'later', note: 'soon' }))[0]).toBe(200)
    expect(await stored('b2')).toMatchObject({ name: 'later', note: 'soon' })
    expect((await prismaTest.vdiTemplateBuild.findUnique({ where: { id: 'b2' } }))?.name).toBe('b2')
    expect(m.pve.calls).toEqual([])
  })

  describe('writes nothing at all', () => {
    const refused = async (body: unknown, answer: [number, string], id = 'b1') => {
      const before = await stored(id)
      expect(await patch(id, body)).toEqual([answer[0], { error: answer[1] }])
      expect(await stored(id)).toEqual(before)
      expect(auditMock).not.toHaveBeenCalled()
    }
    const both = { note: 'after', cores: 1 }

    it.each<[string, () => unknown]>([
      ['nothing is there any more', () => {}],
      ['another VM has its number', () => m.pve.add({ vmid: 501, config: { name: 'crm', cores: 2 } })],
      ['another template has its number', () => m.pve.add({ vmid: 501, config: config({ description: 'proxcenter-vdi-build: b2' }) })],
      ['a desktop made from it has its number', () => m.pve.add({ vmid: 501, config: config({ template: 0 }) })],
      ['a container has its number', () => m.pve.add({ vmid: 501, type: 'lxc', config: config() })],
    ])('when %s', async (_what, prepare) => {
      prepare()
      await refused(both, [409, 'template_changed'])
      expect(m.pve.writes()).toEqual([])
    })

    it('when its memory is shared out between NUMA nodes by hand, but for its name', async () => {
      m.pve.add({ vmid: 501, config: config({ numa: 1, numa0: 'cpus=0-3,memory=4096' }) })
      await refused({ cores: 1 }, [409, 'template_numa_layout'])
      await refused({ note: 'after', memoryMb: 2048 }, [409, 'template_numa_layout'])
      expect(m.pve.writes()).toEqual([])
      expect((await patch('b1', { name: 'win-crm', cores: 4 }))[0]).toBe(200)
      expect(put()).toEqual([{ name: 'win-crm', digest: 'digest-501-0' }])
    })

    it('without the right to configure that VM', async () => {
      m.pve.add({ vmid: 501, config: config() })
      await noRights()
      await grant(['vdi.manage'])
      await refused(both, [403, 'template_edit_forbidden'])
      expect(m.pve.writes()).toEqual([])
    })

    it('while it is being prepared, or for another tenant', async () => {
      m.pve.add({ vmid: 501, config: config() })
      await row('b2', { step: 'boot', vmid: 502 })
      await row('theirs', { tenantId: 'msp', vdcId: 'vdc-msp' })
      await refused({ cores: 1 }, [409, 'template_not_ready'], 'b2')
      await refused({ note: 'after' }, [404, 'not_found'], 'theirs')
      expect(m.pve.calls).toEqual([])
    })

    it('when another VM has that name, whatever its case', async () => {
      m.pve.add({ vmid: 501, config: config() })
      m.pve.add({ vmid: 502, config: { name: 'win-crm' } })
      await refused({ name: 'Win-CRM' }, [409, 'name_taken'])
      expect(m.pve.writes()).toEqual([])
    })

    it('when somebody changed the VM meanwhile', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      m.pve.add({ vmid: 501, config: config() })
      m.pve.before = ({ method }: { method: string }) => { if (method === 'PUT') { m.pve.before = () => {}; m.pve.add({ vmid: 501, config: { name: 'crm' } }) } }
      await refused(both, [409, 'template_edit_conflict'])
      expect(m.pve.vms.get(501).config).toEqual({ name: 'crm' })
    })

    it('when Proxmox refuses, or does not answer', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      m.pve.add({ vmid: 501, config: config({ lock: 'backup' }) })
      await refused(both, [502, 'template_edit_refused'])
      m.pve.before = () => { throw new Error('ECONNREFUSED') }
      await refused(both, [503, 'inventory_unavailable'])
    })
  })

  describe('in a vDC', () => {
    beforeEach(async () => {
      await row('theirs', { tenantId: 'msp', vdcId: 'vdc-msp', vmid: 503 })
      access.user = { id: 'mspadmin', tenantId: 'msp' }
      await noRights()
      await grant(['vdi.manage', 'vm.config'])
    })
    const theirs = (over: Record<string, unknown> = {}) => m.pve.add({ vmid: 503, pool: 'vdc-msp-pool', config: config({ name: 'theirs', description: 'proxcenter-vdi-build: theirs' }), ...over })

    it('counts what is added in its quota, and nothing when it is less', async () => {
      theirs()
      const quota = { maxVcpus: 8, maxRamMb: null, maxStorageMb: null, maxVms: 5, maxSnapshots: null, maxBackups: null }
      await prismaTest.vdcQuota.deleteMany({ where: { vdcId: 'vdc-msp' } })
      await prismaTest.vdcQuota.create({ data: { id: 'q1', vdcId: 'vdc-msp', ...quota } as any })
      expect((await patch('theirs', { cores: 6, memoryMb: 2048 }))[0]).toBe(200)
      expect(m.quota).toHaveBeenCalledExactlyOnceWith('c1', 'vdc-msp-pool', quota, { type: 'config', addVcpus: 2, addRamMb: 0, addVms: 0 })
      expect((await patch('theirs', { cores: 1 }))[0]).toBe(200)
      expect(m.quota).toHaveBeenCalledTimes(1)
      await prismaTest.vdcQuota.deleteMany({ where: { vdcId: 'vdc-msp' } })
    })

    it('refuses over the quota, with its figures, and a VM that left its pool', async () => {
      theirs()
      m.quota.mockResolvedValue({ allowed: false, violations: ['vCPU: 6 / 4'] })
      expect(await patch('theirs', { cores: 6 })).toEqual([409, { error: 'quota_exceeded', violations: ['vCPU: 6 / 4'] }])
      theirs({ pool: 'another-pool' })
      expect(await patch('theirs', { cores: 1 })).toEqual([409, { error: 'template_changed' }])
      expect(m.pve.writes()).toEqual([])
    })
  })

  it('asks for the right', async () => {
    access.denied = Response.json({ error: 'forbidden' }, { status: 403 })
    expect((await patch('b1', { note: 'x' }))[0]).toBe(403)
  })
})
