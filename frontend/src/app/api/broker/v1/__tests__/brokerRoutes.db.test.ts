/**
 * roadmap#285, lot 1a: the /broker/v1 routes a VDI portal calls, through the
 * real broker guard (internal token, verified identity, licence, VdiUser).
 * Every answer is checked against the generated broker-v1.schema.json, and
 * every audit row against the actor rule: no ProxCenter user, the VdiUser's
 * email, the ip/ua claims, source vdi-portal, { vdiUserId, portalId, realmId }.
 */
import fs from 'node:fs'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { prismaTest, truncate } from '@/__tests__/setup/prisma-test'
import { callRoute } from '@/__tests__/setup/route-test'

import { desktop, guests, pool, resetVdi } from '../../../v1/vdi/__tests__/vdiFixtures'

const m = vi.hoisted(() => ({
  license: vi.fn(async (_: string) => true),
  pveFetch: vi.fn<(...a: any[]) => Promise<any>>(),
  waitForTask: vi.fn(async () => {}),
  openVnc: vi.fn<(...a: any[]) => Promise<any>>(),
  openSpice: vi.fn<(...a: any[]) => Promise<any>>(),
  capture: vi.fn<(...a: any[]) => Promise<any>>(),
  fresh: vi.fn<(...a: any[]) => boolean>(() => false),
  closeStreams: vi.fn<(id: string, reason: string) => number>(() => 1),
  // The inventory cache layer: the stand-in moves the one guest the way the real patch does.
  os: vi.fn<(...a: any[]) => Promise<any>>(async () => ({ type: 'windows', name: 'Windows' })),
  logoff: vi.fn<(...a: any[]) => Promise<number>>(),
  setStatus: vi.fn<(conn: string, type: string, vmid: string | number, status: string) => void>(),
}))
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest }))
vi.mock('@/lib/auth/requireEnterprise', () => ({ hasServerFeature: m.license }))
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers({ 'x-forwarded-for': '6.6.6.6' })) }))
vi.mock('@/lib/auth/principal', () => ({
  getPrincipal: vi.fn(async () => ({ ok: true, principal: { userId: 'admin1', userEmail: 'admin@x' } })),
  getTokenPrincipalContext: vi.fn(async () => ({ principal: null, rejected: false })),
}))
vi.mock('@/lib/vdi/reconcilerRuntime', () => ({ readGuests: async () => guests }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: async (id: string) => ({ id, baseUrl: 'https://pve:8006' }) }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: m.pveFetch }))
vi.mock('@/lib/proxmox/tasks', () => ({ waitForTask: m.waitForTask }))
vi.mock('@/lib/console/open', () => ({ openVncSession: m.openVnc, openSpiceSession: m.openSpice }))
vi.mock('@/lib/vdi/templateOs', () => ({ templateOs: m.os }))
vi.mock('@/lib/vdi/logoff', async (orig) => ({ ...(await orig<typeof import('@/lib/vdi/logoff')>()), logoffWindowsSessions: m.logoff }))
vi.mock('@/lib/console/screenshot', () => ({ captureGuestScreenshot: m.capture, hasFreshScreenshot: m.fresh }))
vi.mock('@/lib/cache/inventoryCache', () => ({ setCachedGuestStatus: m.setStatus }))
vi.mock('@/lib/vdi/streams', () => ({ closeVdiStreams: m.closeStreams }))

process.env.VDI_BROKER_INTERNAL_TOKEN = 'tok-internal'

const { _impl: infra } = await import('@/lib/guestFileRestore/guestAddresses')
const readInfrastructureHosts = infra.infrastructureHosts
const infrastructureHosts = vi.fn<(tenantIds?: string[]) => Promise<string[]>>()
infra.infrastructureHosts = infrastructureHosts
infra.localAddresses = () => ['127.0.0.1']
const { endUnservedSessions } = await import('@/lib/vdi/portalRealms')
const sessionState = await import('@/lib/vdi/sessionState')
const { _resetInfrastructure } = await import('@/lib/vdi/infrastructure')
const { _resetGuard } = await import('@/lib/vdi/broker/guard')
const { _resetRateLimits } = await import('@/lib/vdi/broker/rateLimit')
const { _resetPreviewBudget } = await import('@/lib/vdi/broker/previewBudget')
const status = await import('../status/route')
const resolve = await import('../me/resolve/route')
const desktops = await import('../me/desktops/route')
const addressModule = await import('@/lib/vdi/desktopAddress')
const connect = await import('../me/pools/[poolId]/connect/route')
const power = await import('../me/desktops/[desktopId]/power/route')
const screenshot = await import('../me/desktops/[desktopId]/screenshot/route')
const auditRoute = await import('../audit/route')
const prefs = await import('../me/preferences/route')
const sessions = await import('../me/sessions/route')
const disconnect = await import('../me/sessions/[sessionId]/disconnect/route')
const heartbeat = await import('../me/sessions/[sessionId]/heartbeat/route')
const endRoute = await import('../me/sessions/[sessionId]/end/route')
const hostKey = await import('../me/sessions/[sessionId]/host-key/route')

// ProxCenter's own schema, which schema.test.ts holds equal to the portal's contract.
const SCHEMA = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'src/lib/vdi/broker/broker-v1.schema.json'), 'utf8'))
function expectContract(def: string, body: unknown) {
  const r = z.fromJSONSchema({ ...SCHEMA, $ref: `#/$defs/${def}` }).safeParse(body)
  expect(r.success, `${def}: ${JSON.stringify(r.error?.issues)}`).toBe(true)
}

type Usr = { realm: string; sub: string } | null
type Opts = { params?: Record<string, string>; body?: any; method?: 'GET' | 'POST' | 'PUT'; usr?: Usr; portalId?: string; ip?: string; ua?: string; signal?: AbortSignal }
function brokerCall(handler: any, o: Opts = {}) {
  const identity = {
    portalId: o.portalId ?? 'portal-a',
    usr: o.usr === undefined ? { realm: 'r-default', sub: 'alice' } : o.usr,
    ip: o.ip ?? '203.0.113.7',
    ua: o.ua ?? 'Mozilla/5.0 (portal user)',
  }
  return callRoute(handler, {
    signal: o.signal,
    params: o.params,
    body: o.body,
    method: o.method,
    headers: { 'x-pxc-broker-token': 'tok-internal', 'x-pxc-broker-identity': Buffer.from(JSON.stringify(identity)).toString('base64url') },
  })
}

const detach = (portalId: string, realmId?: string) => prismaTest.vdiPortalRealm.deleteMany({ where: { portalId, realmId } })
async function expectNotServed(res: Response) {
  expect(res.status).toBe(403)
  expect(await res.json()).toEqual({ error: 'realm_not_served' })
}

async function auditRows(action: string) {
  return prismaTest.auditLog.findMany({ where: { action }, orderBy: { timestamp: 'asc' } })
}

/** The actor rule of the plan (context.md, audit). */
function expectActor(row: any, over: { email?: string | null; vdiUserId?: string; portalId?: string; realmId?: string; ip?: string } = {}) {
  expect(row.userId).toBeNull()
  expect(row.userEmail).toBe(over.email === undefined ? 'alice@x.test' : over.email)
  expect(row.ipAddress).toBe(over.ip ?? '203.0.113.7')
  expect(row.userAgent).toBe('Mozilla/5.0 (portal user)')
  expect(row.source).toBe('vdi-portal')
  expect(row.category).toBe('vdi')
  expect(row.details).toMatchObject({ vdiUserId: over.vdiUserId ?? 'alice', portalId: over.portalId ?? 'portal-a', realmId: over.realmId ?? 'r-default' })
}

beforeEach(async () => {
  vi.clearAllMocks()
  m.license.mockResolvedValue(true)
  m.closeStreams.mockReset().mockReturnValue(1)
  m.os.mockReset().mockResolvedValue({ type: 'windows', name: 'Windows' })
  m.logoff.mockReset().mockResolvedValue(1)
  m.pveFetch.mockReset().mockResolvedValue('UPID:pve1:start')
  m.openVnc.mockReset().mockResolvedValue({ sessionId: 'cs-1', wsUrl: '/ws/console/cs-1', password: 'pw', expiresAt: 1796292030000 })
  m.openSpice.mockReset().mockResolvedValue({ sessionId: 'sp-1', wsUrl: '/ws/spice/sp-1', password: 'spw' })
  m.capture.mockReset()
  m.setStatus.mockReset().mockImplementation((_c, _t, vmid, status) => { const g = guests.get(Number(vmid)); if (g) guests.set(Number(vmid), { ...g, status }) })
  m.fresh.mockReset().mockReturnValue(false)
  infrastructureHosts.mockReset().mockResolvedValue(['10.42.0.101'])
  _resetInfrastructure()
  _resetGuard()
  _resetPreviewBudget()
  _resetRateLimits()
  await resetVdi()
  await truncate(['vdi_portals', 'audit_logs'])
  await prismaTest.vdiPortal.createMany({ data: [{ id: 'portal-a', name: 'portal-a', publicKey: 'k' }, { id: 'portal-b', name: 'portal-b', publicKey: 'k' }] })
  await prismaTest.vdiPortalRealm.createMany({ data: ['portal-a', 'portal-b'].flatMap(portalId => ['r-default', 'r-msp'].map(realmId => ({ portalId, realmId }))) })
  await prismaTest.vdiUser.update({ where: { id: 'alice' }, data: { groups: ['CN=VDI-Sales,OU=Groups'] } })
  await pool({ protocols: ['novnc', 'spice'] })
  await prismaTest.vdiEntitlement.create({ data: { id: 'e1', poolId: 'p1', realmId: 'r-default', groupRef: 'cn=vdi-sales,ou=groups' } })
})

describe('GET /broker/v1/status', () => {
  it('answers a portal-only call (no usr, empty ip and ua) with the versions and the licence', async () => {
    const res = await brokerCall(status.GET, { usr: null, ip: '', ua: '' })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data).toMatchObject({ apiVersion: 1, licensed: true, minPortalVersion: expect.any(String), serverVersion: expect.any(String) })
    expect(Math.abs(body.data.serverTime - Date.now())).toBeLessThan(5000)
    expectContract('StatusResponse', body)
  })

  it('answers licensed: false without a licence (the only route that does)', async () => {
    m.license.mockResolvedValue(false)
    const body = await (await brokerCall(status.GET, { usr: null })).json()
    expect(body.data.licensed).toBe(false)
    expectContract('StatusResponse', body)
    expect((await brokerCall(desktops.GET)).status).toBe(403)
  })

  it('answers the calling portal\'s own login message and support contact, never another one\'s', async () => {
    await prismaTest.vdiPortal.update({ where: { id: 'portal-a' }, data: { loginMessage: 'Maintenance Sunday', supportText: 'IT desk', supportUrl: 'https://help.a.test' } })
    await prismaTest.vdiPortal.update({ where: { id: 'portal-b' }, data: { loginMessage: 'B only', supportText: 'B desk', supportUrl: 'https://help.b.test' } })
    const a = await (await brokerCall(status.GET, { usr: null })).json()
    expect(a.data.portal).toEqual({ loginMessage: 'Maintenance Sunday', supportText: 'IT desk', supportUrl: 'https://help.a.test' })
    expectContract('StatusResponse', a)
    const b = await (await brokerCall(status.GET, { usr: null, portalId: 'portal-b' })).json()
    expect(b.data.portal).toEqual({ loginMessage: 'B only', supportText: 'B desk', supportUrl: 'https://help.b.test' })
    expect(JSON.stringify(a)).not.toContain('B only')
  })

  it('answers nulls when the portal has no settings', async () => {
    const body = await (await brokerCall(status.GET, { usr: null })).json()
    expect(body.data.portal).toEqual({ loginMessage: null, supportText: null, supportUrl: null })
    expectContract('StatusResponse', body)
  })

  it('still answers a portal attached to no realm', async () => {
    await detach('portal-a')
    expect((await brokerCall(status.GET, { usr: null })).status).toBe(200)
  })

  it('answers 401 unknown_portal for a portal that is not paired', async () => {
    const res = await brokerCall(status.GET, { usr: null, portalId: 'nope' })
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: 'unknown_portal' })
  })
})

