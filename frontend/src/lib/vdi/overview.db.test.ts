/**
 * Admin VDI overview: counts of the caller's tenant only, resources from the
 * inventory, alerts and the latest sessions.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, testSchema } from '@/__tests__/setup/prisma-test'
import { makeBuild } from '@/__tests__/setup/vdi-build'
import { desktop, pool, resetVdi } from '@/app/api/v1/vdi/__tests__/vdiFixtures'

vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))
vi.mock('@/lib/audit', () => ({ audit: async () => 'a' }))

import type { VdiLicenceNow } from './licence'

const { buildVdiOverview } = await import('./overview')
const { noteTried } = await import('./domainState')
const { DirectoryError } = await import('./directory')

const DEFAULT = { tenantId: 'default', provider: true }
const guestsOf = (map: Map<number, any> | null) => vi.fn(async () => map)

beforeEach(async () => {
  await resetVdi()
  await prismaTest.vdiPortal.deleteMany({})
  await pool({ id: 'p1', name: 'sales', maxSize: 3 })
  await pool({ id: 'p2', name: 'dev', maxSize: 10, lastError: 'template_missing' })
  await pool({ id: 'p3', tenantId: 'msp', name: 'msp-pool', maxSize: 1 })
  // p1 is full: 3 desktops of 3, none free.
  await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'alice' })
  await desktop('d2', 28602, 'in_use', { assignedVdiUserId: 'bob' })
  await desktop('d3', 28603, 'error', { error: 'clone_failed' })
  await prismaTest.vdiDesktop.create({ data: { id: 'd4', poolId: 'p2', vmid: 28604, node: 'pve1', name: 'dev-1', state: 'ready' } })
  await prismaTest.vdiDesktop.create({ data: { id: 'd5', poolId: 'p2', vmid: 28605, node: 'pve1', name: 'dev-2', state: 'provisioning' } })
  await prismaTest.vdiDesktop.create({ data: { id: 'd6', poolId: 'p2', vmid: 28606, node: 'pve1', name: 'dev-3', state: 'deleting' } })
  await prismaTest.vdiDesktop.create({ data: { id: 'dm', poolId: 'p3', vmid: 28607, node: 'pve1', name: 'msp-1', state: 'ready' } })
  await prismaTest.vdiSession.create({ data: { id: 's1', desktopId: 'd2', vdiUserId: 'bob', protocol: 'rdp', startedAt: new Date('2026-12-01T09:00:00Z') } })
  await prismaTest.vdiSession.create({ data: { id: 's0', desktopId: 'd1', vdiUserId: 'alice', protocol: 'rdp', startedAt: new Date('2026-12-01T08:00:00Z'), endedAt: new Date('2026-12-01T08:30:00Z'), closeReason: 'closed' } })
  await prismaTest.vdiPortal.create({ data: { id: 'ptm', name: 'msp-portal', publicKey: 'km' } })
  await prismaTest.vdiSession.create({ data: { id: 'sm', desktopId: 'dm', vdiUserId: 'mspuser', protocol: 'rdp', portalId: 'ptm' } })
  await prismaTest.vdiPortal.create({ data: { id: 'pt1', name: 'never', publicKey: 'k' } })
  await prismaTest.vdiPortal.create({ data: { id: 'pt2', name: 'live', publicKey: 'k2', lastSeenAt: new Date() } })
  await prismaTest.vdiPortal.create({ data: { id: 'pt3', name: 'stale', publicKey: 'k3', lastSeenAt: new Date(Date.now() - 600_000) } })
})

describe('the licence', () => {
  it('shows the figures of the licence to the provider alone, and warns everyone that it is exceeded', async () => {
    const licence: VdiLicenceNow = { licensed: 1, now: 2, level: 'over', overDays: 0, until: null, term: 'ended', growthRefused: 'licence_ended', highest: { peak: 2, at: '2026-12-30T10:00:00.000Z' } }
    const of = (user: { tenantId: string; provider: boolean }) => buildVdiOverview(user, guestsOf(new Map()), undefined, async () => licence)
    const provider = await of(DEFAULT)
    expect(provider.licence).toEqual({ provider: true, ...licence })
    expect(provider.alerts.map(a => a.kind).filter(k => k.startsWith('licence'))).toEqual(['licence_ended', 'licence_over'])
    const tenant = await of({ tenantId: 'msp', provider: false })
    expect(tenant.licence).toEqual({ provider: false, over: true })
    expect(tenant.alerts.map(a => a.kind).filter(k => k.startsWith('licence'))).toEqual(['licence_over'])
  })
})

describe('a domain that cannot be used', () => {
  const add = (id: string, name: string) => prismaTest.vdiDomain.create({ data: { id, name, dnsName: `${name}.example`, netbiosName: 'X', controllers: ['dc1.secret.example'], bindUser: 'svc-secret', bindPasswordEnc: 'x', computersOu: 'OU=VDI' } })
  const domainAlerts = async (user: { tenantId: string; provider: boolean }) => (await buildVdiOverview(user, guestsOf(new Map()))).alerts.filter(a => a.domainId)

  it('is an alert that says why to the provider, and only that it does not answer to a tenant whose pool is in it', async () => {
    const [used, , fine] = [await add('refused', 'corp'), await add('locked', 'other'), await add('fine', 'good')]
    await prismaTest.vdiPool.update({ where: { id: 'p3' }, data: { domainId: 'refused' } })
    noteTried(used, 'dc1.secret.example', new DirectoryError('ad_bind_refused', true), 1_000)
    noteTried(await prismaTest.vdiDomain.findUniqueOrThrow({ where: { id: 'locked' } }), 'dc1.secret.example', new DirectoryError('ad_bind_refused', true, true), 1_000)
    noteTried(fine, 'dc1.secret.example', null, 1_000)
    expect(await domainAlerts(DEFAULT)).toEqual([
      { kind: 'domain_refused', domainId: 'refused', name: 'corp' },
      { kind: 'domain_locked', domainId: 'locked', name: 'other' },
    ])
    expect(await domainAlerts({ tenantId: 'msp', provider: false })).toEqual([{ kind: 'domain_unreachable', domainId: 'refused', name: 'corp' }])
    await prismaTest.vdiPool.update({ where: { id: 'p3' }, data: { domainId: 'fine' } })
    const o = await buildVdiOverview({ tenantId: 'msp', provider: false }, guestsOf(new Map()))
    expect(o.alerts.filter(a => a.domainId)).toEqual([])
    expect(JSON.stringify(o)).not.toContain('secret')
  })

  it.each([['ad_unreachable', 'domain_unreachable'], ['ad_certificate', 'domain_certificate']] as const)('tells %s apart', async (code, kind) => {
    noteTried(await add(code, 'corp'), 'dc1.secret.example', new DirectoryError(code), 1_000)
    expect(await domainAlerts(DEFAULT)).toEqual([{ kind, domainId: code, name: 'corp' }])
  })
})

describe('buildVdiOverview', () => {
  it('counts only the caller tenant and raises the alerts', async () => {
    const o = await buildVdiOverview(DEFAULT, guestsOf(new Map()))
    expect(o.desktops).toEqual({ provisioning: 1, ready: 1, assigned: 1, in_use: 1, deleting: 1, error: 1 })
    expect(o.openSessions).toBe(1)
    expect(o.vdiUsers).toBe(2)
    expect(o.portals).toEqual({ total: 4, online: 1 })
    expect(o.pools.find(p => p.id === 'p1')).toMatchObject({ maxSize: 3, ready: 0, held: 2, total: 3, lastError: null })
    expect(o.pools.map(p => p.id).sort()).toEqual(['p1', 'p2'])
    expect(o.alerts).toContainEqual({ kind: 'pool_full', poolId: 'p1', name: 'sales' })
    expect(o.alerts).toContainEqual({ kind: 'desktop_error', desktopId: 'd3', poolId: 'p1', name: 'vdi-sales-3', code: 'clone_failed' })
    expect(o.alerts).toContainEqual({ kind: 'pool_error', poolId: 'p2', name: 'dev', code: 'template_missing' })
    expect(o.alerts).toContainEqual({ kind: 'portal_never_seen', portalId: 'pt1', name: 'never' })
    expect(o.alerts.filter(a => a.kind === 'pool_full')).toHaveLength(1)
    expect(o.recentSessions.map(s => s.id)).toEqual(['s1', 's0'])
  })

  it('counts only live desktops toward a full pool, and raises nothing for a pool being deleted', async () => {
    // p3 (max 1): its only desktop is being deleted, so nothing is full.
    await prismaTest.vdiDesktop.update({ where: { id: 'dm' }, data: { state: 'deleting' } })
    expect((await buildVdiOverview({ tenantId: 'msp', provider: false }, guestsOf(new Map()))).alerts.some(a => a.kind === 'pool_full')).toBe(false)
    // p1 (max 3): one desktop deleting (being recloned), two live: not full.
    await prismaTest.vdiDesktop.update({ where: { id: 'd3' }, data: { state: 'deleting' } })
    const o = await buildVdiOverview(DEFAULT, guestsOf(new Map()))
    expect(o.alerts.some(a => a.kind === 'pool_full' && a.poolId === 'p1')).toBe(false)
    // Back to three live desktops and none free, but the pool is being deleted: no alert.
    await prismaTest.vdiDesktop.update({ where: { id: 'd3' }, data: { state: 'assigned' } })
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { deletingAt: new Date() } })
    expect((await buildVdiOverview(DEFAULT, guestsOf(new Map()))).alerts.some(a => a.kind === 'pool_full')).toBe(false)
  })

  it('says nothing of a full pool made before RDP: no room would help it', async () => {
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { protocols: [] } })
    const { alerts } = await buildVdiOverview(DEFAULT, guestsOf(new Map()))
    expect(alerts.filter(a => a.kind === 'pool_full')).toEqual([])
    // Its desktop in error is still told.
    expect(alerts).toContainEqual({ kind: 'desktop_error', desktopId: 'd3', poolId: 'p1', name: 'vdi-sales-3', code: 'clone_failed' })
  })

  it('hides the portals from a tenant that is not the provider', async () => {
    const o = await buildVdiOverview({ tenantId: 'msp', provider: false }, guestsOf(new Map()))
    expect(o.portals).toBeNull()
    expect(o.alerts.some(a => a.kind === 'portal_never_seen')).toBe(false)
    expect(o.desktops.ready).toBe(1)
    expect(o.recentSessions.map(s => s.id)).toEqual(['sm'])
    expect(o.recentSessions.map(s => s.portalName)).toEqual([null])
  })

  it('leaves the resources null when no cluster answered, and asks each connection once', async () => {
    const fn = guestsOf(null)
    const o = await buildVdiOverview(DEFAULT, fn)
    expect(o.resources).toBeNull()
    expect(o.desktops.ready).toBe(1)
    expect(fn).toHaveBeenCalledTimes(1)
    expect(fn).toHaveBeenCalledWith('c1')
  })

  it('sums the vCPU and memory of the desktops', async () => {
    const o = await buildVdiOverview(DEFAULT, guestsOf(new Map<number, any>([
      [28601, { node: 'pve1', status: 'running', template: false, cpu: 0.5, maxcpu: 2, mem: 1024, maxmem: 4096 }],
      [28602, { node: 'pve1', status: 'running', template: false, cpu: 0, maxcpu: 4, mem: 2048, maxmem: 8192 }],
      [28603, { node: 'pve1', status: 'stopped', template: false, cpu: 0, maxcpu: 2, mem: 0, maxmem: 4096 }],
    ])))
    expect(o.resources).toEqual({ cpuUsed: 1, cpuTotal: 8, memUsed: 3072, memTotal: 16384, running: 2 })
  })
  describe('version 2 data', () => {
    it('draws the 24 h curve from the sessions, peak included', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      try {
        vi.setSystemTime(new Date('2026-12-06T10:30:00Z'))
        await prismaTest.vdiSession.deleteMany({})
        // Open since 3 h; two others overlap between 08:10 and 08:40.
        await prismaTest.vdiSession.create({ data: { id: 'o1', desktopId: 'd2', vdiUserId: 'bob', protocol: 'rdp', startedAt: new Date('2026-12-06T07:30:00Z') } })
        await prismaTest.vdiSession.create({ data: { id: 'o2', desktopId: 'd1', vdiUserId: 'alice', protocol: 'rdp', startedAt: new Date('2026-12-06T08:10:00Z'), endedAt: new Date('2026-12-06T08:40:00Z') } })
        await prismaTest.vdiSession.create({ data: { id: 'o3', desktopId: 'd4', vdiUserId: 'alice', protocol: 'rdp', startedAt: new Date('2026-12-06T08:20:00Z'), endedAt: new Date('2026-12-06T08:30:00Z') } })
        // Too old to matter, and another tenant's.
        await prismaTest.vdiSession.create({ data: { id: 'old', desktopId: 'd1', vdiUserId: 'alice', protocol: 'rdp', startedAt: new Date('2026-12-01T00:00:00Z'), endedAt: new Date('2026-12-01T01:00:00Z') } })
        await prismaTest.vdiSession.create({ data: { id: 'oth', desktopId: 'dm', vdiUserId: 'mspuser', protocol: 'rdp', startedAt: new Date('2026-12-06T08:00:00Z') } })
        const o = await buildVdiOverview(DEFAULT, guestsOf(new Map()))
        expect(o.sessions24h).toHaveLength(24)
        expect(o.sessions24h[23].hour).toBe('2026-12-06T10:00:00.000Z')
        expect(o.sessions24h[0].hour).toBe('2026-12-05T11:00:00.000Z')
        const at = (iso: string) => o.sessions24h.find(p => p.hour === iso)!.concurrent
        expect(at('2026-12-06T08:00:00.000Z')).toBe(3)
        expect(at('2026-12-06T09:00:00.000Z')).toBe(1)
        expect(at('2026-12-06T10:00:00.000Z')).toBe(1)
        expect(at('2026-12-06T06:00:00.000Z')).toBe(0)
        expect(o.peakSessions24h).toBe(3)
      } finally {
        vi.useRealTimers()
      }
    })

    it('counts the people of the tenant with an open session', async () => {
      expect((await buildVdiOverview(DEFAULT, guestsOf(new Map()))).connected).toBe(1)
      expect((await buildVdiOverview({ tenantId: 'msp', provider: false }, guestsOf(new Map()))).connected).toBe(1)
    })

    it('gives each node its VDI running count and the node capacity, null when unknown', async () => {
      const guests = new Map([
        [28601, { node: 'pve1', status: 'running', template: false, cpu: 0.5, maxcpu: 2, mem: 1000, maxmem: 2000 }],
        [28602, { node: 'pve1', status: 'stopped', template: false, cpu: 0, maxcpu: 2, mem: 0, maxmem: 2000 }],
      ])
      const capacities = vi.fn(async () => new Map([['pve1', { cpu: 16, mem: 64000 }]]))
      const o = await buildVdiOverview(DEFAULT, guestsOf(guests), capacities)
      expect(o.nodes).toEqual([expect.objectContaining({ node: 'pve1', desktops: 2, running: 1, cpuUsed: 1, memUsed: 1000, nodeCpuTotal: 16, nodeMemTotal: 64000 })])
      const without = await buildVdiOverview(DEFAULT, guestsOf(guests))
      expect(without.nodes[0]).toMatchObject({ nodeCpuTotal: null, nodeMemTotal: null })
      const unreachable = await buildVdiOverview(DEFAULT, guestsOf(null), vi.fn(async () => null))
      expect(unreachable.nodes).toEqual([])
    })

    it('gives no node capacity to a tenant that is not the provider', async () => {
      const guests = new Map([[28601, { node: 'pve1', status: 'running', template: false, cpu: 0.5, maxcpu: 2, mem: 1000, maxmem: 2000 }]])
      const capacities = vi.fn(async () => new Map([['pve1', { cpu: 16, mem: 64000 }]]))
      const msp = await buildVdiOverview({ tenantId: 'default', provider: false }, guestsOf(guests), capacities)
      expect(msp.nodes).toHaveLength(1)
      expect(msp.nodes[0]).toMatchObject({ nodeCpuTotal: null, nodeMemTotal: null })
      expect(capacities).not.toHaveBeenCalled()
      expect(msp).not.toHaveProperty('chain')
    })

    it('aggregates the pool desktops by node and describes the pools', async () => {
      const o = await buildVdiOverview(DEFAULT, guestsOf(new Map<number, any>([
        [28600, { node: 'pve1', status: 'stopped', template: true, name: 'tpl-win' }],
        [28601, { node: 'pve1', status: 'running', template: false, cpu: 0.5, maxcpu: 2, mem: 1024, maxmem: 4096 }],
        [28602, { node: 'pve2', status: 'running', template: false, cpu: 0.25, maxcpu: 4, mem: 2048, maxmem: 8192 }],
        [28604, { node: 'pve2', status: 'stopped', template: false, cpu: 0, maxcpu: 2, mem: 0, maxmem: 2048 }],
        [99999, { node: 'pve3', status: 'running', template: false, cpu: 1, maxcpu: 8, mem: 1, maxmem: 1 }],
      ])))
      const nodes = [...o.nodes].sort((a, b) => a.node.localeCompare(b.node))
      expect(nodes).toMatchObject([
        { connectionId: 'c1', node: 'pve1', cpuUsed: 1, cpuTotal: 2, memUsed: 1024, memTotal: 4096, desktops: 1 },
        { connectionId: 'c1', node: 'pve2', cpuUsed: 1, cpuTotal: 6, memUsed: 2048, memTotal: 10240, desktops: 2 },
      ])
      const p1 = o.pools.find(p => p.id === 'p1')!
      const p1Template = (await prismaTest.vdiPool.findUniqueOrThrow({ where: { id: 'p1' } })).templateVmid
      expect(p1).toMatchObject({ templateName: 'tpl-win', connectionName: 'PVE-PROD', byState: { provisioning: 0, ready: 0, assigned: 1, in_use: 1, deleting: 0, error: 1 } })
      expect((await buildVdiOverview(DEFAULT, guestsOf(null))).pools[0].templateName).toBeNull()
      expect((await buildVdiOverview(DEFAULT, guestsOf(null))).nodes).toEqual([])
      // One that ProxCenter prepared: its own name, not that of the VM of a version.
      await makeBuild({ id: 'named', step: 'done', vmid: p1Template, version: 2, templateName: 'Windows' })
      expect((await buildVdiOverview(DEFAULT, guestsOf(null))).pools.find(p => p.id === 'p1')!.templateName).toBe('Windows')
      await prismaTest.vdiTemplateBuild.deleteMany({})
      await prismaTest.vdiTemplate.deleteMany({})
    })

    it('names the vDC, never the provider connection, for a pool of a vDC', async () => {
      await prismaTest.vdiPool.update({ where: { id: 'p3' }, data: { vdcId: 'vdc-msp' } })
      const msp = await buildVdiOverview({ tenantId: 'msp', provider: false }, guestsOf(new Map()))
      expect(msp.pools.map(p => p.connectionName)).toEqual(['MSP-vDC'])
      expect(JSON.stringify(msp)).not.toContain('PVE-PROD')
      // A pool without a vDC keeps the connection name.
      expect((await buildVdiOverview(DEFAULT, guestsOf(new Map()))).pools.find(p => p.id === 'p1')?.connectionName).toBe('PVE-PROD')
    })

    it('gives each recent session its exact duration', async () => {
      await prismaTest.vdiSession.deleteMany({})
      await prismaTest.vdiSession.create({ data: { id: 'dur', desktopId: 'd1', vdiUserId: 'alice', protocol: 'rdp', startedAt: new Date('2026-12-01T08:00:00Z'), endedAt: new Date('2026-12-01T08:00:12Z') } })
      const o = await buildVdiOverview(DEFAULT, guestsOf(new Map()))
      expect(o.recentSessions[0]).toMatchObject({ id: 'dur', durationSeconds: 12 })
      expect(o.recentSessions[0].vdiUserRealmKind).toBe('ldap')
    })
  })

  describe('with servers of applications', () => {
    const info = (trialDays: number | null, sessions = 0) => ({ sessions: Array.from({ length: sessions }, (_, i) => ({ id: i + 1, sid: `S-1-5-21-1-2-3-${i}`, account: `CORP\\u${i}`, connected: true })), trialDays, roleInService: true, overridden: [], welcomeMessage: false })
    const server = (id: string, vmid: number, state = 'ready', over: Record<string, unknown> = {}) => desktop(id, vmid, state, { poolId: 'pa', name: id, ...over })
    const trials = async () => (await buildVdiOverview(DEFAULT, guestsOf(new Map()))).alerts.filter(a => a.kind === 'server_trial_ending')

    it('has none in a tenant without a pool of applications', async () => {
      expect((await buildVdiOverview(DEFAULT, guestsOf(new Map()))).servers).toBeNull()
    })

    it('has zeros as long as its pool has no server', async () => {
      await pool({ id: 'pa', name: 'office', type: 'apps', maxSize: 1 })
      expect((await buildVdiOverview(DEFAULT, guestsOf(new Map()))).servers).toEqual({ total: 0, ready: 0, maintenance: 0, sessions: 0 })
    })

    it('counts 2 desktops and 1 server as 2 desktops, the load of the three', async () => {
      await prismaTest.vdiDesktop.deleteMany({ where: { OR: [{ poolId: 'p2' }, { id: 'd3' }] } })
      await pool({ id: 'pa', name: 'office', type: 'apps', maxSize: 1 })
      await server('app-1', 28650, 'ready', { serverInfo: info(90, 3) })
      const o = await buildVdiOverview(DEFAULT, guestsOf(new Map<number, any>([
        [28601, { node: 'pve1', status: 'running', cpu: 0.5, maxcpu: 2, mem: 10, maxmem: 100 }],
        [28602, { node: 'pve1', status: 'stopped', cpu: 0, maxcpu: 2, mem: 0, maxmem: 100 }],
        [28650, { node: 'pve1', status: 'running', cpu: 0.5, maxcpu: 8, mem: 500, maxmem: 1000 }],
      ])))
      expect(o.desktops).toEqual({ provisioning: 0, ready: 0, assigned: 1, in_use: 1, deleting: 0, error: 0 })
      expect(o.servers).toEqual({ total: 1, ready: 1, maintenance: 0, sessions: 3 })
      expect(Object.fromEntries(o.pools.map(p => [p.id, p.type]))).toMatchObject({ p1: 'persistent', pa: 'apps' })
      expect(o.nodes).toEqual([expect.objectContaining({ desktops: 2, running: 1, cpuUsed: 5, cpuTotal: 12, memUsed: 510, memTotal: 1200 })])
      expect(o.resources).toEqual({ cpuUsed: 5, cpuTotal: 12, memUsed: 510, memTotal: 1200, running: 1 })
    })

    it('counts those in maintenance, and leaves the ones on their way out aside', async () => {
      await pool({ id: 'pa', name: 'office', type: 'apps', maxSize: 4 })
      await server('app-1', 28650, 'ready', { serverInfo: info(90, 2) })
      await server('app-2', 28651, 'ready', { serverInfo: info(90, 1), maintenanceAt: new Date() })
      await server('app-3', 28652, 'provisioning')
      await server('app-4', 28653, 'deleting', { serverInfo: info(90, 9), maintenanceAt: new Date() })
      expect((await buildVdiOverview(DEFAULT, guestsOf(new Map()))).servers).toEqual({ total: 3, ready: 2, maintenance: 1, sessions: 3 })
      // Those of another tenant are not its own.
      expect((await buildVdiOverview({ tenantId: 'msp', provider: false }, guestsOf(new Map()))).servers).toBeNull()
    })

    it('counts nobody on a server that is off, whatever its last look says', async () => {
      await pool({ id: 'pa', name: 'office', type: 'apps', maxSize: 3 })
      await server('app-1', 28650, 'ready', { serverInfo: info(90, 2) })
      await server('app-2', 28651, 'ready', { serverInfo: info(90, 4) })
      await server('app-3', 28652, 'ready', { serverInfo: info(90, 8) })
      const shown = (name: string, status: string) => ({ node: 'pve1', name, status })
      // The third one has another VM under its VMID: nothing is known of its own.
      const seen = new Map<number, any>([[28650, shown('app-1', 'stopped')], [28651, shown('app-2', 'running')], [28652, shown('other', 'stopped')]])
      expect((await buildVdiOverview(DEFAULT, guestsOf(seen))).servers).toMatchObject({ total: 3, ready: 3, sessions: 12 })
      expect((await buildVdiOverview(DEFAULT, guestsOf(null))).servers).toMatchObject({ sessions: 14 })
    })

    it('never calls a pool of applications full, and still tells of a server in error', async () => {
      await pool({ id: 'pa', name: 'office', type: 'apps', maxSize: 1 })
      await server('app-1', 28650, 'error', { error: 'rdp_role_failed' })
      const { alerts } = await buildVdiOverview(DEFAULT, guestsOf(new Map()))
      expect(alerts.filter(a => a.kind === 'pool_full').map(a => a.poolId)).toEqual(['p1'])
      expect(alerts).toContainEqual({ kind: 'desktop_error', desktopId: 'app-1', poolId: 'pa', name: 'app-1', code: 'rdp_role_failed' })
    })

    it('tells of the end of the trial from 14 days left, ready servers only, and not with a licence server', async () => {
      await pool({ id: 'pa', name: 'office', type: 'apps', maxSize: 7 })
      await server('app-15', 28650, 'ready', { serverInfo: info(15) })
      await server('app-14', 28651, 'ready', { serverInfo: info(14) })
      await server('app-0', 28652, 'ready', { serverInfo: info(0) })
      await server('app-unknown', 28653, 'ready', { serverInfo: info(null) })
      await server('app-new', 28654)
      // Not a look: neither counted nor in the way.
      await server('app-odd', 28656, 'ready', { serverInfo: {} })
      await server('app-gone', 28655, 'deleting', { serverInfo: info(3) })
      expect((await trials()).sort((a, b) => a.count! - b.count!)).toEqual([
        { kind: 'server_trial_ending', desktopId: 'app-0', poolId: 'pa', name: 'app-0', count: 0 },
        { kind: 'server_trial_ending', desktopId: 'app-14', poolId: 'pa', name: 'app-14', count: 14 },
      ])
      await prismaTest.vdiPool.update({ where: { id: 'pa' }, data: { licenseServer: 'lic.corp.test' } })
      expect(await trials()).toEqual([])
    })
  })
})