describe('POST /broker/v1/me/resolve', () => {
  const profile = { email: 'carol@corp.test', name: 'Carol', groups: ['cn=VDI-sales,ou=groups', 'cn=staff'] }
  const go = (body: any, usr: Usr = { realm: 'r-default', sub: 'carol' }) => brokerCall(resolve.POST, { body, usr })

  it('creates the VdiUser of an entitled sub, with its profile, and audits the login', async () => {
    const res = await go(profile)
    expect(res.status).toBe(200)
    const body = await res.json()
    expectContract('ResolveResponse', body)
    const u = await prismaTest.vdiUser.findUniqueOrThrow({ where: { realmId_subject: { realmId: 'r-default', subject: 'carol' } } })
    expect(body.data).toEqual({ vdiUserId: u.id, tenantId: 'default', entitledPools: 1 })
    expect(u).toMatchObject({ email: 'carol@corp.test', displayName: 'Carol', groups: profile.groups, tenantId: 'default', disabled: false })
    expect(u.lastLoginAt).not.toBeNull()
    const [row] = await auditRows('vdi.portal.login')
    expectActor(row, { email: 'carol@corp.test', vdiUserId: u.id })
  })

  it('updates a known VdiUser, matched by (realm, sub) and never by email', async () => {
    const res = await go({ email: 'alice.new@corp.test', name: 'Alice N', groups: ['CN=VDI-Sales,OU=Groups'] }, { realm: 'r-default', sub: 'alice' })
    expect((await res.json()).data.vdiUserId).toBe('alice')
    expect(await prismaTest.vdiUser.findUnique({ where: { id: 'alice' } })).toMatchObject({ email: 'alice.new@corp.test', displayName: 'Alice N' })
    expect(await prismaTest.vdiUser.count()).toBe(3)
  })

  it('refuses a sub entitled to nothing with 403 not_entitled and writes no row', async () => {
    const before = await prismaTest.vdiUser.count()
    const res = await go({ ...profile, groups: ['cn=nobody'] })
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'not_entitled' })
    expect(await prismaTest.vdiUser.count()).toBe(before)
    expect(await prismaTest.auditLog.count()).toBe(0)
  })

  it('keeps two VdiUsers for one sub in two realms, each seeing the pools of its own tenant only', async () => {
    await pool({ id: 'p2', tenantId: 'msp', name: 'msp-pool', vdcId: 'vdc-msp', templateVmid: 28700 })
    await prismaTest.vdiEntitlement.create({ data: { id: 'e2', poolId: 'p2', realmId: 'r-msp', groupRef: 'shared-group' } })
    await prismaTest.vdiEntitlement.create({ data: { id: 'e3', poolId: 'p1', realmId: 'r-default', groupRef: 'shared-group' } })
    const a = await (await go({ email: 's@x', name: '', groups: ['shared-group'] }, { realm: 'r-default', sub: 'same-sub' })).json()
    const b = await (await go({ email: 's@x', name: '', groups: ['shared-group'] }, { realm: 'r-msp', sub: 'same-sub' })).json()
    expect(a.data.vdiUserId).not.toBe(b.data.vdiUserId)
    expect([a.data.tenantId, b.data.tenantId]).toEqual(['default', 'msp'])
    const listA = (await (await brokerCall(desktops.GET, { usr: { realm: 'r-default', sub: 'same-sub' } })).json()).data
    const listB = (await (await brokerCall(desktops.GET, { usr: { realm: 'r-msp', sub: 'same-sub' } })).json()).data
    expect(listA.map((c: any) => c.poolId)).toEqual(['p1'])
    expect(listB.map((c: any) => c.poolId)).toEqual(['p2'])
  })

  it('refuses a realm not attached to the portal with 403 realm_not_served and writes nothing', async () => {
    await detach('portal-a', 'r-default')
    const before = await prismaTest.vdiUser.count()
    await expectNotServed(await go(profile))
    await expectNotServed(await go(profile, { realm: 'r-default', sub: 'alice' }))
    expect(await prismaTest.vdiUser.count()).toBe(before)
    expect((await prismaTest.vdiUser.findUnique({ where: { id: 'alice' } }))?.email).toBe('alice@x.test')
    expect(await prismaTest.auditLog.count()).toBe(0)
    expect((await brokerCall(resolve.POST, { body: profile, usr: { realm: 'r-default', sub: 'carol' }, portalId: 'portal-b' })).status).toBe(200)
  })

  it('keeps the first 500 groups of 600', async () => {
    const groups = Array.from({ length: 600 }, (_, i) => `group-${i}`)
    groups[0] = 'cn=vdi-sales,ou=groups'
    expect((await go({ ...profile, groups })).status).toBe(200)
    const u = await prismaTest.vdiUser.findUniqueOrThrow({ where: { realmId_subject: { realmId: 'r-default', subject: 'carol' } } })
    expect(u.groups).toHaveLength(500)
    expect(u.groups[499]).toBe('group-499')
  })

  it('answers 400 invalid_input for a malformed profile', async () => {
    for (const body of [{ email: 'x', name: 'y' }, { ...profile, email: 'e'.repeat(321) }, { ...profile, groups: 'g' }, { ...profile, extra: 1 }]) {
      const res = await go(body)
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ error: 'invalid_input' })
    }
  })

  it('refuses a disabled realm or VdiUser with 403 user_disabled, and a call without usr with 401 not_resolved', async () => {
    await prismaTest.vdiUser.update({ where: { id: 'alice' }, data: { disabled: true } })
    expect((await go(profile, { realm: 'r-default', sub: 'alice' })).status).toBe(403)
    expect((await prismaTest.vdiUser.findUnique({ where: { id: 'alice' } }))?.email).toBe('alice@x.test')
    await prismaTest.vdiRealm.update({ where: { id: 'r-default' }, data: { enabled: false } })
    const res = await go(profile)
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'user_disabled' })
    const none = await go(profile, null)
    expect(none.status).toBe(401)
    expect(await none.json()).toEqual({ error: 'not_resolved' })
    expect((await go(profile, { realm: 'no-realm', sub: 'carol' })).status).toBe(401)
  })
})

describe('GET /broker/v1/me/desktops', () => {
  it('shows each entitled pool with the desktop of the caller or how many are free', async () => {
    await desktop('d1', 28601, 'ready')
    let body = await (await brokerCall(desktops.GET)).json()
    expectContract('DesktopsResponse', body)
    expect(body.data).toEqual([{ poolId: 'p1', poolName: 'sales', protocols: ['novnc', 'spice'], os: { type: 'windows', name: 'Windows' }, desktop: null, available: 1 }])
    await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { state: 'assigned', assignedVdiUserId: 'alice', lastSessionEndAt: new Date('2026-12-02T17:45:12Z') } })
    guests.set(28601, { node: 'pve1', status: 'running', template: false, cpu: 0.12, maxcpu: 2, mem: 2 * 2 ** 30, maxmem: 4 * 2 ** 30, uptime: 7200 })
    body = await (await brokerCall(desktops.GET)).json()
    expectContract('DesktopsResponse', body)
    expect(body.data[0].desktop).toEqual({
      id: 'd1', name: 'vdi-sales-1', state: 'assigned', power: 'running', lastSessionEndAt: '2026-12-02T17:45:12.000Z',
      cpu: 0.12, maxcpu: 2, mem: 2 * 2 ** 30, maxmem: 4 * 2 ** 30, uptime: 7200,
    })
    expect(body.data[0].available).toBe(0)
  })

  it('answers 401 not_resolved for a sub never resolved', async () => {
    const res = await brokerCall(desktops.GET, { usr: { realm: 'r-default', sub: 'ghost' } })
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: 'not_resolved' })
  })
})

describe('POST /broker/v1/me/pools/{poolId}/connect', () => {
  const go = (body: any, o: Opts = {}) => brokerCall(connect.POST, { params: { poolId: 'p1' }, body, ...o })
  const running = () => guests.set(28601, { node: 'pve1', status: 'running', template: false })
  const openSessions = () => prismaTest.vdiSession.findMany({ where: { endedAt: null }, orderBy: { startedAt: 'asc' } })

  it('assigns a desktop, powers it on and answers a noVNC ticket on the broker path, audited with the actor', async () => {
    await desktop('d1', 28601, 'ready')
    guests.set(28601, { node: 'pve1', status: 'stopped', template: false })
    const res = await go({ protocol: 'novnc', start: true })
    expect(res.status).toBe(200)
    const body = await res.json()
    expectContract('ConnectResponse', body)
    const session = await prismaTest.vdiSession.findFirstOrThrow({ where: { desktopId: 'd1' } })
    expect(body.data).toEqual({
      protocol: 'novnc', sessionId: 'cs-1', vdiSessionId: session.id, wsPath: '/broker/v1/ws/console/cs-1', password: 'pw',
      expiresAt: 1796292030000, desktop: { id: 'd1', name: 'vdi-sales-1' },
    })
    expect(body.data.wsPath.startsWith('/broker/v1/ws/')).toBe(true)
    expect(session).toMatchObject({ vdiUserId: 'alice', portalId: 'portal-a', protocol: 'novnc', clientIp: '203.0.113.7', endedAt: null })
    expect(m.pveFetch).toHaveBeenCalledWith(expect.anything(), '/nodes/pve1/qemu/28601/status/start', expect.objectContaining({ method: 'POST' }))
    expect(m.openVnc).toHaveBeenCalledWith(expect.anything(), { node: 'pve1', type: 'qemu', vmid: '28601', vdiSessionId: session.id })

    const assign = await auditRows('vdi.desktop.assign')
    expect(assign).toHaveLength(1)
    expectActor(assign[0])
    expect(assign[0]).toMatchObject({ resourceType: 'vdi_desktop', resourceId: 'd1' })
    const start = await auditRows('vdi.session.start')
    expect(start).toHaveLength(1)
    expectActor(start[0])
    expect(start[0].details).toMatchObject({ sessionId: session.id, protocol: 'novnc', poolId: 'p1' })
  })

  describe('a realm detached from the portal while the connection opens', () => {
    const FP = 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
    const agent = { result: [{ name: 'eth0', 'ip-addresses': [{ 'ip-address-type': 'ipv4', 'ip-address': '10.0.20.31' }] }] }
    const isAgentRead = (path: string) => path.endsWith('/agent/network-get-interfaces')
    /** The bare refusal: no address, host key, password or ticket id in it. */
    const expectNoTicket = async (res: Response) => {
      expect(res.status).toBe(403)
      expect(await res.text()).toBe('{"error":"realm_not_served"}')
    }
    const expectEnded = async () => {
      const rows = await prismaTest.vdiSession.findMany({ where: { portalId: 'portal-a' } })
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ closeReason: 'disconnected', endedAt: expect.any(Date) })
      const ends = await auditRows('vdi.session.end')
      expect(ends).toHaveLength(1)
      expect(ends[0].details).toMatchObject({ sessionId: rows[0].id, reason: 'disconnected', by: 'admin', cause: 'realm_detached' })
      expect(await prismaTest.vdiDesktop.findUnique({ where: { id: 'd1' } })).toMatchObject({ state: 'assigned', assignedVdiUserId: 'alice' })
    }

    beforeEach(async () => {
      await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { protocols: ['novnc', 'spice', 'ssh'], desktopNetworks: ['10.0.20.0/24'] } })
      await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'alice', sshHostKey: FP })
      running()
      m.pveFetch.mockImplementation(async (_c: any, path: string) => (isAgentRead(path) ? agent : 'UPID:pve1:start'))
    })
    afterEach(() => { m.waitForTask.mockReset().mockResolvedValue(undefined) })

    it.each(['novnc', 'spice', 'ssh'])('during the VM start: %s refused, no session opened, the one of another portal kept', async (protocol) => {
      await prismaTest.vdiSession.create({ data: { id: 'other', desktopId: 'd1', vdiUserId: 'alice', portalId: 'portal-b', protocol: 'novnc' } })
      guests.set(28601, { node: 'pve1', status: 'stopped', template: false })
      m.waitForTask.mockImplementation(async () => { await detach('portal-a', 'r-default') })
      await expectNoTicket(await go({ protocol, start: true }))
      expect(m.waitForTask).toHaveBeenCalled()
      expect((await openSessions()).map(s => s.id)).toEqual(['other'])
      expect(await prismaTest.vdiSession.count()).toBe(1)
      expect(m.closeStreams).not.toHaveBeenCalled()
      expect(m.openVnc).not.toHaveBeenCalled()
      expect(m.openSpice).not.toHaveBeenCalled()
    })

    it.each([['before the detach looks for sessions', false], ['once the detach ended the session', true]])('during the address wait of a desktop just started, %s', async (_name, detachEnds) => {
      guests.set(28601, { node: 'pve1', status: 'stopped', template: false })
      m.pveFetch.mockImplementation(async (_c: any, path: string) => {
        if (!isAgentRead(path)) return 'UPID:pve1:start'
        await detach('portal-a', 'r-default')
        if (detachEnds) await endUnservedSessions('portal-a')
        return agent
      })
      await expectNoTicket(await go({ protocol: 'ssh', start: true }))
      await expectEnded()
    })

    it('just before the session is created: nothing is opened on it', async () => {
      const create = sessionState.openSessionRow
      const spy = vi.spyOn(sessionState, 'openSessionRow').mockImplementationOnce(async data => { await detach('portal-a', 'r-default'); return create(data) })
      try {
        await expectNoTicket(await go({ protocol: 'novnc', start: true }))
      } finally { spy.mockRestore() }
      expect(m.openVnc).not.toHaveBeenCalled()
      await expectEnded()
    })

    it.each(['novnc', 'spice'])('while the %s console opens: its password is not answered', async (protocol) => {
      const open = protocol === 'spice' ? m.openSpice : m.openVnc
      open.mockImplementationOnce(async () => {
        await detach('portal-a', 'r-default')
        return { sessionId: 'cs-1', wsUrl: '/x', password: 'pw', expiresAt: 1796292030000 }
      })
      await expectNoTicket(await go({ protocol, start: true }))
      expect(open).toHaveBeenCalled()
      await expectEnded()
    })
  })

  it('answers a SPICE ticket on the broker SPICE path, and audits no second assignment', async () => {
    await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'alice' })
    running()
    const before = Date.now()
    const body = await (await go({ protocol: 'spice', start: true })).json()
    expectContract('ConnectResponse', body)
    expect(body.data).toMatchObject({ protocol: 'spice', sessionId: 'sp-1', wsPath: '/broker/v1/ws/spice/sp-1', password: 'spw' })
    expect(body.data.expiresAt).toBeGreaterThanOrEqual(before + 29_000)
    expect(body.data.expiresAt).toBeLessThanOrEqual(Date.now() + 30_000)
    expect(m.pveFetch).not.toHaveBeenCalled()
    expect(await auditRows('vdi.desktop.assign')).toHaveLength(0)
  })

  it('answers a bare 404 for a pool of another tenant', async () => {
    await pool({ id: 'p2', tenantId: 'msp', name: 'msp-pool', vdcId: 'vdc-msp', templateVmid: 28700 })
    await prismaTest.vdiEntitlement.create({ data: { id: 'e2', poolId: 'p2', realmId: 'r-default', groupRef: 'cn=vdi-sales,ou=groups' } })
    const res = await brokerCall(connect.POST, { params: { poolId: 'p2' }, body: { protocol: 'novnc', start: true } })
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'not_found' })
  })

  it('answers 400 protocol_not_allowed for a protocol the pool does not offer, ssh included', async () => {
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { protocols: ['novnc'] } })
    await desktop('d1', 28601, 'ready')
    for (const protocol of ['spice', 'ssh']) {
      const res = await go({ protocol, start: true })
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ error: 'protocol_not_allowed' })
    }
    expect(m.openSpice).not.toHaveBeenCalled()
    expect(await prismaTest.vdiSession.count()).toBe(0)
  })

  it('answers 400 protocol_not_allowed to rdp, no pool offering it yet', async () => {
    await desktop('d1', 28601, 'ready')
    const res = await go({ protocol: 'rdp', start: true })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'protocol_not_allowed' })
    expect(await prismaTest.vdiSession.count()).toBe(0)
  })

  describe('ssh', () => {
    const agent = (...ips: string[]) => ({ result: [{ name: 'eth0', 'ip-addresses': ips.map(ip => ({ 'ip-address': ip, 'ip-address-type': 'ipv4' })) }] })
    beforeEach(async () => {
      await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { protocols: ['novnc', 'ssh'], sshPort: 2222, desktopNetworks: ['10.0.20.0/24'] } })
      await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'alice' })
      running()
      m.pveFetch.mockResolvedValue(agent('10.0.20.31'))
    })

    it('answers the SSH ticket with the guest agent address, the pool port and no host key before a pin', async () => {
      const before = Date.now()
      const res = await go({ protocol: 'ssh', start: true })
      expect(res.status).toBe(200)
      const body = await res.json()
      expectContract('ConnectResponse', body)
      const session = await prismaTest.vdiSession.findFirstOrThrow({ where: { desktopId: 'd1' } })
      expect(body.data).toMatchObject({ protocol: 'ssh', vdiSessionId: session.id, host: '10.0.20.31', port: 2222, hostKey: null, desktop: { id: 'd1', name: 'vdi-sales-1' } })
      expect(body.data.expiresAt).toBeGreaterThanOrEqual(before + 29_000)
      expect(body.data.expiresAt).toBeLessThanOrEqual(Date.now() + 30_000)
      expect(session).toMatchObject({ protocol: 'ssh', endedAt: null })
      expect(m.openVnc).not.toHaveBeenCalled()
      expect(m.pveFetch).toHaveBeenCalledWith(expect.anything(), '/nodes/pve1/qemu/28601/agent/network-get-interfaces', { signal: expect.any(AbortSignal) })
    })

    it('answers the pinned host key', async () => {
      await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { sshHostKey: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' } })
      const body = await (await go({ protocol: 'ssh', start: true })).json()
      expectContract('ConnectResponse', body)
      expect(body.data.hostKey).toBe('SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')
    })

    it('without a routable address: 409 desktop_unavailable and the new session ended unreachable', async () => {
      m.pveFetch.mockResolvedValue(agent('127.0.0.1'))
      const res = await go({ protocol: 'ssh', start: true })
      expect(res.status).toBe(409)
      expect(await res.json()).toEqual({ error: 'desktop_unavailable' })
      const sessions = await prismaTest.vdiSession.findMany({ where: { desktopId: 'd1' } })
      expect(sessions).toHaveLength(1)
      expect(sessions[0]).toMatchObject({ closeReason: 'unreachable', endedAt: expect.any(Date) })
    })

    describe('a desktop the request has to start', () => {
      // A fake clock: sleeping and slow reads move it, nothing really waits.
      let clock = 0
      const sleep = vi.spyOn(addressModule._impl, 'sleep')
      const now = vi.spyOn(addressModule._impl, 'now')
      beforeEach(() => {
        clock = 0
        now.mockReset().mockImplementation(() => clock)
        sleep.mockReset().mockImplementation(async (ms: number) => { clock += ms })
        guests.set(28601, { node: 'pve1', status: 'stopped', template: false })
      })
      const agentReads = () => m.pveFetch.mock.calls.filter(c => String(c[1]).endsWith('/agent/network-get-interfaces')).length

      it('polls the guest agent until it answers: the ticket on the third read', async () => {
        m.pveFetch.mockImplementation(async (_c: any, path: string) => {
          if (!path.endsWith('/agent/network-get-interfaces')) return 'UPID:pve1:start'
          if (agentReads() < 3) throw new Error('PVE 500 QEMU guest agent is not running')
          return agent('10.0.20.31')
        })
        const res = await go({ protocol: 'ssh', start: true })
        expect(res.status).toBe(200)
        expect((await res.json()).data.host).toBe('10.0.20.31')
        expect(agentReads()).toBe(3)
        expect(sleep).toHaveBeenCalledTimes(2)
        expect(sleep).toHaveBeenCalledWith(2_000, expect.anything())
      })

      it('gives up after the limit: 409 desktop_unavailable and the session ended unreachable', async () => {
        m.pveFetch.mockImplementation(async (_c: any, path: string) => {
          if (!path.endsWith('/agent/network-get-interfaces')) return 'UPID:pve1:start'
          throw new Error('PVE 500 QEMU guest agent is not running')
        })
        const res = await go({ protocol: 'ssh', start: true })
        expect(res.status).toBe(409)
        expect(await res.json()).toEqual({ error: 'desktop_unavailable' })
        expect(sleep.mock.calls.length * 2_000).toBe(24_000)
        expect(await prismaTest.vdiSession.findFirstOrThrow({ where: { desktopId: 'd1' } })).toMatchObject({ closeReason: 'unreachable' })
      })

      it('stops at the route deadline when the reads are slow: 409 and the session ended unreachable', async () => {
        // The start takes 20 s, each agent read 6 s: the 35 s deadline (under the
        // portal's 40 s) comes before the 25 s poll limit after the start would.
        m.waitForTask.mockImplementation(async () => { clock += 20_000 })
        m.pveFetch.mockImplementation(async (_c: any, path: string, init?: any) => {
          if (!path.endsWith('/agent/network-get-interfaces')) return 'UPID:pve1:start'
          expect(init?.signal).toBeInstanceOf(AbortSignal)
          clock += 6_000
          throw new Error('PVE agent timeout')
        })
        const res = await go({ protocol: 'ssh', start: true })
        expect(res.status).toBe(409)
        expect(await res.json()).toEqual({ error: 'desktop_unavailable' })
        expect(clock).toBeLessThanOrEqual(35_000)
        expect(agentReads()).toBe(2)
        expect(await prismaTest.vdiSession.findFirstOrThrow({ where: { desktopId: 'd1' } })).toMatchObject({ closeReason: 'unreachable', endedAt: expect.any(Date) })
      })

      it('a client leaving during the wait ends the session closed and stops reading', async () => {
        const ctl = new AbortController()
        m.pveFetch.mockImplementation(async (_c: any, path: string) => {
          if (!path.endsWith('/agent/network-get-interfaces')) return 'UPID:pve1:start'
          if (agentReads() === 2) ctl.abort()
          throw new Error('PVE 500 QEMU guest agent is not running')
        })
        await go({ protocol: 'ssh', start: true }, { signal: ctl.signal })
        expect(agentReads()).toBe(2)
        expect(await prismaTest.vdiSession.findFirstOrThrow({ where: { desktopId: 'd1' } })).toMatchObject({ closeReason: 'closed', endedAt: expect.any(Date) })
        expect(await openSessions()).toHaveLength(0)
      })

      it('reads once on a desktop that was already running', async () => {
        running()
        m.pveFetch.mockRejectedValue(new Error('PVE 500 QEMU guest agent is not running'))
        const res = await go({ protocol: 'ssh', start: true })
        expect(res.status).toBe(409)
        expect(agentReads()).toBe(1)
        expect(sleep).not.toHaveBeenCalled()
      })
    })

    it('a running desktop without an address: 409 desktop_unavailable and the other open session is not ended', async () => {
      const first = (await (await go({ protocol: 'novnc', start: true })).json()).data.vdiSessionId
      m.pveFetch.mockRejectedValue(new Error('PVE 500 QEMU guest agent is not running'))
      const res = await go({ protocol: 'ssh', start: true }, { portalId: 'portal-b' })
      expect(res.status).toBe(409)
      expect(await res.json()).toEqual({ error: 'desktop_unavailable' })
      expect(await prismaTest.vdiSession.findUnique({ where: { id: first } })).toMatchObject({ endedAt: null, closeReason: null })
      expect(m.closeStreams).not.toHaveBeenCalled()
      expect((await openSessions()).map(s => s.id)).toEqual([first])
    })

    it('a takeover ends the other open session replaced', async () => {
      const first = (await (await go({ protocol: 'novnc', start: true })).json()).data.vdiSessionId
      const res = await go({ protocol: 'ssh', start: true }, { portalId: 'portal-b' })
      expect(res.status).toBe(200)
      const second = (await res.json()).data.vdiSessionId
      expect(await prismaTest.vdiSession.findUnique({ where: { id: first } })).toMatchObject({ closeReason: 'replaced' })
      expect(m.closeStreams).toHaveBeenCalledWith(first, 'replaced')
      expect((await openSessions()).map(s => s.id)).toEqual([second])
    })

    describe('the networks of the pool', () => {
      const networks = (desktopNetworks: string[], id = 'p1') => prismaTest.vdiPool.update({ where: { id }, data: { desktopNetworks } })
      const expectRefused = async (res: Response, addresses: string[], nets: string[], over: { poolId?: string; desktopId?: string } = {}) => {
        expect(res.status).toBe(409)
        expect(await res.json()).toEqual({ error: 'address_not_in_pool_networks' })
        const rows = await auditRows('vdi.desktop.address_refused')
        expect(rows).toHaveLength(1)
        const desktopId = over.desktopId ?? 'd1'
        expect(rows[0]).toMatchObject({ status: 'warning', resourceType: 'vdi_desktop', resourceId: desktopId })
        const { vdiUserId: _u, portalId: _p, realmId: _r, ...details } = rows[0].details as Record<string, unknown>
        // The session this request opened, and ended: its timeline shows the refusal.
        const session = await prismaTest.vdiSession.findFirstOrThrow({ where: { desktopId, protocol: 'ssh' } })
        expect(details).toEqual({ desktopId, poolId: over.poolId ?? 'p1', sessionId: session.id, addresses, networks: nets })
        return rows[0]
      }

      it('a pool without networks: 409 pool_networks_missing before anything is assigned, started or taken over', async () => {
        await networks([])
        await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { state: 'ready', assignedVdiUserId: null } })
        guests.set(28601, { node: 'pve1', status: 'stopped', template: false })
        const open = await prismaTest.vdiSession.create({ data: { id: 'open-1', desktopId: 'd1', vdiUserId: 'alice', portalId: 'portal-b', protocol: 'novnc' } })
        const res = await go({ protocol: 'ssh', start: true })
        expect(res.status).toBe(409)
        expect(await res.json()).toEqual({ error: 'pool_networks_missing' })
        expect(await prismaTest.vdiDesktop.findUnique({ where: { id: 'd1' } })).toMatchObject({ state: 'ready', assignedVdiUserId: null })
        expect(m.pveFetch).not.toHaveBeenCalled()
        expect((await prismaTest.vdiSession.findMany()).map(s => [s.id, s.endedAt])).toEqual([[open.id, null]])
        expect(m.closeStreams).not.toHaveBeenCalled()
        expect(await prismaTest.auditLog.count()).toBe(0)
      })

      it('noVNC on a pool without networks opens as before', async () => {
        await networks([])
        expect((await go({ protocol: 'novnc', start: true })).status).toBe(200)
        expect(infrastructureHosts).not.toHaveBeenCalled()
      })

      it('hands the reported address that is inside the networks, not the first one', async () => {
        await networks(['10.42.0.224/27'])
        m.pveFetch.mockResolvedValue(agent('192.168.1.5', '10.42.0.230'))
        const res = await go({ protocol: 'ssh', start: true })
        expect(res.status).toBe(200)
        expect((await res.json()).data.host).toBe('10.42.0.230')
        expect(await auditRows('vdi.desktop.address_refused')).toHaveLength(0)
      })

      it('an address outside, on a running desktop: 409, audited as a warning, and the other open session is not ended', async () => {
        const first = (await (await go({ protocol: 'novnc', start: true })).json()).data.vdiSessionId
        m.pveFetch.mockResolvedValue(agent('192.168.1.5', '127.0.0.1'))
        const res = await go({ protocol: 'ssh', start: true })
        expectActor(await expectRefused(res, ['192.168.1.5'], ['10.0.20.0/24']))
        expect(m.closeStreams).not.toHaveBeenCalled()
        expect((await openSessions()).map(s => s.id)).toEqual([first])
        expect(await prismaTest.vdiSession.findFirstOrThrow({ where: { protocol: 'ssh' } })).toMatchObject({ closeReason: 'unreachable', endedAt: expect.any(Date) })
      })

      it('an address outside, on a desktop just started: 409 after the wait and the session ended unreachable', async () => {
        let clock = 0
        const now = vi.spyOn(addressModule._impl, 'now').mockImplementation(() => clock)
        const sleep = vi.spyOn(addressModule._impl, 'sleep').mockImplementation(async (ms: number) => { clock += ms })
        guests.set(28601, { node: 'pve1', status: 'stopped', template: false })
        m.pveFetch.mockImplementation(async (_c: any, path: string) => (path.endsWith('/agent/network-get-interfaces') ? agent('192.168.1.5') : 'UPID:pve1:start'))
        const res = await go({ protocol: 'ssh', start: true })
        expect(clock).toBe(24_000)
        now.mockRestore()
        sleep.mockRestore()
        await expectRefused(res, ['192.168.1.5'], ['10.0.20.0/24'])
        expect(await openSessions()).toHaveLength(0)
        expect(await prismaTest.vdiSession.findFirstOrThrow({ where: { desktopId: 'd1' } })).toMatchObject({ closeReason: 'unreachable' })
      })

      describe('a desktop the inventory wrongly shows stopped', () => {
        let clock = 0
        let first: string
        beforeEach(async () => {
          first = (await prismaTest.vdiSession.create({ data: { id: 'bob-on-d1', desktopId: 'd1', vdiUserId: 'bob', portalId: 'portal-b', protocol: 'novnc' } })).id
          clock = 0
          vi.spyOn(addressModule._impl, 'now').mockImplementation(() => clock)
          vi.spyOn(addressModule._impl, 'sleep').mockImplementation(async (ms: number) => { clock += ms })
          guests.set(28601, { node: 'pve1', status: 'stopped', template: false })
        })
        afterEach(() => {
          vi.mocked(addressModule._impl.now).mockRestore()
          vi.mocked(addressModule._impl.sleep).mockRestore()
        })
        const alreadyRunning = (...ips: string[]) => m.pveFetch.mockImplementation(async (_c: any, path: string) => {
          if (path.endsWith('/agent/network-get-interfaces')) return agent(...ips)
          throw new Error('PVE 500 VM 28601 already running')
        })

        it('refused address: waits as after a start, then 409, and the other open session is not ended', async () => {
          alreadyRunning('192.168.1.5')
          const res = await go({ protocol: 'ssh', start: true })
          expect(clock).toBe(24_000)
          await expectRefused(res, ['192.168.1.5'], ['10.0.20.0/24'])
          expect((await openSessions()).map(s => s.id)).toEqual([first])
          expect(m.closeStreams).not.toHaveBeenCalled()
        })

        it('good address: the ticket, and the other session is ended replaced', async () => {
          alreadyRunning('10.0.20.31')
          const res = await go({ protocol: 'ssh', start: true })
          expect(res.status).toBe(200)
          expect((await res.json()).data.host).toBe('10.0.20.31')
          expect(await prismaTest.vdiSession.findUnique({ where: { id: first } })).toMatchObject({ closeReason: 'replaced' })
          expect(m.closeStreams).toHaveBeenCalledWith(first, 'replaced')
        })
      })

      it('refuses the SSH address set for a node, with or without its management address', async () => {
        infra.infrastructureHosts = readInfrastructureHosts
        const { resolve } = infra
        infra.resolve = async () => []
        await prismaTest.managedHost.create({ data: { id: 'mh-ssh', node: 'pve-ssh', sshAddress: '10.42.0.111' } })
        await prismaTest.managedHost.create({ data: { id: 'mh-both', node: 'pve-both', ip: '10.42.0.103', sshAddress: '10.42.0.113' } })
        try {
          await networks(['10.42.0.0/24'])
          m.pveFetch.mockResolvedValue(agent('10.42.0.111', '10.42.0.103', '10.42.0.113'))
          await expectRefused(await go({ protocol: 'ssh', start: true }), ['10.42.0.111', '10.42.0.103', '10.42.0.113'], ['10.42.0.0/24'])
        } finally {
          await prismaTest.managedHost.deleteMany({ where: { id: { in: ['mh-ssh', 'mh-both'] } } })
          infra.infrastructureHosts = infrastructureHosts
          infra.resolve = resolve
        }
      })

      describe('a tenant with its own clusters', () => {
        const { resolve } = infra
        const connection = (id: string, tenantId: string, baseUrl: string, hosts?: object) =>
          prismaTest.connection.create({ data: { id, tenantId, name: id, type: 'pve', baseUrl, apiTokenEnc: 'x', ...(hosts ? { hosts: { create: hosts } } : {}) } as any })
        beforeEach(async () => {
          infra.infrastructureHosts = readInfrastructureHosts
          infra.resolve = async name => (name === 'pve' ? ['10.42.0.101'] : [])
          for (const id of ['evil', 'own']) {
            await prismaTest.tenant.upsert({ where: { id }, update: {}, create: { id, name: id, slug: id, operatingModel: 'msp', createdAt: new Date(), updatedAt: new Date() } as any })
          }
          await networks(['10.42.0.0/24'])
        })
        afterEach(async () => {
          infra.infrastructureHosts = infrastructureHosts
          infra.resolve = resolve
          await prismaTest.managedHost.deleteMany({ where: { connectionId: { in: ['c-evil', 'c-own'] } } })
          await prismaTest.connection.deleteMany({ where: { id: { in: ['c-evil', 'c-own'] } } })
        })
        const ownPool = async () => {
          await prismaTest.vdiRealm.create({ data: { id: 'r-own', tenantId: 'own', kind: 'ldap', name: 'own', portals: { create: { portalId: 'portal-a' } } } })
          await prismaTest.vdiUser.create({ data: { id: 'ownuser', realmId: 'r-own', tenantId: 'own', subject: 'ownuser', email: 'ownuser@x.test' } })
          await pool({ id: 'p2', tenantId: 'own', name: 'own-pool', vdcId: null, templateVmid: 28700, protocols: ['ssh'], desktopNetworks: ['10.42.0.0/24'] })
          await prismaTest.vdiEntitlement.create({ data: { id: 'e2', poolId: 'p2', vdiUserId: 'ownuser' } })
          await desktop('d2', 28602, 'assigned', { poolId: 'p2', assignedVdiUserId: 'ownuser' })
          guests.set(28602, { node: 'pve1', status: 'running', template: false })
        }
        const goOwn = () => go({ protocol: 'ssh', start: true }, { params: { poolId: 'p2' }, usr: { realm: 'r-own', sub: 'ownuser' } })

        it('cannot refuse the desktops of the others by registering their address as its own Proxmox', async () => {
          await ownPool()
          // The row of a node may say `default` whatever the tenant of its connection.
          await connection('c-evil', 'evil', 'https://10.42.0.230:8006', { tenantId: 'default', node: 'pve1', ip: '10.42.0.231', sshAddress: '10.42.0.232' })
          for (const address of ['10.42.0.230', '10.42.0.231', '10.42.0.232']) {
            m.pveFetch.mockResolvedValue(agent(address))
            for (const res of [await go({ protocol: 'ssh', start: true }), await goOwn()]) {
              expect(res.status, address).toBe(200)
              expect((await res.json()).data.host).toBe(address)
            }
          }
        })

        it('is still refused its own nodes, and those of the provider', async () => {
          await ownPool()
          await connection('c-own', 'own', 'https://10.42.0.240:8006', { tenantId: 'default', node: 'pve1', ip: '10.42.0.241' })
          m.pveFetch.mockResolvedValue(agent('10.42.0.101', '10.42.0.240', '10.42.0.241'))
          await expectRefused(await goOwn(), ['10.42.0.101', '10.42.0.240', '10.42.0.241'], ['10.42.0.0/24'], { poolId: 'p2', desktopId: 'd2' })
        })
      })

      it('refuses the address of a node in its IPv4-mapped form, inside the networks', async () => {
        await networks(['10.42.0.0/24'])
        m.pveFetch.mockResolvedValue(agent('::ffff:10.42.0.101'))
        await expectRefused(await go({ protocol: 'ssh', start: true }), ['10.42.0.101'], ['10.42.0.0/24'])
      })

      it('refuses when the addresses of the infrastructure cannot be read', async () => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => {})
        infrastructureHosts.mockRejectedValue(new Error('db down'))
        await expectRefused(await go({ protocol: 'ssh', start: true }), ['10.0.20.31'], ['10.0.20.0/24'])
        log.mockRestore()
      })

      it('a client leaving before its address could be checked: the session ended closed, no refusal audited', async () => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => {})
        const ctl = new AbortController()
        infrastructureHosts.mockImplementation(() => { ctl.abort(); return new Promise(() => {}) })
        const res = await go({ protocol: 'ssh', start: true }, { signal: ctl.signal })
        expect(await res.json()).toEqual({ error: 'desktop_unavailable' })
        expect(await prismaTest.vdiSession.findFirstOrThrow({ where: { desktopId: 'd1' } })).toMatchObject({ closeReason: 'closed' })
        expect(await auditRows('vdi.desktop.address_refused')).toHaveLength(0)
        expect(log).not.toHaveBeenCalled()
        log.mockRestore()
      })

      it.each([['a vDC pool', 'vdc-msp'], ["a pool on the tenant's own cluster", null]])('refuses the address of a provider node on %s, without saying why', async (_name, vdcId) => {
        await pool({ id: 'p2', tenantId: 'msp', name: 'msp-pool', vdcId, templateVmid: 28700, protocols: ['ssh'], desktopNetworks: ['10.42.0.0/24'] })
        await prismaTest.vdiEntitlement.create({ data: { id: 'e2', poolId: 'p2', vdiUserId: 'mspuser' } })
        await desktop('d2', 28602, 'assigned', { poolId: 'p2', assignedVdiUserId: 'mspuser' })
        guests.set(28602, { node: 'pve1', status: 'running', template: false })
        m.pveFetch.mockResolvedValue(agent('10.42.0.101'))
        const res = await go({ protocol: 'ssh', start: true }, { params: { poolId: 'p2' }, usr: { realm: 'r-msp', sub: 'mspuser' } })
        const row = await expectRefused(res, ['10.42.0.101'], ['10.42.0.0/24'], { poolId: 'p2', desktopId: 'd2' })
        expect(row.tenantId).toBe('msp')
        expect(row.errorMessage).toBeNull()
      })
    })
  })

  it('answers 400 invalid_input for a malformed body or replaces', async () => {
    await desktop('d1', 28601, 'ready')
    for (const body of [{ protocol: 'vnc', start: true }, { protocol: 'novnc', start: 'yes' }, { protocol: 'novnc', start: true, replaces: 'bad id/..' }, { protocol: 'novnc', start: true, x: 1 }]) {
      const res = await go(body)
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ error: 'invalid_input' })
    }
  })

  it('answers 502 desktop_start_failed, with a log line, when PVE cannot start the desktop', async () => {
    await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'alice' })
    guests.set(28601, { node: 'pve1', status: 'stopped', template: false })
    m.pveFetch.mockRejectedValue(new Error('PVE 500 /nodes/pve1/qemu/28601/status/start: no space left'))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await go({ protocol: 'novnc', start: true })
    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({ error: 'desktop_start_failed' })
    expect(log).toHaveBeenCalledWith('[vdi] start of desktop d1 (VMID 28601) failed: PVE 500 /nodes/pve1/qemu/28601/status/start: no space left')
    expect(await prismaTest.vdiSession.count()).toBe(0)
    log.mockRestore()
  })

  it('records the desktop as running in the inventory cache once connect started it', async () => {
    await desktop('d1', 28601, 'ready')
    guests.set(28601, { node: 'pve1', status: 'stopped', template: false })
    expect((await go({ protocol: 'novnc', start: true })).status).toBe(200)
    expect(m.setStatus).toHaveBeenCalledTimes(1)
    expect(m.setStatus).toHaveBeenCalledWith('c1', 'qemu', 28601, 'running')
  })

  it('answers 409 desktop_off to a console reconnecting (start: false) on a desktop that is off', async () => {
    await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'alice' })
    guests.set(28601, { node: 'pve1', status: 'stopped', template: false })
    const res = await go({ protocol: 'novnc', start: false })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'desktop_off' })
    expect(m.pveFetch).not.toHaveBeenCalled()
    expect(await prismaTest.vdiSession.count()).toBe(0)
  })

  it('closes the VDI session when the console cannot open', async () => {
    await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'alice' })
    running()
    m.openVnc.mockRejectedValue(new Error('vncproxy failed'))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await go({ protocol: 'novnc', start: true })
    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({ error: 'console_unavailable' })
    expect(log).toHaveBeenCalledWith('[vdi] novnc console of desktop d1 (VMID 28601) could not open: vncproxy failed')
    log.mockRestore()
    expect(await prismaTest.vdiSession.findFirst()).toMatchObject({ closeReason: 'upstream_error', endedAt: expect.any(Date) })
  })

  describe('one console per desktop', () => {
    beforeEach(async () => {
      await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'alice' })
      running()
    })

    it('a second connect (another portal) ends the first session replaced and closes its streams before opening', async () => {
      const first = (await (await go({ protocol: 'novnc', start: true })).json()).data.vdiSessionId
      const create = vi.spyOn(sessionState, 'openSessionRow')
      const res = await go({ protocol: 'spice', start: true }, { portalId: 'portal-b', ip: '198.51.100.24' })
      expect(res.status).toBe(200)
      const second = (await res.json()).data.vdiSessionId
      expect(await prismaTest.vdiSession.findUnique({ where: { id: first } })).toMatchObject({ closeReason: 'replaced', endedAt: expect.any(Date) })
      expect(m.closeStreams).toHaveBeenCalledWith(first, 'replaced')
      expect(m.closeStreams.mock.invocationCallOrder[0]).toBeLessThan(create.mock.invocationCallOrder[0])
      expect((await openSessions()).map(s => s.id)).toEqual([second])
      const ends = await auditRows('vdi.session.end')
      expect(ends).toHaveLength(1)
      expectActor(ends[0], { portalId: 'portal-b', ip: '198.51.100.24' })
      expect(ends[0].details).toMatchObject({ sessionId: first, reason: 'replaced' })
      create.mockRestore()
    })

    it('takeover: false while another session is open: 409 session_elsewhere, nothing closed, opened or started', async () => {
      const first = (await (await go({ protocol: 'novnc', start: true })).json()).data.vdiSessionId
      guests.set(28601, { node: 'pve1', status: 'stopped', template: false })
      m.pveFetch.mockClear()
      const res = await go({ protocol: 'novnc', start: true, takeover: false }, { portalId: 'portal-b' })
      expect(res.status).toBe(409)
      expect(await res.json()).toEqual({ error: 'session_elsewhere' })
      expect((await openSessions()).map(s => s.id)).toEqual([first])
      expect(await prismaTest.vdiSession.count()).toBe(1)
      expect(m.closeStreams).not.toHaveBeenCalled()
      expect(m.pveFetch).not.toHaveBeenCalled()
    })

    it('takeover: false without another open session answers a ticket', async () => {
      const res = await go({ protocol: 'novnc', start: false, takeover: false })
      expect(res.status).toBe(200)
      expect(await openSessions()).toHaveLength(1)
    })

    it('takeover absent means true', async () => {
      const first = (await (await go({ protocol: 'novnc', start: true })).json()).data.vdiSessionId
      expect((await go({ protocol: 'novnc', start: true })).status).toBe(200)
      expect(await prismaTest.vdiSession.findUnique({ where: { id: first } })).toMatchObject({ closeReason: 'replaced' })
    })

    it('takeover: false with replaces = the own open session of this desktop: that one is replaced, new ticket', async () => {
      const held = (await (await go({ protocol: 'novnc', start: true })).json()).data.vdiSessionId
      const res = await go({ protocol: 'novnc', start: false, takeover: false, replaces: held })
      expect(res.status).toBe(200)
      expect(await prismaTest.vdiSession.findUnique({ where: { id: held } })).toMatchObject({ closeReason: 'replaced' })
      expect(m.closeStreams).toHaveBeenCalledWith(held, 'replaced')
      expect(await openSessions()).toHaveLength(1)
    })

    it('takeover: false with replaces and yet another open session of the desktop: 409, nothing closed', async () => {
      const held = (await (await go({ protocol: 'novnc', start: true })).json()).data.vdiSessionId
      const other = await prismaTest.vdiSession.create({ data: { id: 'other-device', desktopId: 'd1', vdiUserId: 'alice', portalId: 'portal-b', protocol: 'spice' } })
      const res = await go({ protocol: 'novnc', start: false, takeover: false, replaces: held })
      expect(res.status).toBe(409)
      expect(await res.json()).toEqual({ error: 'session_elsewhere' })
      expect((await openSessions()).map(s => s.id).sort()).toEqual([held, other.id].sort())
      expect(m.closeStreams).not.toHaveBeenCalled()
    })

    it('takeover: false with replaces naming another VdiUser\'s open session of the same desktop: 409, that session stays open', async () => {
      // Left over from before an admin reassigned the desktop: never the caller's to close.
      const bobs = await prismaTest.vdiSession.create({ data: { id: 'bob-on-d1', desktopId: 'd1', vdiUserId: 'bob', portalId: 'portal-b', protocol: 'novnc' } })
      const res = await go({ protocol: 'novnc', start: false, takeover: false, replaces: bobs.id })
      expect(res.status).toBe(409)
      expect(await res.json()).toEqual({ error: 'session_elsewhere' })
      expect(await prismaTest.vdiSession.findUnique({ where: { id: bobs.id } })).toMatchObject({ endedAt: null, closeReason: null })
      expect(m.closeStreams).not.toHaveBeenCalled()
      expect(await prismaTest.vdiSession.count()).toBe(1)
    })

    it('takeover: true with replaces naming another VdiUser\'s open session of the same desktop: same as without replaces (that session replaced like any other)', async () => {
      const bobs = await prismaTest.vdiSession.create({ data: { id: 'bob-on-d1', desktopId: 'd1', vdiUserId: 'bob', portalId: 'portal-b', protocol: 'novnc' } })
      const res = await go({ protocol: 'novnc', start: true, replaces: bobs.id })
      expect(res.status).toBe(200)
      const body = await res.json()
      expectContract('ConnectResponse', body)
      expect(Object.keys(body.data).sort()).toEqual(['desktop', 'expiresAt', 'password', 'protocol', 'sessionId', 'vdiSessionId', 'wsPath'])
      expect(await prismaTest.vdiSession.findUnique({ where: { id: bobs.id } })).toMatchObject({ closeReason: 'replaced', endedAt: expect.any(Date) })
      expect(m.closeStreams).toHaveBeenCalledWith(bobs.id, 'replaced')
      expect((await openSessions()).map(s => s.id)).toEqual([body.data.vdiSessionId])
    })

    it('ignores replaces naming an open session of another VdiUser on another desktop', async () => {
      await desktop('d2', 28602, 'assigned', { assignedVdiUserId: 'bob' })
      const bobs = await prismaTest.vdiSession.create({ data: { id: 'bob-session', desktopId: 'd2', vdiUserId: 'bob', portalId: 'portal-b', protocol: 'novnc' } })
      const res = await go({ protocol: 'novnc', start: true, replaces: bobs.id })
      expect(res.status).toBe(200)
      const body = await res.json()
      expectContract('ConnectResponse', body)
      expect(Object.keys(body.data).sort()).toEqual(['desktop', 'expiresAt', 'password', 'protocol', 'sessionId', 'vdiSessionId', 'wsPath'])
      expect((await prismaTest.vdiSession.findUnique({ where: { id: bobs.id } }))?.endedAt).toBeNull()
      expect(m.closeStreams).not.toHaveBeenCalledWith(bobs.id, expect.anything())
    })

    it('ignores replaces naming an open session of the same VdiUser on another desktop', async () => {
      await pool({ id: 'p2', name: 'dev', templateVmid: 28600, namePattern: 'vdi-dev-{n}' })
      await prismaTest.vdiEntitlement.create({ data: { id: 'e2', poolId: 'p2', vdiUserId: 'alice' } })
      await prismaTest.vdiDesktop.create({ data: { id: 'd9', poolId: 'p2', vmid: 28609, node: 'pve1', name: 'vdi-dev-1', state: 'in_use', assignedVdiUserId: 'alice' } })
      const elsewhere = await prismaTest.vdiSession.create({ data: { id: 'dev-session', desktopId: 'd9', vdiUserId: 'alice', portalId: 'portal-a', protocol: 'novnc' } })
      const res = await go({ protocol: 'novnc', start: false, takeover: false, replaces: elsewhere.id })
      expect(res.status).toBe(200)
      expect((await prismaTest.vdiSession.findUnique({ where: { id: elsewhere.id } }))?.endedAt).toBeNull()
      expect(m.closeStreams).not.toHaveBeenCalled()
    })
  })
})

describe('POST /broker/v1/me/desktops/{desktopId}/power', () => {
  const act = (desktopId: string, body: any) => brokerCall(power.POST, { params: { desktopId }, body })

  it('reboots the own desktop of the caller, audited with the actor', async () => {
    await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'alice' })
    guests.set(28601, { node: 'pve1', status: 'running', template: false })
    m.pveFetch.mockResolvedValue('UPID:pve1:reboot')
    const res = await act('d1', { action: 'reboot' })
    expect(res.status).toBe(200)
    const body = await res.json()
    expectContract('PowerResponse', body)
    expect(body.data).toEqual({ action: 'reboot', upid: 'UPID:pve1:reboot' })
    expect(m.pveFetch).toHaveBeenCalledWith(expect.anything(), '/nodes/pve1/qemu/28601/status/reboot', expect.objectContaining({ method: 'POST' }))
    const [row] = await auditRows('vdi.desktop.power')
    expectActor(row)
    expect(row).toMatchObject({ resourceType: 'vdi_desktop', resourceId: 'd1', resourceName: 'vdi-sales-1' })
    expect(row.details).toMatchObject({ action: 'reboot', upid: 'UPID:pve1:reboot', vmid: 28601 })
  })

  it('resets a running desktop through PVE status/reset, audited like a reboot', async () => {
    await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'alice' })
    guests.set(28601, { node: 'pve1', status: 'running', template: false })
    m.pveFetch.mockResolvedValue('UPID:pve1:reset')
    const res = await act('d1', { action: 'reset' })
    expect(res.status).toBe(200)
    const body = await res.json()
    expectContract('PowerResponse', body)
    expect(body.data).toEqual({ action: 'reset', upid: 'UPID:pve1:reset' })
    expect(m.pveFetch).toHaveBeenCalledTimes(1)
    expect(m.pveFetch).toHaveBeenCalledWith(expect.anything(), '/nodes/pve1/qemu/28601/status/reset', expect.objectContaining({ method: 'POST' }))
    const [row] = await auditRows('vdi.desktop.power')
    expectActor(row)
    expect(row.details).toMatchObject({ action: 'reset', upid: 'UPID:pve1:reset', vmid: 28601 })
  })

  it('answers 409 desktop_off to a reset of a stopped desktop, without calling PVE or auditing', async () => {
    await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'alice' })
    guests.set(28601, { node: 'pve1', status: 'stopped', template: false })
    const res = await act('d1', { action: 'reset' })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'desktop_off' })
    expect(m.pveFetch).not.toHaveBeenCalled()
    expect(m.setStatus).not.toHaveBeenCalled()
    expect(await auditRows('vdi.desktop.power')).toHaveLength(0)
  })

  it('answers 409 desktop_off when PVE says the guest is not running', async () => {
    await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'alice' })
    m.pveFetch.mockRejectedValue(new Error('VM 28601 not running'))
    const res = await act('d1', { action: 'reset' })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'desktop_off' })
  })

  it('shows the desktop running on the next read after a start, for that one guest', async () => {
    await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'alice' })
    guests.set(28601, { node: 'pve1', status: 'stopped', template: false })
    expect((await (await brokerCall(desktops.GET)).json()).data[0].desktop.power).toBe('stopped')
    expect((await act('d1', { action: 'start' })).status).toBe(200)
    expect(m.setStatus).toHaveBeenCalledTimes(1)
    expect(m.setStatus).toHaveBeenCalledWith('c1', 'qemu', 28601, 'running')
    expect((await (await brokerCall(desktops.GET)).json()).data[0].desktop.power).toBe('running')
  })

  it('leaves the cache alone when PVE refuses the power action', async () => {
    await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'alice' })
    m.pveFetch.mockRejectedValue(new Error('PVE 500: locked'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await act('d1', { action: 'start' })).status).toBe(502)
    expect(m.setStatus).not.toHaveBeenCalled()
  })

  it('answers 502 power_failed, with a log line, when PVE refuses', async () => {
    await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'alice' })
    m.pveFetch.mockRejectedValue(new Error('PVE 500 /nodes/pve1/qemu/28601/status/start: locked'))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await act('d1', { action: 'start' })
    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({ error: 'power_failed' })
    expect(log).toHaveBeenCalledWith('[vdi] start of desktop d1 (VMID 28601) failed: PVE 500 /nodes/pve1/qemu/28601/status/start: locked')
    expect(await auditRows('vdi.desktop.power')).toHaveLength(0)
    log.mockRestore()
  })

  describe('logoff', () => {
    const openSession = (id: string, over: Record<string, unknown> = {}) =>
      prismaTest.vdiSession.create({ data: { id, desktopId: 'd1', vdiUserId: 'alice', portalId: 'portal-a', protocol: 'spice', startedAt: new Date('2026-12-01T10:00:00Z'), clientIp: '198.51.100.24', ...over } as any })
    beforeEach(async () => {
      await desktop('d1', 28601, 'in_use', { assignedVdiUserId: 'alice' })
      guests.set(28601, { node: 'pve1', status: 'running', template: false })
    })

    it('signs the Windows user out, ends every open session of the desktop, keeps it assigned, audited', async () => {
      await openSession('s1')
      await openSession('s2', { protocol: 'novnc', portalId: 'portal-b' })
      await openSession('s-old', { endedAt: new Date(), closeReason: 'closed' })
      m.logoff.mockResolvedValue(2)
      const res = await act('d1', { action: 'logoff' })
      expect(res.status).toBe(200)
      const body = await res.json()
      expectContract('PowerResponse', body)
      expect(body.data).toEqual({ action: 'logoff', upid: null })
      expect(m.logoff).toHaveBeenCalledTimes(1)
      expect(m.logoff.mock.calls[0][0]).toMatchObject({ node: 'pve1', vmid: 28601 })
      for (const id of ['s1', 's2']) expect(await prismaTest.vdiSession.findUnique({ where: { id } })).toMatchObject({ closeReason: 'logged_off', endedAt: expect.any(Date) })
      expect((await prismaTest.vdiSession.findUnique({ where: { id: 's-old' } }))?.closeReason).toBe('closed')
      expect(m.closeStreams).toHaveBeenCalledTimes(2)
      expect(m.closeStreams).toHaveBeenCalledWith('s1', 'logged_off')
      expect(m.closeStreams).toHaveBeenCalledWith('s2', 'logged_off')
      expect((await prismaTest.vdiDesktop.findUnique({ where: { id: 'd1' } }))).toMatchObject({ state: 'assigned', assignedVdiUserId: 'alice' })
      expect(m.pveFetch).not.toHaveBeenCalled()
      expect(m.setStatus).not.toHaveBeenCalled()
      const rows = await auditRows('vdi.desktop.power')
      expect(rows).toHaveLength(1)
      expectActor(rows[0])
      expect(rows[0].details).toMatchObject({ action: 'logoff', loggedOff: 2, vmid: 28601 })
    })

    it('succeeds with nobody signed in (count 0), no session to end', async () => {
      m.logoff.mockResolvedValue(0)
      const res = await act('d1', { action: 'logoff' })
      expect(res.status).toBe(200)
      expect(m.closeStreams).not.toHaveBeenCalled()
      expect((await auditRows('vdi.desktop.power'))[0].details).toMatchObject({ action: 'logoff', loggedOff: 0 })
    })

    it('answers 409 logoff_unsupported on a desktop that is not Windows, without calling the agent', async () => {
      m.os.mockResolvedValue({ type: 'linux', name: 'Linux' })
      const res = await act('d1', { action: 'logoff' })
      expect(res.status).toBe(409)
      expect(await res.json()).toEqual({ error: 'logoff_unsupported' })
      expect(m.logoff).not.toHaveBeenCalled()
    })

    it('answers 409 desktop_off on a stopped desktop, without calling the agent', async () => {
      guests.set(28601, { node: 'pve1', status: 'stopped', template: false })
      const res = await act('d1', { action: 'logoff' })
      expect(res.status).toBe(409)
      expect(await res.json()).toEqual({ error: 'desktop_off' })
      expect(m.logoff).not.toHaveBeenCalled()
    })

    it('answers 409 agent_unavailable and leaves the sessions open when the guest agent does not answer', async () => {
      const { LogoffAgentUnavailable } = await import('@/lib/vdi/logoff')
      await openSession('s1')
      m.logoff.mockRejectedValue(new LogoffAgentUnavailable('QEMU guest agent is not running'))
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      const res = await act('d1', { action: 'logoff' })
      log.mockRestore()
      expect(res.status).toBe(409)
      expect(await res.json()).toEqual({ error: 'agent_unavailable' })
      expect((await prismaTest.vdiSession.findUnique({ where: { id: 's1' } }))?.endedAt).toBeNull()
      expect(m.closeStreams).not.toHaveBeenCalled()
      expect(await auditRows('vdi.desktop.power')).toHaveLength(0)
    })

    it('answers 409 agent_unavailable and leaves the sessions open when the 35 s deadline passes', async () => {
      await openSession('s1')
      const realTimeout = AbortSignal.timeout.bind(AbortSignal)
      const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => ms === 35_000 ? AbortSignal.abort() : realTimeout(ms))
      m.logoff.mockImplementation((_t: unknown, signal: AbortSignal) => new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true })
      }))
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      const res = await act('d1', { action: 'logoff' })
      log.mockRestore()
      timeout.mockRestore()
      expect(res.status).toBe(409)
      expect(await res.json()).toEqual({ error: 'agent_unavailable' })
      expect((await prismaTest.vdiSession.findUnique({ where: { id: 's1' } }))?.endedAt).toBeNull()
      expect(m.closeStreams).not.toHaveBeenCalled()
      expect(await auditRows('vdi.desktop.power')).toHaveLength(0)
    })

    it('answers 502 power_failed and leaves the sessions open when the command fails', async () => {
      await openSession('s1')
      m.logoff.mockRejectedValue(new Error('logoff script exited 1: boom'))
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      const res = await act('d1', { action: 'logoff' })
      log.mockRestore()
      expect(res.status).toBe(502)
      expect(await res.json()).toEqual({ error: 'power_failed' })
      expect((await prismaTest.vdiSession.findUnique({ where: { id: 's1' } }))?.endedAt).toBeNull()
      expect(m.closeStreams).not.toHaveBeenCalled()
      expect(await auditRows('vdi.desktop.power')).toHaveLength(0)
    })

    it('goes through the power rate limit (7th action in a minute is 429)', async () => {
      for (let i = 0; i < 6; i++) expect((await act('d1', { action: 'logoff' })).status).toBe(200)
      expect((await act('d1', { action: 'logoff' })).status).toBe(429)
    })
  })

  it('starts a stopped desktop asked to reboot', async () => {
    await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'alice' })
    m.pveFetch.mockRejectedValueOnce(new Error('VM 28601 not running')).mockResolvedValueOnce('UPID:start')
    expect((await (await act('d1', { action: 'reboot' })).json()).data.action).toBe('start')
  })

  it('answers a bare 404 for the desktop of someone else and 400 invalid_input for an unknown action', async () => {
    await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'bob' })
    await desktop('d2', 28602, 'assigned', { assignedVdiUserId: 'alice' })
    const res = await act('d1', { action: 'start' })
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'not_found' })
    const bad = await act('d2', { action: 'stop' })
    expect(bad.status).toBe(400)
    expect(await bad.json()).toEqual({ error: 'invalid_input' })
    expect(m.pveFetch).not.toHaveBeenCalled()
  })
})

describe('GET /broker/v1/me/desktops/{desktopId}/screenshot', () => {
  const shot = (desktopId = 'd1') => brokerCall(screenshot.GET, { params: { desktopId } })
  beforeEach(async () => {
    await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'alice' })
    guests.set(28601, { node: 'pve3', status: 'running', template: false })
  })

  it('serves the JPEG of the own desktop, without the node it moved to', async () => {
    m.capture.mockResolvedValue({ kind: 'jpeg', jpeg: Buffer.from([0xff, 0xd8]), headers: { 'X-Screenshot-Moved-To': 'pve2' } })
    const res = await shot()
    expect(res.headers.get('content-type')).toBe('image/jpeg')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('x-screenshot-moved-to')).toBeNull()
    expect(m.capture.mock.calls[0][0]).toMatchObject({ connectionId: 'c1', node: 'pve3', vmid: '28601' })
  })

  it('captures nothing while a session is open on the desktop (in_session)', async () => {
    await prismaTest.vdiSession.create({ data: { id: 's1', desktopId: 'd1', vdiUserId: 'alice', portalId: 'portal-a', protocol: 'novnc' } })
    const body = await (await shot()).json()
    expect(body).toEqual({ data: null, reason: 'in_session' })
    expectContract('ScreenshotUnavailable', body)
    expect(m.capture).not.toHaveBeenCalled()
  })

  it('captures nothing on a desktop that is off', async () => {
    guests.set(28601, { node: 'pve1', status: 'stopped', template: false })
    expect(await (await shot()).json()).toEqual({ data: null, reason: 'stopped' })
    expect(m.capture).not.toHaveBeenCalled()
  })

  it('never sends movedTo, and maps an unknown reason to error', async () => {
    m.capture.mockResolvedValue({ kind: 'json', body: { data: null, reason: 'decode_failed', movedTo: 'pve2' } })
    const body = await (await shot()).json()
    expect(body).toEqual({ data: null, reason: 'decode_failed' })
    expectContract('ScreenshotUnavailable', body)
    _resetRateLimits()
    _resetPreviewBudget()
    m.capture.mockResolvedValue({ kind: 'json', body: { data: null, reason: 'something_new' } })
    expect(await (await shot()).json()).toEqual({ data: null, reason: 'error' })
  })

  it('answers a bare 404 for the desktop of someone else', async () => {
    await desktop('d2', 28602, 'assigned', { assignedVdiUserId: 'bob' })
    const res = await shot('d2')
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'not_found' })
    expect(m.capture).not.toHaveBeenCalled()
  })

  it('does not let another VdiUser use up the owner bucket of a desktop id it learned', async () => {
    m.capture.mockResolvedValue({ kind: 'jpeg', jpeg: Buffer.from([0xff, 0xd8]) })
    const bob = { usr: { realm: 'r-default', sub: 'bob' } }
    for (let i = 0; i < 3; i++) {
      const res = await brokerCall(screenshot.GET, { params: { desktopId: 'd1' }, ...bob })
      expect(res.status).toBe(404)
      expect(await res.json()).toEqual({ error: 'not_found' })
    }
    expect((await shot()).headers.get('content-type')).toBe('image/jpeg')
  })

  it('refuses a 2nd capture of the same desktop within 10 s with Retry-After, then serves it again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      m.capture.mockResolvedValue({ kind: 'jpeg', jpeg: Buffer.from([0xff, 0xd8]) })
      expect((await shot()).status).toBe(200)
      const res = await shot()
      expect(res.status).toBe(429)
      expect(await res.json()).toEqual({ error: 'rate_limited' })
      expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0)
      vi.advanceTimersByTime(10_000)
      expect((await shot()).status).toBe(200)
    } finally {
      vi.useRealTimers()
    }
  })

  describe('node budget', () => {
    beforeEach(async () => {
      await desktop('d2', 28602, 'assigned', { assignedVdiUserId: 'alice' })
      await desktop('d3', 28603, 'assigned', { assignedVdiUserId: 'alice' })
      guests.set(28602, { node: 'pve3', status: 'running', template: false })
      guests.set(28603, { node: 'pve4', status: 'running', template: false })
    })

    it('runs one capture on a node at a time: the simultaneous one is busy with Retry-After', async () => {
      let done: (v: any) => void = () => {}
      m.capture.mockImplementationOnce(() => new Promise(r => { done = r }))
      const first = shot('d1')
      await vi.waitFor(() => expect(m.capture).toHaveBeenCalledTimes(1))
      const res = await shot('d2')
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ data: null, reason: 'busy' })
      expect(Number(res.headers.get('retry-after'))).toBeGreaterThanOrEqual(1)
      expect(m.capture).toHaveBeenCalledTimes(1)
      done({ kind: 'jpeg', jpeg: Buffer.from([0xff, 0xd8]) })
      expect((await first).headers.get('content-type')).toBe('image/jpeg')
    })

    it('answers busy 1 s after the previous capture of the node, and captures at 2 s', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      try {
        m.capture.mockResolvedValue({ kind: 'jpeg', jpeg: Buffer.from([0xff, 0xd8]) })
        expect((await shot('d1')).headers.get('content-type')).toBe('image/jpeg')
        vi.advanceTimersByTime(1000)
        expect(await (await shot('d2')).json()).toEqual({ data: null, reason: 'busy' })
        vi.advanceTimersByTime(1000)
        expect((await shot('d2')).headers.get('content-type')).toBe('image/jpeg')
        expect(m.capture).toHaveBeenCalledTimes(2)
      } finally {
        vi.useRealTimers()
      }
    })

    it('captures on two nodes in parallel', async () => {
      const done: Array<(v: any) => void> = []
      m.capture.mockImplementation(() => new Promise(r => { done.push(r) }))
      const a = shot('d1')
      const b = shot('d3')
      await vi.waitFor(() => expect(m.capture).toHaveBeenCalledTimes(2))
      done.forEach(d => d({ kind: 'jpeg', jpeg: Buffer.from([0xff, 0xd8]) }))
      expect((await a).status).toBe(200)
      expect((await b).status).toBe(200)
    })

    it('frees the node when the capture throws', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      try {
        m.capture.mockRejectedValueOnce(new Error('ssh down'))
        await shot('d1').catch(() => null)
        vi.advanceTimersByTime(2000)
        m.capture.mockResolvedValue({ kind: 'jpeg', jpeg: Buffer.from([0xff, 0xd8]) })
        expect((await shot('d2')).headers.get('content-type')).toBe('image/jpeg')
      } finally {
        vi.useRealTimers()
      }
    })

    it('serves a fresh cached frame without taking the node slot, even while a capture runs', async () => {
      let done: (v: any) => void = () => {}
      m.capture.mockImplementationOnce(() => new Promise(r => { done = r }))
      const first = shot('d1')
      await vi.waitFor(() => expect(m.capture).toHaveBeenCalledTimes(1))
      m.fresh.mockReturnValue(true)
      m.capture.mockResolvedValueOnce({ kind: 'jpeg', jpeg: Buffer.from([0xff, 0xd8]), headers: { 'X-Screenshot-Cache': 'hit' } })
      expect((await shot('d2')).headers.get('content-type')).toBe('image/jpeg')
      done({ kind: 'jpeg', jpeg: Buffer.from([0xff, 0xd8]) })
      await first
    })

    it('refuses in_session with no capture and without taking the node slot', async () => {
      await prismaTest.vdiSession.create({ data: { id: 's1', desktopId: 'd1', vdiUserId: 'alice', portalId: 'portal-a', protocol: 'novnc' } })
      expect(await (await shot('d1')).json()).toEqual({ data: null, reason: 'in_session' })
      m.capture.mockResolvedValue({ kind: 'jpeg', jpeg: Buffer.from([0xff, 0xd8]) })
      expect((await shot('d2')).headers.get('content-type')).toBe('image/jpeg')
      expect(m.capture).toHaveBeenCalledTimes(1)
    })
  })
})

describe('me/preferences', () => {
  const stored = (id = 'alice') => prismaTest.vdiUser.findUnique({ where: { id } }).then(u => u?.preferences)
  const put = (body: any, o: Opts = {}) => brokerCall(prefs.PUT, { method: 'PUT', body, ...o })
  const get = (o: Opts = {}) => brokerCall(prefs.GET, o)
  const good = { version: 1, favorites: ['p1'], view: 'tiles', defaultProtocol: 'spice', theme: 'dark', locale: 'fr' }

  it('GET without a stored value answers the defaults', async () => {
    const res = await get()
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toEqual({ data: { version: 1, favorites: [], view: 'detailed', defaultProtocol: null, theme: 'system', locale: null, highResolution: false, autoConnect: false } })
    expectContract('PreferencesResponse', body)
    expect(await stored()).toBeNull()
  })

  it('PUT stores and answers the object, GET reads it back', async () => {
    const res = await put(good)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data).toEqual({ ...good, highResolution: false, autoConnect: false })
    expectContract('PreferencesResponse', body)
    expect(await stored()).toEqual({ ...good, highResolution: false, autoConnect: false })
    expect((await (await get()).json()).data).toEqual({ ...good, highResolution: false, autoConnect: false })
    expect(await auditRows('vdi.session.start')).toHaveLength(0)
    expect(await prismaTest.auditLog.count()).toBe(0)
  })

  it('PUT replaces everything: the last writer wins', async () => {
    await put(good)
    await put({ ...good, view: 'compact', favorites: [] })
    expect((await (await get()).json()).data).toMatchObject({ view: 'compact', favorites: [] })
  })

  it('PUT drops a favorite of a pool without entitlement, and GET filters one lost since', async () => {
    await pool({ id: 'p2', name: 'other', namePattern: 'vdi-other-{n}' })
    const res = await put({ ...good, favorites: ['p2', 'p1'] })
    expect((await res.json()).data.favorites).toEqual(['p1'])
    expect((await stored() as any).favorites).toEqual(['p1'])
    await prismaTest.vdiEntitlement.deleteMany({})
    expect((await (await get()).json()).data.favorites).toEqual([])
    expect((await stored() as any).favorites).toEqual(['p1'])
  })

  it('keeps each VdiUser apart', async () => {
    await put(good)
    expect((await (await get({ usr: { realm: 'r-default', sub: 'bob' } })).json()).data.view).toBe('detailed')
  })

  it('PUT 51 favorites: 400 too_many_favorites, before the rest of the schema', async () => {
    const favorites = Array.from({ length: 51 }, (_, i) => `p${i}`)
    for (const extra of [{}, { view: 'list' }]) {
      const res = await put({ ...good, favorites, ...extra })
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ error: 'too_many_favorites' })
    }
    expect(await stored()).toBeNull()
  })

  it('PUT a 5 KiB body: 413 preferences_too_large, nothing stored', async () => {
    const res = await put({ ...good, pad: 'x'.repeat(5 * 1024) })
    expect(res.status).toBe(413)
    expect(await res.json()).toEqual({ error: 'preferences_too_large' })
    expect(await stored()).toBeNull()
  })

  it('PUT refuses a value out of the contract with 400 invalid_input, storing nothing', async () => {
    const bad: any[] = [
      { ...good, view: 'list' }, { ...good, version: 2 }, { ...good, theme: 'blue' }, { ...good, locale: 'it' },
      { ...good, defaultProtocol: 'vnc' }, { ...good, favorites: ['p1', 'p1'] }, { ...good, favorites: ['a/b'] },
      { ...good, highResolution: 'yes' }, { version: 1 }, [], null,
    ]
    for (const body of bad) {
      const res = await put(body)
      expect(res.status, JSON.stringify(body)).toBe(400)
      expect(await res.json()).toEqual({ error: 'invalid_input' })
    }
    expect((await brokerCall(prefs.PUT, { method: 'PUT', body: undefined })).status).toBe(400)
    expect(await stored()).toBeNull()
  })

  it('ignores and does not store a preference this broker does not know', async () => {
    const res = await put({ version: 1, favorites: [], view: 'tiles', defaultProtocol: null, theme: 'dark', locale: null, autoConnect: true, futureSetting: 'x' })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.autoConnect).toBe(true)
    expect(body.data).not.toHaveProperty('futureSetting')
    expectContract('PreferencesResponse', body)
    expect(await stored()).not.toHaveProperty('futureSetting')
  })

  it('still refuses a known preference with a wrong value', async () => {
    expect((await put({ version: 1, favorites: [], view: 'huge', defaultProtocol: null, theme: 'dark', locale: null, futureSetting: 'x' })).status).toBe(400)
  })

  it('stores defaultProtocol ssh as the contract enum says, and reads it back', async () => {
    expect((await (await put({ ...good, defaultProtocol: 'ssh' })).json()).data.defaultProtocol).toBe('ssh')
    expect((await (await get()).json()).data.defaultProtocol).toBe('ssh')
  })

  it('stores autoConnect true then false, reads absent as false', async () => {
    for (const v of [true, false]) {
      const body = await (await put({ ...good, autoConnect: v })).json()
      expect(body.data.autoConnect).toBe(v)
      expectContract('PreferencesResponse', body)
      expect((await (await get()).json()).data.autoConnect).toBe(v)
    }
    await put(good)
    expect((await (await get()).json()).data.autoConnect).toBe(false)
    expect((await put({ ...good, autoConnect: 'yes' })).status).toBe(400)
  })

  it('stores highResolution true then false, reads absent as false', async () => {
    for (const v of [true, false]) {
      const body = await (await put({ ...good, highResolution: v })).json()
      expect(body.data.highResolution).toBe(v)
      expect((await (await get()).json()).data.highResolution).toBe(v)
    }
    await put(good)
    expect((await (await get()).json()).data.highResolution).toBe(false)
  })

  it('takes 30 writes per minute per VdiUser (the 31st is 429), reads have no such cap', async () => {
    for (let i = 0; i < 30; i++) expect((await put(good)).status).toBe(200)
    const res = await put(good)
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toMatch(/^\d+$/)
    expect((await put(good, { usr: { realm: 'r-default', sub: 'bob' } })).status).toBe(200)
    expect((await get()).status).toBe(200)
  })

  it('answers 401 not_resolved without usr', async () => {
    expect((await get({ usr: null })).status).toBe(401)
    expect((await put(good, { usr: null })).status).toBe(401)
  })
})

describe('me/sessions and disconnect', () => {
  const open = async (id: string, vdiUserId: string, startedAt: string, over: Record<string, unknown> = {}) => {
    await prismaTest.vdiSession.create({ data: { id, desktopId: 'd1', vdiUserId, portalId: 'portal-a', protocol: 'spice', startedAt: new Date(startedAt), clientIp: '198.51.100.24', ...over } as any })
  }
  const disc = (id: string, o: Opts = {}) => brokerCall(disconnect.POST, { params: { sessionId: id }, method: 'POST', ...o })

  beforeEach(async () => {
    await desktop('d1', 28601, 'in_use', { assignedVdiUserId: 'alice' })
    await desktop('d2', 28602, 'in_use', { assignedVdiUserId: 'bob' })
  })

  it('lists only the open sessions of the caller, most recent first, in the contract shape', async () => {
    await open('s-old', 'alice', '2026-12-01T10:00:00Z', { protocol: 'novnc', clientIp: null })
    await open('s-new', 'alice', '2026-12-01T11:00:00Z', { portalId: 'portal-b' })
    await open('s-closed', 'alice', '2026-12-01T12:00:00Z', { endedAt: new Date(), closeReason: 'closed' })
    await open('s-bob', 'bob', '2026-12-01T13:00:00Z', { desktopId: 'd2' })
    const res = await brokerCall(sessions.GET)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data).toEqual([
      { id: 's-new', desktopId: 'd1', desktopName: 'vdi-sales-1', poolId: 'p1', poolName: 'sales', protocol: 'spice', startedAt: Date.parse('2026-12-01T11:00:00Z'), clientIp: '198.51.100.24' },
      { id: 's-old', desktopId: 'd1', desktopName: 'vdi-sales-1', poolId: 'p1', poolName: 'sales', protocol: 'novnc', startedAt: Date.parse('2026-12-01T10:00:00Z'), clientIp: '' },
    ])
    expectContract('SessionsResponse', body)
    expect(JSON.stringify(body)).not.toMatch(/portal/)
  })

  it('lists nothing for a user without session', async () => {
    const body = await (await brokerCall(sessions.GET)).json()
    expect(body).toEqual({ data: [] })
    expectContract('SessionsResponse', body)
  })

  it('lists a session of protocol ssh as is', async () => {
    await open('s-ssh', 'alice', '2026-12-01T10:00:00Z', { protocol: 'ssh' })
    const body = await (await brokerCall(sessions.GET)).json()
    expect(body.data[0].protocol).toBe('ssh')
    expectContract('SessionsResponse', body)
  })

  it('disconnect of the own session: closeReason disconnected, stream closed 4409, desktop kept, audited', async () => {
    await open('s1', 'alice', '2026-12-01T10:00:00Z')
    const res = await disc('s1', { portalId: 'portal-b', ip: '198.51.100.99' })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toEqual({ data: { ok: true } })
    expectContract('DisconnectResponse', body)
    expect(await prismaTest.vdiSession.findUnique({ where: { id: 's1' } })).toMatchObject({ closeReason: 'disconnected', endedAt: expect.any(Date) })
    expect(m.closeStreams).toHaveBeenCalledTimes(1)
    expect(m.closeStreams).toHaveBeenCalledWith('s1', 'disconnected')
    expect(await prismaTest.vdiDesktop.findUnique({ where: { id: 'd1' } })).toMatchObject({ state: 'assigned', assignedVdiUserId: 'alice' })
    expect(m.pveFetch).not.toHaveBeenCalled()
    const rows = await auditRows('vdi.session.disconnect')
    expect(rows).toHaveLength(1)
    expectActor(rows[0], { portalId: 'portal-b', ip: '198.51.100.99' })
    expect(rows[0]).toMatchObject({ resourceType: 'vdi_desktop', resourceId: 'd1' })
    expect(rows[0].details).toMatchObject({ sessionId: 's1' })
    expect(await auditRows('vdi.session.end')).toHaveLength(1)
    expect((await (await brokerCall(sessions.GET)).json()).data).toEqual([])
  })

  it('disconnect of a session of another VdiUser: bare 404, nothing closed', async () => {
    await open('s-bob', 'bob', '2026-12-01T10:00:00Z', { desktopId: 'd2' })
    const res = await disc('s-bob')
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'not_found' })
    expect(await prismaTest.vdiSession.findUnique({ where: { id: 's-bob' } })).toMatchObject({ endedAt: null, closeReason: null })
    expect(m.closeStreams).not.toHaveBeenCalled()
    expect(await auditRows('vdi.session.disconnect')).toHaveLength(0)
  })

  it('disconnect of an unknown or already closed session: the same bare 404, no stream closed', async () => {
    await open('s-done', 'alice', '2026-12-01T10:00:00Z', { endedAt: new Date(), closeReason: 'closed' })
    for (const id of ['nope', 's-done']) {
      const res = await disc(id)
      expect(res.status).toBe(404)
      expect(await res.json()).toEqual({ error: 'not_found' })
    }
    expect(await prismaTest.vdiSession.findUnique({ where: { id: 's-done' } })).toMatchObject({ closeReason: 'closed' })
    expect(m.closeStreams).not.toHaveBeenCalled()
    expect(await auditRows('vdi.session.disconnect')).toHaveLength(0)
  })

  it('a second disconnect of the same session is a 404', async () => {
    await open('s1', 'alice', '2026-12-01T10:00:00Z')
    expect((await disc('s1')).status).toBe(200)
    expect((await disc('s1')).status).toBe(404)
    expect(m.closeStreams).toHaveBeenCalledTimes(1)
    expect(await auditRows('vdi.session.disconnect')).toHaveLength(1)
  })

  it('answers 401 not_resolved without usr', async () => {
    expect((await brokerCall(sessions.GET, { usr: null })).status).toBe(401)
    expect((await disc('s1', { usr: null })).status).toBe(401)
  })
})

describe('POST /broker/v1/audit', () => {
  const send = (body: any, o: Opts = {}) => brokerCall(auditRoute.POST, { body, usr: null, ...o })

  it('journals a failed sign-in (no usr) in the tenant of the realm', async () => {
    const res = await send({ event: 'login_failed', realm: 'r-msp', email: 'eve@corp.test', reason: 'bad_credentials' })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toEqual({ data: { ok: true } })
    expectContract('AuditResponse', body)
    const [row] = await auditRows('vdi.portal.login_failed')
    expect(row).toMatchObject({ userId: null, userEmail: null, ipAddress: '203.0.113.7', source: 'vdi-portal', tenantId: 'msp', status: 'failure' })
    expect(row.details).toMatchObject({ portalId: 'portal-a', realm: 'r-msp', email: 'eve@corp.test', reason: 'bad_credentials' })
  })

  it('journals a logout as the VdiUser of the usr claim', async () => {
    await send({ event: 'logout', realm: 'r-default', sub: 'alice', email: 'alice@x.test' }, { usr: { realm: 'r-default', sub: 'alice' } })
    const [row] = await auditRows('vdi.portal.logout')
    expectActor(row)
  })

  it('answers 400 invalid_input for an unknown event or a malformed reason', async () => {
    for (const body of [{ event: 'login', realm: 'r1' }, { event: 'logout', realm: 'r1', reason: 'Bad Reason' }, { event: 'logout' }]) {
      const res = await send(body)
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ error: 'invalid_input' })
    }
  })

  it('refuses an event of a realm not attached to the portal, with or without usr, and writes nothing', async () => {
    await detach('portal-a', 'r-msp')
    await expectNotServed(await send({ event: 'login_failed', realm: 'r-msp' }))
    // The claim names an attached realm, the body another one.
    await expectNotServed(await send({ event: 'logout', realm: 'r-msp' }, { usr: { realm: 'r-default', sub: 'alice' } }))
    await expectNotServed(await send({ event: 'logout', realm: 'r-default' }, { usr: { realm: 'r-msp', sub: 'mspuser' } }))
    expect(await prismaTest.auditLog.count()).toBe(0)
    expect((await send({ event: 'login_failed', realm: 'r-default' })).status).toBe(200)
    expect((await send({ event: 'login_failed', realm: 'no-such-realm' })).status).toBe(200)
  })

  it('takes 30 events per minute per portal', async () => {
    const ev = { event: 'login_failed', realm: 'r-default' }
    for (let i = 0; i < 30; i++) expect((await send(ev)).status).toBe(200)
    const res = await send(ev)
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toMatch(/^\d+$/)
    expect((await send(ev, { portalId: 'portal-b' })).status).toBe(200)
  })
})

describe('relayed sessions: heartbeat, end and host key', () => {
  const FP1 = 'SHA256:nThbg6kXUpJWGl7E1IGOCspRomTxdCARLviKw6E5SY8'
  const FP2 = 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
  const long = new Date('2026-12-01T10:00:00Z')
  const open = async (id: string, vdiUserId: string, over: Record<string, unknown> = {}) => {
    await prismaTest.vdiSession.create({ data: { id, desktopId: vdiUserId === 'bob' ? 'd2' : 'd1', vdiUserId, portalId: 'portal-a', protocol: 'ssh', startedAt: long, lastSeenAt: long, ...over } as any })
  }
  const call = (h: any, id: string, body?: any, o: Opts = {}) => brokerCall(h.POST, { params: { sessionId: id }, method: 'POST', body, ...o })

  beforeEach(async () => {
    await desktop('d1', 28601, 'in_use', { assignedVdiUserId: 'alice' })
    await desktop('d2', 28602, 'in_use', { assignedVdiUserId: 'bob' })
  })

  it('every route that acts for a user refuses a realm detached from the portal: 403 realm_not_served', async () => {
    await open('s1', 'alice')
    await detach('portal-a', 'r-default')
    const calls: [any, Opts][] = [
      [heartbeat.POST, { params: { sessionId: 's1' }, method: 'POST' }],
      [endRoute.POST, { params: { sessionId: 's1' }, method: 'POST', body: { reason: 'exit' } }],
      [hostKey.POST, { params: { sessionId: 's1' }, method: 'POST', body: { fingerprint: FP1 } }],
      [disconnect.POST, { params: { sessionId: 's1' }, method: 'POST' }],
      [sessions.GET, {}],
      [desktops.GET, {}],
      [prefs.GET, {}],
      [prefs.PUT, { method: 'PUT', body: {} }],
      [connect.POST, { params: { poolId: 'p1' }, body: { protocol: 'novnc' } }],
      [power.POST, { params: { desktopId: 'd1' }, body: { action: 'reboot' } }],
      [screenshot.GET, { params: { desktopId: 'd1' } }],
    ]
    for (const [handler, o] of calls) await expectNotServed(await brokerCall(handler, o))
    expect(await prismaTest.vdiSession.findUnique({ where: { id: 's1' } })).toMatchObject({ endedAt: null, lastSeenAt: long })
    expect(m.pveFetch).not.toHaveBeenCalled()
    expect((await call(heartbeat, 's1', undefined, { portalId: 'portal-b' })).status).toBe(204)
  })

  describe('heartbeat', () => {
    it('refreshes lastSeenAt of an open session of the caller: 204', async () => {
      await open('s1', 'alice')
      const res = await call(heartbeat, 's1')
      expect(res.status).toBe(204)
      const row = await prismaTest.vdiSession.findUnique({ where: { id: 's1' } })
      expect(row!.lastSeenAt.getTime()).toBeGreaterThan(Date.now() - 60_000)
      expect(row!.endedAt).toBeNull()
    })

    it('answers 409 session_elsewhere for a session of the caller ended replaced', async () => {
      await open('s1', 'alice', { endedAt: new Date(), closeReason: 'replaced' })
      const res = await call(heartbeat, 's1')
      expect(res.status).toBe(409)
      expect(await res.json()).toEqual({ error: 'session_elsewhere' })
    })

    it('answers a bare 404 for another user, unknown, or ended otherwise, even replaced (no existence leak)', async () => {
      await open('s-bob', 'bob')
      await open('s-bob-rep', 'bob', { endedAt: new Date(), closeReason: 'replaced' })
      await open('s-done', 'alice', { endedAt: new Date(), closeReason: 'exit' })
      for (const id of ['s-bob', 's-bob-rep', 's-done', 'nope']) {
        const res = await call(heartbeat, id)
        expect(res.status).toBe(404)
        expect(await res.json()).toEqual({ error: 'not_found' })
      }
      expect((await prismaTest.vdiSession.findUnique({ where: { id: 's-bob' } }))!.lastSeenAt).toEqual(long)
    })

    it('refreshes an open rdp session too', async () => {
      await open('s-rdp', 'alice', { protocol: 'rdp' })
      expect((await call(heartbeat, 's-rdp')).status).toBe(204)
    })

    it('answers a bare 404 for a session of the caller that is not relayed (novnc, spice), even replaced, and leaves it alone', async () => {
      await open('s-vnc', 'alice', { protocol: 'novnc' })
      await open('s-spice', 'alice', { protocol: 'spice' })
      await open('s-vnc-rep', 'alice', { protocol: 'novnc', endedAt: new Date(), closeReason: 'replaced' })
      for (const id of ['s-vnc', 's-spice', 's-vnc-rep']) {
        const res = await call(heartbeat, id)
        expect(res.status).toBe(404)
        expect(await res.json()).toEqual({ error: 'not_found' })
      }
      expect((await prismaTest.vdiSession.findUnique({ where: { id: 's-vnc' } }))!.lastSeenAt).toEqual(long)
    })

    it('needs a verified user', async () => {
      await open('s1', 'alice')
      expect((await call(heartbeat, 's1', undefined, { usr: null })).status).toBe(401)
    })
  })

  describe('end', () => {
    it('ends the own session with the reported reason, frees the desktop, audits: 204', async () => {
      await open('s1', 'alice')
      const res = await call(endRoute, 's1', { reason: 'exit' }, { portalId: 'portal-b' })
      expect(res.status).toBe(204)
      expect(await prismaTest.vdiSession.findUnique({ where: { id: 's1' } })).toMatchObject({ closeReason: 'exit', endedAt: expect.any(Date) })
      expect(await prismaTest.vdiDesktop.findUnique({ where: { id: 'd1' } })).toMatchObject({ state: 'assigned' })
      const rows = await auditRows('vdi.session.end')
      expect(rows).toHaveLength(1)
      expectActor(rows[0], { portalId: 'portal-b' })
      expect(rows[0].details).toMatchObject({ sessionId: 's1', reason: 'exit' })
    })

    it('is 204 again for a session already ended, and keeps the first reason', async () => {
      await open('s1', 'alice', { endedAt: new Date(), closeReason: 'replaced' })
      const res = await call(endRoute, 's1', { reason: 'closed' })
      expect(res.status).toBe(204)
      expect((await prismaTest.vdiSession.findUnique({ where: { id: 's1' } }))!.closeReason).toBe('replaced')
    })

    it('answers 400 invalid_input for a reason outside the contract or an extra field', async () => {
      await open('s1', 'alice')
      for (const body of [{ reason: 'lost' }, { reason: 'exit', x: 1 }, {}, undefined]) {
        const res = await call(endRoute, 's1', body)
        expect(res.status).toBe(400)
        expect(await res.json()).toEqual({ error: 'invalid_input' })
      }
      expect((await prismaTest.vdiSession.findUnique({ where: { id: 's1' } }))!.endedAt).toBeNull()
    })

    it('answers a bare 404 for a session of another user or an unknown one', async () => {
      await open('s-bob', 'bob')
      for (const id of ['s-bob', 'nope']) {
        const res = await call(endRoute, id, { reason: 'exit' })
        expect(res.status).toBe(404)
        expect(await res.json()).toEqual({ error: 'not_found' })
      }
      expect((await prismaTest.vdiSession.findUnique({ where: { id: 's-bob' } }))!.endedAt).toBeNull()
    })

    it('ends an rdp session of the caller', async () => {
      await open('s-rdp', 'alice', { protocol: 'rdp' })
      expect((await call(endRoute, 's-rdp', { reason: 'auth_failed' })).status).toBe(204)
      expect(await prismaTest.vdiSession.findUnique({ where: { id: 's-rdp' } })).toMatchObject({ closeReason: 'auth_failed', endedAt: expect.any(Date) })
    })

    it('answers a bare 404 for a session of the caller that is not relayed (novnc, spice) and leaves it open', async () => {
      await open('s-vnc', 'alice', { protocol: 'novnc' })
      await open('s-spice', 'alice', { protocol: 'spice' })
      for (const id of ['s-vnc', 's-spice']) {
        const res = await call(endRoute, id, { reason: 'exit' })
        expect(res.status).toBe(404)
        expect(await res.json()).toEqual({ error: 'not_found' })
        expect((await prismaTest.vdiSession.findUnique({ where: { id } }))!.endedAt).toBeNull()
      }
      expect(await auditRows('vdi.session.end')).toHaveLength(0)
    })
  })

  describe('host-key', () => {
    const pinned = async () => (await prismaTest.vdiDesktop.findUnique({ where: { id: 'd1' } }))!.sshHostKey

    it('pins the first fingerprint and audits it: 204', async () => {
      await open('s1', 'alice')
      const res = await call(hostKey, 's1', { fingerprint: FP1 }, { portalId: 'portal-b' })
      expect(res.status).toBe(204)
      expect(await pinned()).toBe(FP1)
      expect((await prismaTest.vdiDesktop.findUnique({ where: { id: 'd1' } }))!.sshHostKeySource).toBe('first_use')
      const rows = await auditRows('vdi.desktop.host_key_pin')
      expect(rows).toHaveLength(1)
      expectActor(rows[0], { portalId: 'portal-b' })
      expect(rows[0].details).toMatchObject({ desktopId: 'd1', fingerprint: FP1 })
    })

    it('is 204 for the same fingerprint again, with no second audit line', async () => {
      await open('s1', 'alice')
      await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { sshHostKey: FP1 } })
      expect((await call(hostKey, 's1', { fingerprint: FP1 })).status).toBe(204)
      expect(await pinned()).toBe(FP1)
      expect(await auditRows('vdi.desktop.host_key_pin')).toHaveLength(0)
    })

    it('answers 409 host_key_pinned for another fingerprint: pin unchanged, warning audit', async () => {
      await open('s1', 'alice')
      await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { sshHostKey: FP1, sshHostKeySource: 'provisioning' } })
      const res = await call(hostKey, 's1', { fingerprint: FP2 })
      expect(res.status).toBe(409)
      expect(await res.json()).toEqual({ error: 'host_key_pinned' })
      expect(await pinned()).toBe(FP1)
      expect((await prismaTest.vdiDesktop.findUnique({ where: { id: 'd1' } }))!.sshHostKeySource).toBe('provisioning')
      const rows = await auditRows('vdi.desktop.host_key_mismatch')
      expect(rows).toHaveLength(1)
      expect(rows[0].status).toBe('warning')
      expect(rows[0].details).toMatchObject({ desktopId: 'd1', fingerprint: FP2 })
    })

    it('still pins a fingerprint another desktop of the pool has pinned, with one warning audit', async () => {
      await prismaTest.vdiDesktop.update({ where: { id: 'd2' }, data: { sshHostKey: FP1 } })
      await open('s1', 'alice')
      const res = await call(hostKey, 's1', { fingerprint: FP1 }, { portalId: 'portal-b' })
      expect(res.status).toBe(204)
      expect(await pinned()).toBe(FP1)
      expect(await auditRows('vdi.desktop.host_key_pin')).toHaveLength(1)
      const rows = await auditRows('vdi.desktop.host_key_shared')
      expect(rows).toHaveLength(1)
      expect(rows[0].status).toBe('warning')
      expectActor(rows[0], { portalId: 'portal-b' })
      expect(rows[0].details).toMatchObject({ desktopId: 'd1', otherDesktopId: 'd2', fingerprint: FP1 })
      // The same fingerprint again pins nothing: no second warning.
      expect((await call(hostKey, 's1', { fingerprint: FP1 })).status).toBe(204)
      expect(await auditRows('vdi.desktop.host_key_shared')).toHaveLength(1)
    })

    it('writes no shared warning when the same fingerprint is pinned only in another pool', async () => {
      await pool({ id: 'p2', name: 'other', namePattern: 'vdi-other-{n}' })
      await prismaTest.vdiDesktop.create({ data: { id: 'd9', poolId: 'p2', vmid: 28699, node: 'pve1', name: 'vdi-other-1', state: 'ready', sshHostKey: FP1 } as any })
      await open('s1', 'alice')
      expect((await call(hostKey, 's1', { fingerprint: FP1 })).status).toBe(204)
      expect(await auditRows('vdi.desktop.host_key_shared')).toHaveLength(0)
    })

    it('answers 400 invalid_input for a malformed fingerprint', async () => {
      await open('s1', 'alice')
      for (const body of [{ fingerprint: 'SHA256:short' }, { fingerprint: 'MD5:aa' }, {}, undefined]) {
        const res = await call(hostKey, 's1', body)
        expect(res.status).toBe(400)
        expect(await res.json()).toEqual({ error: 'invalid_input' })
      }
      expect(await pinned()).toBeNull()
    })

    it('answers a bare 404 for another user, an ended session, a non ssh session or an unknown one', async () => {
      await open('s-bob', 'bob')
      await open('s-done', 'alice', { endedAt: new Date(), closeReason: 'exit' })
      await open('s-vnc', 'alice', { protocol: 'novnc' })
      for (const id of ['s-bob', 's-done', 's-vnc', 'nope']) {
        const res = await call(hostKey, id, { fingerprint: FP1 })
        expect(res.status).toBe(404)
        expect(await res.json()).toEqual({ error: 'not_found' })
      }
      expect(await pinned()).toBeNull()
      expect((await prismaTest.vdiDesktop.findUnique({ where: { id: 'd2' } }))!.sshHostKey).toBeNull()
    })
  })
})
