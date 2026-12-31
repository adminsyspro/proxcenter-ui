/**
 * roadmap#285, published applications: listing them, opening one, resuming, and one
 * more in an open session, through the real broker guard and the real rows. Proxmox, the
 * directory and the Windows of the servers are fakes that keep their state.
 */
import fs from 'node:fs'
import path from 'node:path'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { prismaTest, testSchema, truncate } from '@/__tests__/setup/prisma-test'
import { callRoute } from '@/__tests__/setup/route-test'

import { desktop, guests, pool, resetVdi } from '../../../v1/vdi/__tests__/vdiFixtures'

const m = vi.hoisted(() => ({
  pve: vi.fn<(path: string, init?: any) => Promise<any>>(),
  change: vi.fn<(...a: any[]) => Promise<any>>(),
  logoff: vi.fn<(...a: any[]) => Promise<number>>(async () => 1),
}))
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))
vi.mock('@/lib/auth/requireEnterprise', () => ({ hasServerFeature: async () => true }))
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }))
vi.mock('@/lib/auth/principal', () => ({
  getPrincipal: vi.fn(async () => ({ ok: true, principal: { userId: 'admin1', userEmail: 'admin@x' } })),
  getTokenPrincipalContext: vi.fn(async () => ({ principal: null, rejected: false })),
}))
vi.mock('@/lib/vdi/reconcilerRuntime', () => ({ readGuests: async () => guests }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: async (id: string) => ({ id, baseUrl: 'https://pve:8006' }) }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: (_conn: unknown, p: string, init: any) => m.pve(p, init) }))
vi.mock('@/lib/vdi/windowsGuest', async orig => ({ ...(await orig<typeof import('@/lib/vdi/windowsGuest')>()), changeServerMembers: m.change }))
vi.mock('@/lib/vdi/logoff', async orig => ({ ...(await orig<typeof import('@/lib/vdi/logoff')>()), logoffWindowsSessions: m.logoff, logoffLinuxSession: m.logoff }))
vi.mock('@/lib/vdi/templateOs', () => ({ templateOs: async () => ({ type: 'windows', name: 'Windows' }) }))
vi.mock('@/lib/cache/inventoryCache', () => ({ setCachedGuestStatus: vi.fn() }))

process.env.VDI_BROKER_INTERNAL_TOKEN = 'tok-internal'
process.env.APP_SECRET = 'test-secret'

const { _impl: infra } = await import('@/lib/guestFileRestore/guestAddresses')
infra.infrastructureHosts = async () => ['10.42.0.101']
infra.localAddresses = () => ['127.0.0.1']
const { _impl: clock } = await import('@/lib/vdi/desktopAddress')
const { appDigest } = await import('@/lib/vdi/apps')
const { freeUnused, takePlace } = await import('@/lib/vdi/appPlaces')
const { _resetInfrastructure } = await import('@/lib/vdi/infrastructure')
const { _resetTraces } = await import('@/lib/vdi/log')
const { _resetGuard } = await import('@/lib/vdi/broker/guard')
const { _resetRateLimits } = await import('@/lib/vdi/broker/rateLimit')
const portalRealms = await import('@/lib/vdi/portalRealms')
const { FakeDirectory, makeAuthority, makeCertificate, sidBytes, testDomain } = await import('@/lib/vdi/__tests__/fakeDirectory')
const { accountsToTakeOut } = await import('@/lib/vdi/appAccounts')
const resolve = await import('../me/resolve/route')
const apps = await import('../me/apps/route')
const connect = await import('../me/app-pools/[poolId]/connect/route')
const launch = await import('../me/sessions/[sessionId]/launch/route')
const credentials = await import('../me/sessions/[sessionId]/credentials/route')
const end = await import('../me/sessions/[sessionId]/end/route')
const sessions = await import('../me/sessions/route')
const desktopConnect = await import('../me/pools/[poolId]/connect/route')
const desktops = await import('../me/desktops/route')
const power = await import('../me/desktops/[desktopId]/power/route')

const SCHEMA = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'src/lib/vdi/broker/broker-v1.schema.json'), 'utf8'))
function expectContract(def: string, body: unknown) {
  const r = z.fromJSONSchema({ ...SCHEMA, $ref: `#/$defs/${def}` }).safeParse(body)
  expect(r.success, `${def}: ${JSON.stringify(r.error?.issues)}`).toBe(true)
}

const FP = `sha256:${'ab:'.repeat(31)}ab`
const ALICE = 'S-1-5-21-1-2-3-1104'
const BOB = 'S-1-5-21-1-2-3-1105'
const CALC = { alias: 'pxc-000000000001', name: 'Calc', path: 'C:\\Program Files\\Hidden Folder\\Calc.exe', args: '/secret-argument' }
const PAINT = { alias: 'pxc-000000000002', name: 'Paint', path: 'C:\\Program Files\\Hidden Folder\\Paint.exe', args: null }
type AppFields = { alias: string; name: string; path: string; args: string | null }
const holding = (...list: AppFields[]) => ({ ...Object.fromEntries(list.map(a => [a.alias, { digest: appDigest(a), present: true }])), written: 1 })
/** What a portal must never read, nor a log line, nor the audit row of a failure. */
const HIDDEN = /srv-app|Hidden Folder|secret-argument|pxc-0/i

type Opts = { signal?: AbortSignal; params?: Record<string, string>; body?: any; method?: 'GET' | 'POST'; sub?: string; realm?: string; portalId?: string }
/** Every answer, as text. */
let said: string[]
async function brokerCall(handler: any, o: Opts = {}): Promise<Response> {
  const identity = { portalId: o.portalId ?? 'portal-a', usr: { realm: o.realm ?? 'r-default', sub: o.sub ?? 'alice' }, ip: '203.0.113.7', ua: 'Mozilla/5.0 (portal user)' }
  const res = await callRoute(o.signal ? (req, ctx) => handler(new Request(req, { signal: o.signal }), ctx) : handler, {
    params: o.params, body: o.body, method: o.method,
    headers: { 'x-pxc-broker-token': 'tok-internal', 'x-pxc-broker-identity': Buffer.from(JSON.stringify(identity)).toString('base64url') },
  })
  said.push(await res.clone().text())
  return res
}
const answer = async (res: Response) => [res.status, res.status === 204 ? null : await res.json()]
const refusal = (status: number, error: string) => [status, { error }]
const open = (body: any = {}, o: Opts = {}) => brokerCall(connect.POST, { params: { poolId: 'p1' }, body: { appId: 'a1', passwordFor: 'CORP.test', ...body }, ...o })
const resume = (body: any = {}, o: Opts = {}) => open({ appId: undefined, ...body }, o)
/** The ticket, of an opening that must work. */
const ticket = async (res: Response) => {
  const body = await res.json()
  expect(res.status, JSON.stringify(body)).toBe(200)
  expectContract('ConnectResponse', body)
  return body.data
}
const start = (sessionId: string, appId = 'a1', o: Opts = {}) => brokerCall(launch.POST, { params: { sessionId }, body: { appId }, ...o })
const account = (sessionId: string, o: Opts = {}) => brokerCall(credentials.POST, { params: { sessionId }, method: 'POST', ...o })
const list = async (o: Opts = {}) => (await (await brokerCall(apps.GET, { method: 'GET', ...o })).json()).data

const auditRows = (action: string) => prismaTest.auditLog.findMany({ where: { action }, orderBy: { timestamp: 'asc' } })
const openSessions = async () => (await prismaTest.vdiSession.findMany({ where: { endedAt: null }, orderBy: { id: 'asc' } })).map(s => s.id)
const session = (id: string) => prismaTest.vdiSession.findUniqueOrThrow({ where: { id } })
const places = async () => (await prismaTest.vdiServerAccount.findMany({ where: { placeAt: { not: null } }, orderBy: [{ desktopId: 'asc' }, { sid: 'asc' }] })).map(a => [a.desktopId, a.sid])
const right = (id: string, appId: string, over: Record<string, unknown> = { vdiUserId: 'alice' }) => prismaTest.vdiAppEntitlement.create({ data: { id, appId, ...over } })
const change = (id: string, data: Record<string, unknown>) => prismaTest.vdiDesktop.update({ where: { id }, data })
const info = (sids: string[] = []) => ({ sessions: sids.map((sid, i) => ({ id: i + 2, sid, account: 'CORP\\somebody', connected: true })), trialDays: 90, roleInService: true, overridden: [], welcomeMessage: false })
/** A place somebody has used, let in long ago; `open`: with a session of theirs on another device. */
async function placed(desktopId: string, sid = ALICE, vdiUserId = 'alice', sessionId?: string) {
  const id = `${desktopId}:${sid}`
  await prismaTest.vdiServerAccount.create({
    data: { id, desktopId, poolId: 'p1', sid, accountName: vdiUserId, ours: true, admittedAt: new Date(), placeAt: new Date(), usedAt: new Date(), heldUntil: new Date(), users: { create: { vdiUserId } } },
  })
  if (sessionId) await prismaTest.vdiSession.create({ data: { id: sessionId, desktopId, vdiUserId, portalId: 'portal-b', protocol: 'rdp', serverAccountId: id, apps: ['Calc'] } })
}

type Vm = { name: string; status: string; uptime: number; addresses: string[] | null }
let vms: Record<number, Vm>
/** The Remote Desktop users of the servers, by VMID. */
let groups: Record<number, Set<string>>
let log: any
const pveCalls = (end: string) => m.pve.mock.calls.map(c => c[0]).filter(p => p.endsWith(end))

/** A server that is ready, on, and holds both applications. */
async function server(n: number, over: Record<string, unknown> = {}, vm: Partial<Vm> = {}) {
  vms[28600 + n] = { name: `srv-app-${n}`, status: 'running', uptime: 86_400, addresses: [`10.42.0.23${n}`], ...vm }
  await desktop(`d${n}`, 28600 + n, 'ready', { name: `srv-app-${n}`, rdpCertFingerprint: FP, machineSid: 'S-1-5-21-9-9-9', serverInfo: info(), serverSeenAt: new Date(), publishedApps: holding(CALC, PAINT), ...over })
}

const ad = new FakeDirectory()
let caPem = ''
beforeAll(async () => {
  const ca = await makeAuthority('Corp CA')
  caPem = ca.pem
  await ad.listen('dc1.corp.test', await makeCertificate(ca, 'dc1.corp.test'))
  ad.hook({ connectTimeout: 1_000, timeout: 1_000 })
})
afterAll(() => ad.close())

beforeEach(async () => {
  said = []
  vms = {}
  groups = { 28601: new Set(), 28602: new Set() }
  Object.values(m).forEach(f => f.mockReset())
  m.logoff.mockResolvedValue(1)
  m.pve.mockImplementation(async p => {
    const vm = vms[Number(p.split('/')[4])]
    if (!vm) throw new Error(`unexpected call ${p}`)
    if (p.endsWith('/status/current')) return { name: vm.name, status: vm.status, uptime: vm.uptime }
    if (p.endsWith('/agent/network-get-interfaces')) {
      if (!vm.addresses) throw new Error('PVE 500 QEMU guest agent is not running')
      return { result: [{ name: 'Ethernet', 'ip-addresses': vm.addresses.map(ip => ({ 'ip-address': ip, 'ip-address-type': 'ipv4' })) }] }
    }
    throw new Error(`unexpected call ${p}`)
  })
  m.change.mockImplementation(async ({ vmid }, { add }) => ({
    ok: true, removed: [], refused: {},
    members: Object.fromEntries(add.map(({ sid }: { sid: string }) => {
      const there = groups[vmid].has(sid)
      groups[vmid].add(sid)
      return [sid, there ? 'ours' : 'added']
    })),
  }))
  let skipped = 0
  vi.spyOn(clock, 'now').mockImplementation(() => Date.now() + skipped)
  vi.spyOn(clock, 'sleep').mockImplementation(async ms => { skipped += ms })
  log = vi.spyOn(console, 'error').mockImplementation(() => {})
  _resetGuard()
  _resetTraces()
  _resetRateLimits()
  _resetInfrastructure()
  ad.reset()
  ad.user('alice', 'alice@x.test')
  ad.user('bob', 'bob@x.test', { objectSid: sidBytes(21, 1, 2, 3, 1105) })
  await resetVdi()
  await truncate(['vdi_portals', 'audit_logs'])
  await prismaTest.vdiPortal.createMany({ data: ['portal-a', 'portal-b'].map(id => ({ id, name: id, publicKey: 'k' })) })
  await prismaTest.vdiPortalRealm.createMany({ data: ['portal-a', 'portal-b'].map(portalId => ({ portalId, realmId: 'r-default' })) })
  await prismaTest.vdiDomain.create({ data: { id: 'dom1', name: 'Corp', netbiosName: 'CORP', ...testDomain(caPem) } })
  await pool({ type: 'apps', name: 'Office', sessionsPerServer: 9, domainId: 'dom1', desktopNetworks: ['10.42.0.224/27'] })
  await prismaTest.vdiApp.createMany({ data: [{ id: 'a1', poolId: 'p1', identity: 'Corp.Calc', icon: Buffer.from('png of calc'), ...CALC }, { id: 'a2', poolId: 'p1', ...PAINT }] })
  await right('e1', 'a1')
  await right('e2', 'a2')
  await right('e3', 'a1', { vdiUserId: 'bob' })
})
// In every test.
afterEach(async () => {
  for (const text of said.filter(t => t.includes('"error"'))) expect(text).not.toMatch(HIDDEN)
  // An alias is in the tickets, and nowhere else.
  for (const text of said) expect(text).not.toMatch(/srv-app|Hidden Folder|secret-argument/i)
  expect(log.mock.calls.flat().join('\n')).not.toMatch(HIDDEN)
  expect(JSON.stringify(await prismaTest.auditLog.findMany({ where: { status: 'failure' } }))).not.toMatch(HIDDEN)
  expect(m.pve.mock.calls.filter(c => c[1]?.method === 'POST')).toEqual([])
  expect(m.logoff).not.toHaveBeenCalled()
  vi.restoreAllMocks()
})

describe('GET /broker/v1/me/apps', () => {
  it('lists the applications of the caller by name, with what tells their windows and nothing of where they are', async () => {
    await server(1, { publishedApps: holding(CALC) })
    const res = await brokerCall(apps.GET, { method: 'GET' })
    const body = await res.json()
    expectContract('AppsResponse', body)
    expect(body.data).toEqual([
      { id: 'a1', name: 'Calc', poolId: 'p1', poolName: 'Office', icon: Buffer.from('png of calc').toString('base64'), program: 'calc.exe', identity: 'Corp.Calc', ready: true },
      { id: 'a2', name: 'Paint', poolId: 'p1', poolName: 'Office', icon: null, program: 'paint.exe', identity: null, ready: false },
    ])
    expect(JSON.stringify(body)).not.toMatch(HIDDEN)
    expect((await list({ sub: 'bob' })).map((a: any) => a.id)).toEqual(['a1'])
  })

  it('is ready only while a ready server holds this very version', async () => {
    const calc = async () => (await list())[0].ready
    expect(await calc()).toBe(false)
    await server(1, { state: 'error' })
    expect(await calc()).toBe(false)
    await server(2)
    expect(await calc()).toBe(true)
    await prismaTest.vdiApp.update({ where: { id: 'a1' }, data: { args: '/other' } })
    expect(await calc()).toBe(false)
  })

  describe('with its only server in maintenance', () => {
    const ready = async (sub: string) => (await list({ sub })).find((a: any) => a.id === 'a1').ready
    beforeEach(() => server(1, { maintenanceAt: new Date() }))

    it('is not ready for somebody new, whom the opening refuses, and is again once it ends', async () => {
      expect(await ready('alice')).toBe(false)
      expect(await answer(await open())).toEqual(refusal(409, 'apps_unavailable'))
      await change('d1', { maintenanceAt: null })
      expect(await ready('alice')).toBe(true)
      await ticket(await open())
    })

    it('is ready for whoever has their place there, and for nobody else', async () => {
      await placed('d1')
      expect([await ready('alice'), await ready('bob')]).toEqual([true, false])
      await ticket(await open())
    })

    it('is ready for whoever is there and comes by another realm, as the opening finds them, and says nothing of the other user', async () => {
      await prismaTest.vdiRealm.create({ data: { id: 'r-sso', tenantId: 'default', kind: 'oidc', name: 'sso', emailsVerified: true } })
      await prismaTest.vdiPortalRealm.create({ data: { portalId: 'portal-a', realmId: 'r-sso' } })
      await prismaTest.vdiUser.create({ data: { id: 'alice-sso', realmId: 'r-sso', tenantId: 'default', subject: 'kc-1', email: 'Alice@x.test', emailVerified: true } })
      await right('e4', 'a1', { vdiUserId: 'alice-sso' })
      await placed('d1')
      const sso = { realm: 'r-sso', sub: 'kc-1' }
      const listed = await list(sso)
      expect(listed.map((a: any) => [a.id, a.ready])).toEqual([['a1', true]])
      expect(JSON.stringify(listed)).not.toMatch(/alice|S-1-5/i)
      expect((await ticket(await open({}, sso))).desktop.id).toBe('d1')
    })

    it('asks nothing of Proxmox nor of the server', async () => {
      await placed('d1')
      await ready('alice')
      expect(m.pve).not.toHaveBeenCalled()
      expect(m.change).not.toHaveBeenCalled()
    })
  })

  it('leaves out what is turned off, and a pool that is paused or being deleted', async () => {
    await prismaTest.vdiApp.update({ where: { id: 'a1' }, data: { enabled: false } })
    expect((await list()).map((a: any) => a.id)).toEqual(['a2'])
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { enabled: false } })
    expect(await list()).toEqual([])
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { enabled: true, deletingAt: new Date() } })
    expect(await list()).toEqual([])
  })

  it('stays under what a portal takes with 200 applications and their icons: the last ones come without', async () => {
    const icon = Buffer.alloc(6 * 1024, 7)
    for (const p of ['b1', 'b2', 'b3', 'b4']) {
      await pool({ id: p, name: p, type: 'apps' })
      await prismaTest.vdiApp.createMany({ data: Array.from({ length: 50 }, (_, i) => ({ id: `${p}-${i}`, poolId: p, alias: `pxc-${p}-${i}`, name: `${p} ${String(i).padStart(2, '0')}`, path: 'C:\\Hidden Folder\\x.exe', icon })) })
      await prismaTest.vdiAppEntitlement.createMany({ data: Array.from({ length: 50 }, (_, i) => ({ id: `${p}-${i}`, appId: `${p}-${i}`, vdiUserId: 'alice' })) })
    }
    const text = await (await brokerCall(apps.GET, { method: 'GET' })).text()
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(900 * 1024)
    const { data } = JSON.parse(text)
    expect(data).toHaveLength(202)
    const withIcon = data.filter((a: any) => a.name.startsWith('b')).map((a: any) => a.icon !== null)
    const first = withIcon.indexOf(false)
    expect(first).toBeGreaterThan(90)
    expect(withIcon.slice(first)).not.toContain(true)
  })
})

describe('POST /broker/v1/me/app-pools/{poolId}/connect', () => {
  it('opens a pool that blocks something only for a portal that holds a session to it', async () => {
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { printing: false } })
    await server(1)
    const old = await open()
    expect([old.status, await old.json()]).toEqual([409, { error: 'portal_outdated' }])
    expect(await openSessions()).toEqual([])
    expect((await ticket(await open({ enforces: ['redirections'] }))).redirections).toMatchObject({ clipboardToDesktop: true, printing: false })
  })

  it('names the server in a watermark that has it, and nowhere else', async () => {
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { watermark: ['machine', 'address'] } })
    await server(1)
    expect((await open({ enforces: ['redirections'] })).status).toBe(409)
    const { name } = await prismaTest.vdiDesktop.findUniqueOrThrow({ where: { id: 'd1' } })
    const { watermark, ...rest } = await ticket(await open({ enforces: ['redirections', 'watermark'] }))
    expect(watermark).toEqual({ user: null, machine: name, address: true, date: false })
    expect(JSON.stringify(rest)).not.toContain(name)
    said.length = 0 // read here
  })

  it('opens an application, then resumes, on the same place', async () => {
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { idleMinutes: 60 } })
    await server(1)
    const first = await ticket(await open())
    expect(first).toEqual({
      protocol: 'rdp', vdiSessionId: expect.any(String), host: '10.42.0.231', port: 3389, certFingerprint: FP, expiresAt: expect.any(Number),
      desktop: { id: 'd1', name: 'Office' }, app: { id: 'a1', name: 'Calc' }, remoteApp: { program: `||${CALC.alias}`, args: null, dir: null }, idleMinutes: 60,
      redirections: { clipboardToDesktop: true, clipboardFromDesktop: true, filesToDesktop: true, filesFromDesktop: true, printing: true },
      watermark: null,
    })
    expect(JSON.stringify(first)).not.toMatch(/alice|corp/i)
    const { serverAccountId, ...row } = await session(first.vdiSessionId)
    expect(row).toMatchObject({ desktopId: 'd1', vdiUserId: 'alice', portalId: 'portal-a', protocol: 'rdp', endedAt: null, apps: ['Calc'] })
    expect(await prismaTest.vdiServerAccount.findUnique({ where: { id: serverAccountId! } })).toMatchObject({ sid: ALICE, placeAt: expect.any(Date), usedAt: expect.any(Date), admittedAt: expect.any(Date) })
    expect(groups[28601]).toEqual(new Set([ALICE]))
    const [started] = await auditRows('vdi.session.start')
    expect(started).toMatchObject({ resourceId: 'd1', userEmail: 'alice@x.test', source: 'vdi-portal', details: { sessionId: first.vdiSessionId, app: 'Calc', windowsAccount: 'alice', windowsAccountSid: ALICE, domain: 'Corp' } })
    expect(await auditRows('vdi.server.account')).toEqual([expect.objectContaining({ userEmail: 'alice@x.test', source: 'vdi-portal', details: expect.objectContaining({ change: 'added', windowsAccountSid: ALICE }) })])

    const second = await ticket(await resume())
    expect(second).toMatchObject({ desktop: { id: 'd1', name: 'Office' }, app: null, remoteApp: { program: null, args: null, dir: null }, idleMinutes: 60 })
    expect(await openSessions()).toEqual([second.vdiSessionId])
    expect(await session(first.vdiSessionId)).toMatchObject({ closeReason: 'replaced' })
    expect((await session(second.vdiSessionId)).apps).toEqual([])
    // Let in once: nothing is asked of Windows again.
    expect(m.change).toHaveBeenCalledTimes(1)
    expect((await prismaTest.vdiDesktop.findUniqueOrThrow({ where: { id: 'd1' } })).state).toBe('ready')
  })

  it('takes over the sessions of the same person only, and only of this pool', async () => {
    await server(1)
    await placed('d1', BOB, 'bob', 's-bob')
    await placed('d1', ALICE, 'alice', 's-alice')
    await pool({ id: 'p2', name: 'other' })
    await desktop('mine', 28650, 'in_use', { poolId: 'p2', assignedVdiUserId: 'alice' })
    await prismaTest.vdiSession.create({ data: { id: 's-desktop', desktopId: 'mine', vdiUserId: 'alice', portalId: 'portal-b', protocol: 'rdp' } })
    const { vdiSessionId } = await ticket(await open())
    expect(await openSessions()).toEqual([vdiSessionId, 's-bob', 's-desktop'].toSorted())
    expect(await session('s-alice')).toMatchObject({ closeReason: 'replaced' })
  })

  it('counts their session as theirs once its account was deleted, and no other', async () => {
    await server(1)
    await server(2)
    await pool({ id: 'p2', name: 'other', type: 'apps' })
    await desktop('d3', 28650, 'ready', { poolId: 'p2' })
    await prismaTest.vdiSession.createMany({
      data: [['s-alice', 'd2', 'alice'], ['s-bob', 'd2', 'bob'], ['s-other', 'd3', 'alice']].map(([id, desktopId, vdiUserId]) => ({ id, desktopId, vdiUserId, portalId: 'portal-b', protocol: 'rdp' })),
    })
    expect(await answer(await open({ takeover: false }))).toEqual(refusal(409, 'session_elsewhere'))
    const { vdiSessionId } = await ticket(await open())
    expect(await openSessions()).toEqual([vdiSessionId, 's-bob', 's-other'].toSorted())
    expect(await session('s-alice')).toMatchObject({ closeReason: 'replaced' })
  })

  /** Somebody of another realm with the address of alice. */
  const otherRealm = async (emailsVerified: boolean) => {
    await prismaTest.vdiRealm.create({ data: { id: 'r-sso', tenantId: 'default', kind: 'oidc', name: 'sso', emailsVerified } })
    await prismaTest.vdiPortalRealm.create({ data: { portalId: 'portal-a', realmId: 'r-sso' } })
    await prismaTest.vdiUser.create({ data: { id: 'alice-sso', realmId: 'r-sso', tenantId: 'default', subject: 'kc-1', email: 'alice@x.test', emailVerified: true } })
    await right('e4', 'a1', { vdiUserId: 'alice-sso' })
    return { realm: 'r-sso', sub: 'kc-1' }
  }

  it('leaves the session of alice alone when somebody of a realm nobody vouches for has her address', async () => {
    await server(1)
    const sso = await otherRealm(false)
    const first = await ticket(await open())
    for (const body of [{}, { takeover: false }]) expect(await answer(await open(body, sso))).toEqual(refusal(409, 'windows_account_not_found'))
    expect(await openSessions()).toEqual([first.vdiSessionId])
    expect(await places()).toEqual([[first.desktop.id, ALICE]])
  })

  it('knows the same person by another realm: one place, and their own session taken over', async () => {
    await server(1)
    await server(2)
    const sso = await otherRealm(true)
    const first = await ticket(await open())
    expect(await answer(await open({ takeover: false }, sso))).toEqual(refusal(409, 'session_elsewhere'))
    const second = await ticket(await open({}, sso))
    expect(second.desktop.id).toBe(first.desktop.id)
    expect(await openSessions()).toEqual([second.vdiSessionId])
    expect(await places()).toEqual([[first.desktop.id, ALICE]])
  })

  it('leaves one open session of a person who opens from several devices at once', async () => {
    await server(1)
    await server(2)
    const tickets = await Promise.all(Array.from({ length: 4 }, async () => ticket(await open())))
    expect(new Set(tickets.map(t => t.desktop.id)).size).toBe(1)
    const left = await openSessions()
    expect(left).toHaveLength(1)
    expect(tickets.map(t => t.vdiSessionId)).toContain(left[0])
  })

  it('a console that reconnects does not count, nor keep, the session it held; another one is not taken', async () => {
    await server(1)
    const held = (await ticket(await open())).vdiSessionId
    const next = (await ticket(await resume({ takeover: false, replaces: held }))).vdiSessionId
    expect(await openSessions()).toEqual([next])
    expect(await answer(await resume({ takeover: false, replaces: held }))).toEqual(refusal(409, 'session_elsewhere'))
    expect(await openSessions()).toEqual([next])
  })

  it('is a bare 404 for a pool of desktops, paused, being deleted, unknown, or without a right; the route of the desktops is one for its pool', async () => {
    await server(1)
    await pool({ id: 'p2', name: 'desks', domainId: 'dom1' })
    await prismaTest.vdiEntitlement.createMany({ data: [{ id: 'x1', poolId: 'p2', vdiUserId: 'alice' }, { id: 'x2', poolId: 'p1', vdiUserId: 'alice' }] })
    const none = refusal(404, 'not_found')
    for (const poolId of ['p2', 'nope']) expect(await answer(await open({}, { params: { poolId } }))).toEqual(none)
    expect(await answer(await brokerCall(desktopConnect.POST, { params: { poolId: 'p1' }, body: { protocol: 'rdp', passwordFor: 'corp.test' } }))).toEqual(none)
    expect(await answer(await open({ appId: 'a2' }, { sub: 'bob' }))).toEqual(none)
    expect(await answer(await open({ appId: 'nope' }))).toEqual(none)
    for (const data of [{ enabled: false }, { enabled: true, deletingAt: new Date() }]) {
      await prismaTest.vdiPool.update({ where: { id: 'p1' }, data })
      expect(await answer(await open())).toEqual(none)
      expect(await answer(await resume())).toEqual(none)
    }
    expect(await places()).toEqual([])
    expect(ad.connections).toEqual([])
  })

  it('takes a body of the contract only', async () => {
    for (const body of [{ appId: '../x' }, { takeover: 'no' }, { replaces: 'bad id/..' }, { passwordFor: '' }, { start: true }, { appId: null }]) {
      expect(await answer(await open(body)), JSON.stringify(body)).toEqual(refusal(400, 'invalid_input'))
    }
  })

  describe('refusals: no ticket, and what is open on another device stays open', () => {
    beforeEach(async () => {
      await server(1)
      await placed('d1', BOB, 'bob', 's-bob')
      await placed('d1', ALICE, 'alice', 's-alice')
    })
    afterEach(async () => {
      expect(await openSessions()).toEqual(['s-alice', 's-bob'])
      expect(await prismaTest.vdiSession.count()).toBe(2)
    })
    /** Runs `then` while Windows is asked for the account, which it must be. */
    const during = async (then: () => Promise<unknown>) => {
      await prismaTest.vdiServerAccount.updateMany({ data: { admittedAt: null } })
      const real = m.change.getMockImplementation()!
      m.change.mockImplementationOnce(async (...a) => {
        await then()
        return real(...a)
      })
    }

    it('come in one order, what costs nothing first', async () => {
      const wrong = { passwordFor: 'other.test', takeover: false }
      ad.reset()
      vms[28601].addresses = ['192.168.1.5']
      const inside = m.change.getMockImplementation()!
      m.change.mockResolvedValue({ ok: false, detail: 'channel: win32_1311 0x80131501' })
      await prismaTest.vdiServerAccount.updateMany({ data: { admittedAt: null } })
      await change('d1', { publishedApps: holding(PAINT) })
      await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { desktopNetworks: [] } })
      await prismaTest.vdiAppEntitlement.delete({ where: { id: 'e1' } })
      const next = async (status: number, error: string) => expect(await answer(await open(wrong)), error).toEqual([status, expect.objectContaining({ error })])

      await next(404, 'not_found')
      await right('e1', 'a1')
      await next(409, 'pool_networks_missing')
      await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { desktopNetworks: ['10.42.0.224/27'] } })
      expect(ad.connections).toEqual([])
      await next(409, 'windows_account_not_found')
      ad.user('alice', 'alice@x.test')
      await next(409, 'windows_password_required')
      wrong.passwordFor = 'corp.test'
      await next(409, 'session_elsewhere')
      wrong.takeover = true
      expect(m.pve).not.toHaveBeenCalled()
      await next(409, 'app_not_ready')
      await change('d1', { publishedApps: holding(CALC) })
      vms[28601].name = 'another-vm'
      await next(409, 'apps_unavailable')
      vms[28601].name = 'srv-app-1'
      await next(409, 'address_not_in_pool_networks')
      expect(m.change).not.toHaveBeenCalled()
      vms[28601].addresses = ['10.42.0.231']
      await next(409, 'windows_domain_unreachable')
      m.change.mockImplementation(async (...a) => {
        await prismaTest.vdiPortalRealm.deleteMany({ where: { portalId: 'portal-a' } })
        return inside(...a)
      })
      await next(403, 'realm_not_served')
    })

    it('a password to ask for names the account, and reserves nothing', async () => {
      await prismaTest.vdiServerAccount.updateMany({ where: { sid: ALICE }, data: { placeAt: null, heldUntil: null } })
      await change('d1', { serverInfo: info() })
      for (const passwordFor of [undefined, null, 'corp.test.other']) {
        expect(await answer(await open({ passwordFor }))).toEqual([409, { error: 'windows_password_required', account: { username: 'alice', domain: 'corp.test' } }])
      }
      expect(await places()).toEqual([['d1', BOB]])
    })

    it('an address outside the networks is audited, without the name of the server', async () => {
      vms[28601].addresses = ['192.168.1.5']
      expect(await answer(await open())).toEqual(refusal(409, 'address_not_in_pool_networks'))
      const [row] = await auditRows('vdi.desktop.address_refused')
      expect(row).toMatchObject({ status: 'failure', resourceId: 'd1', resourceName: 'Office', details: { server: true, poolId: 'p1', vmid: 28601, addresses: ['192.168.1.5'] } })
    })

    it('Proxmox not saying whose VM it is, or an agent that says nothing: desktop_starting, on the rate of the retries', async () => {
      vms[28601].addresses = null
      // More than the 10 openings of a minute.
      for (let i = 0; i < 12; i++) expect(await answer(await open())).toEqual(refusal(409, 'desktop_starting'))
      m.pve.mockRejectedValue(new Error('PVE 595 no route to host'))
      expect(await answer(await open())).toEqual(refusal(409, 'desktop_starting'))
      expect(await places()).toEqual([['d1', ALICE], ['d1', BOB]])
    })

    it('a Windows too slow to let the account in: desktop_starting, and a line in the log', async () => {
      const real = AbortSignal.timeout.bind(AbortSignal)
      const time = new AbortController()
      vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => (ms > 30_000 && ms <= 35_000 ? time.signal : real(ms)))
      await prismaTest.vdiServerAccount.updateMany({ data: { admittedAt: null } })
      m.change.mockImplementation(async () => { time.abort(new DOMException('late', 'TimeoutError')); throw new Error('Cancelled') })
      expect(await answer(await open())).toEqual(refusal(409, 'desktop_starting'))
      expect(log.mock.calls.flat().join()).toMatch(/accounts on server d1 \(VMID 28601\).*no answer from Windows/)
    })

    it('what Windows refuses keeps its detail for the log', async () => {
      await prismaTest.vdiServerAccount.updateMany({ data: { admittedAt: null } })
      m.change.mockResolvedValueOnce({ ok: false, detail: 'domain: other_domain 0x80131501' })
      expect(await answer(await open())).toEqual(refusal(502, 'windows_account_failed'))
      expect(log.mock.calls.flat().join()).toContain('other_domain')
      m.change.mockImplementationOnce(async (_t, { add }) => ({ ok: true, removed: [], refused: {}, members: Object.fromEntries(add.map((a: any) => [a.sid, 'local_twin'])) }))
      expect(await answer(await open())).toEqual(refusal(409, 'windows_account_local_twin'))
    })

    describe('what changed while Windows was busy', () => {
      it('a right withdrawn: 404, for the application, and for a resume once none is left', async () => {
        await during(() => prismaTest.vdiAppEntitlement.delete({ where: { id: 'e1' } }))
        expect(await answer(await open())).toEqual(refusal(404, 'not_found'))
        await during(() => prismaTest.vdiAppEntitlement.deleteMany({ where: { vdiUserId: 'alice' } }))
        expect(await answer(await resume())).toEqual(refusal(404, 'not_found'))
      })

      it.each([['paused', { enabled: false }], ['being deleted', { deletingAt: new Date() }]])('a pool %s: 404, for an application and for a resume', async (_what, data) => {
        const now = () => prismaTest.vdiPool.update({ where: { id: 'p1' }, data })
        await during(now)
        expect(await answer(await open())).toEqual(refusal(404, 'not_found'))
        await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { enabled: true, deletingAt: null } })
        await during(now)
        expect(await answer(await resume())).toEqual(refusal(404, 'not_found'))
      })

      it('a portal that has left: nobody is cut off for it', async () => {
        const gone = new AbortController()
        vi.spyOn(portalRealms, 'portalServesRealm').mockImplementationOnce(async () => { gone.abort(); return true })
        expect(await answer(await open({}, { signal: gone.signal }))).toEqual(refusal(409, 'desktop_starting'))
      })

      it('groups that no longer give the right, or a user turned off: 404', async () => {
        await prismaTest.vdiAppEntitlement.update({ where: { id: 'e1' }, data: { vdiUserId: null, realmId: 'r-default', groupRef: 'cn=calc' } })
        await prismaTest.vdiUser.update({ where: { id: 'alice' }, data: { groups: ['cn=calc'] } })
        await during(() => prismaTest.vdiUser.update({ where: { id: 'alice' }, data: { groups: [] } }))
        expect(await answer(await open())).toEqual(refusal(404, 'not_found'))
        await prismaTest.vdiUser.update({ where: { id: 'alice' }, data: { groups: ['cn=calc'] } })
        await during(() => prismaTest.vdiUser.update({ where: { id: 'alice' }, data: { disabled: true } }))
        expect(await answer(await open())).toEqual(refusal(404, 'not_found'))
      })

      it('an application changed, which the server does not have so yet: app_not_ready', async () => {
        await during(() => prismaTest.vdiApp.update({ where: { id: 'a1' }, data: { path: 'C:\\Program Files\\Hidden Folder\\calc2.exe' } }))
        expect(await answer(await open())).toEqual(refusal(409, 'app_not_ready'))
      })

      it('a server that is no longer ready: apps_unavailable', async () => {
        await during(() => change('d1', { state: 'deleting' }))
        expect(await answer(await open())).toEqual(refusal(409, 'apps_unavailable'))
      })

      it('a place that is gone: desktop_starting, to begin again from the place', async () => {
        await during(() => prismaTest.vdiServerAccount.updateMany({ where: { sid: ALICE }, data: { placeAt: null } }))
        expect(await answer(await open())).toEqual(refusal(409, 'desktop_starting'))
      })

      it('a realm detached from the portal', async () => {
        await during(() => prismaTest.vdiPortalRealm.deleteMany({ where: { portalId: 'portal-a' } }))
        expect(await answer(await open())).toEqual(refusal(403, 'realm_not_served'))
      })

      it('a session opened elsewhere, for a console that does not take over', async () => {
        await prismaTest.vdiSession.update({ where: { id: 's-alice' }, data: { endedAt: new Date() } })
        await during(() => prismaTest.vdiSession.update({ where: { id: 's-alice' }, data: { endedAt: null } }))
        expect(await answer(await open({ takeover: false }))).toEqual(refusal(409, 'session_elsewhere'))
      })
    })
  })

  it('a realm detached, or a failure, once the session is there: it is ended, and the one of the other device goes on', async () => {
    await server(1)
    await placed('d1', ALICE, 'alice', 's-alice')
    const served = vi.spyOn(portalRealms, 'portalServesRealm')
    served.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    expect(await answer(await open())).toEqual(refusal(403, 'realm_not_served'))
    served.mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('database gone'))
    expect(await answer(await open())).toEqual(refusal(502, 'console_unavailable'))
    expect(await openSessions()).toEqual(['s-alice'])
    expect((await prismaTest.vdiSession.findMany({ where: { NOT: { id: 's-alice' } }, orderBy: { startedAt: 'asc' } })).map(s => s.closeReason)).toEqual(['disconnected', 'upstream_error'])
  })

  it('a right withdrawn from somebody new: 404, and the place it reserved is freed by itself', async () => {
    await server(1)
    const real = m.change.getMockImplementation()!
    m.change.mockImplementationOnce(async (...a) => {
      await prismaTest.vdiAppEntitlement.delete({ where: { id: 'e1' } })
      return real(...a)
    })
    expect(await answer(await open())).toEqual(refusal(404, 'not_found'))
    expect(await openSessions()).toEqual([])
    // As once its 3 minutes are over: nothing says that it was used.
    await prismaTest.vdiServerAccount.updateMany({ data: { heldUntil: new Date(Date.now() - 1_000) } })
    await freeUnused()
    expect(await places()).toEqual([])
  })

  it('a pool that is full: apps_full; one without a server: apps_unavailable', async () => {
    expect(await answer(await open())).toEqual(refusal(409, 'apps_unavailable'))
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { sessionsPerServer: 1 } })
    await server(1, { serverInfo: info([BOB]) })
    expect(await answer(await open())).toEqual(refusal(409, 'apps_full'))
    expect(m.pve).not.toHaveBeenCalled()
  })

  it('nothing left to resume: signed_out, and no place is taken', async () => {
    await server(1)
    expect(await answer(await resume())).toEqual(refusal(409, 'signed_out'))
    expect(await places()).toEqual([])
  })

  it('nothing to resume after an opening that never ended: signed_out, and its place still waits for the application', async () => {
    await server(1, {}, { addresses: null })
    expect(await answer(await open())).toEqual(refusal(409, 'desktop_starting'))
    const reserved = await prismaTest.vdiServerAccount.findFirstOrThrow()
    expect(reserved).toMatchObject({ desktopId: 'd1', placeAt: expect.any(Date), usedAt: null })
    vms[28601].addresses = ['10.42.0.231']
    expect(await answer(await resume())).toEqual(refusal(409, 'signed_out'))
    expect(await openSessions()).toEqual([])
    expect(await prismaTest.vdiServerAccount.findFirstOrThrow()).toEqual(reserved)
    expect((await ticket(await open())).desktop.id).toBe('d1')
  })

  it('resumes with a right left on another application of the pool', async () => {
    await server(1)
    await ticket(await open())
    await prismaTest.vdiAppEntitlement.delete({ where: { id: 'e1' } })
    expect((await ticket(await resume())).app).toBeNull()
  })

  it('a VM that is not ours does not hold back somebody new, reserved there or not; it does whoever was at work there', async () => {
    await server(1)
    await server(2, { serverInfo: info([BOB]) })
    vms[28601].name = 'another-vm'
    expect((await ticket(await open())).desktop.id).toBe('d2')
    expect(await places()).toEqual([['d2', ALICE]])
    await prismaTest.vdiSession.deleteMany()
    await prismaTest.vdiServerAccount.deleteMany()
    await placed('d1', ALICE)
    expect(await answer(await open())).toEqual(refusal(409, 'apps_unavailable'))
    expect(await places()).toEqual([['d1', ALICE]])
    await prismaTest.vdiServerAccount.updateMany({ data: { usedAt: null } })
    expect((await ticket(await open())).desktop.id).toBe('d2')
  })

  describe('a server that Proxmox says is off', () => {
    const off = (n: number) => { vms[28600 + n].status = 'stopped' }

    it('has nobody on it any more: its places are dropped, and another one opens', async () => {
      await server(1, { serverInfo: info([ALICE, BOB]) })
      await server(2)
      await placed('d1', ALICE)
      await placed('d1', BOB, 'bob')
      off(1)
      expect((await ticket(await open())).desktop.id).toBe('d2')
      expect(await places()).toEqual([['d2', ALICE]])
    })

    it('is left by somebody new too', async () => {
      await server(1)
      await server(2, { serverInfo: info([BOB]) })
      off(1)
      expect((await ticket(await open())).desktop.id).toBe('d2')
    })

    it('alone, or with another one that is off: desktop_starting while a pass starts it, on the rate of the retries', async () => {
      await server(1)
      await placed('d1', ALICE)
      off(1)
      for (let i = 0; i < 12; i++) expect(await answer(await open())).toEqual(refusal(409, 'desktop_starting'))
      expect(await places()).toEqual([])
      await server(2)
      off(2)
      m.pve.mockClear()
      expect(await answer(await open())).toEqual(refusal(409, 'desktop_starting'))
      expect(pveCalls('/status/current')).toHaveLength(2)
      expect(await places()).toEqual([])
      vms[28601].status = 'running'
      vms[28602].status = 'running'
      await ticket(await open())
    })

    it('that no pass starts, in maintenance: the refusal of the places', async () => {
      await server(1, { maintenanceAt: new Date() })
      await placed('d1', ALICE)
      off(1)
      expect(await answer(await open())).toEqual(refusal(409, 'apps_unavailable'))
      expect(await places()).toEqual([])
    })

    it('has nothing left to resume: signed_out', async () => {
      await server(1, { serverInfo: info([ALICE]) })
      await server(2)
      await placed('d1', ALICE)
      off(1)
      expect(await answer(await resume())).toEqual(refusal(409, 'signed_out'))
      expect(await places()).toEqual([])
    })

    it('is still waited for when the other one is another VM', async () => {
      await server(1)
      await server(2, { serverInfo: info([BOB]) })
      off(1)
      vms[28602].name = 'another-vm'
      expect(await answer(await open())).toEqual(refusal(409, 'desktop_starting'))
    })

    it('and lacks the application its person wants does not hold them back', async () => {
      await server(1, { publishedApps: holding(PAINT) })
      await server(2)
      await placed('d1', ALICE)
      expect(await answer(await open())).toEqual(refusal(409, 'app_not_ready'))
      expect(await places()).toEqual([['d1', ALICE]])
      off(1)
      expect((await ticket(await open())).desktop.id).toBe('d2')
    })

    it('is not waited for when it does not have the program', async () => {
      await server(1, { publishedApps: { [CALC.alias]: { digest: appDigest(CALC), present: false }, written: 1 } })
      await placed('d1', ALICE)
      off(1)
      expect(await answer(await open())).toEqual(refusal(409, 'apps_unavailable'))
    })
  })
})

describe('POST /broker/v1/me/sessions/{sessionId}/launch', () => {
  let id: string
  beforeEach(async () => {
    await server(1)
    id = (await ticket(await open())).vdiSessionId
  })

  it('gives the program of one more application, keeps its name and tells the audit', async () => {
    const res = await start(id, 'a2')
    const body = await res.json()
    expectContract('LaunchResponse', body)
    expect([res.status, body.data]).toEqual([200, { app: { id: 'a2', name: 'Paint' }, program: `||${PAINT.alias}` }])
    expect((await session(id)).apps).toEqual(['Calc', 'Paint'])
    const [row] = await auditRows('vdi.app.launch')
    expect(row).toMatchObject({ resourceType: 'vdi_app', resourceId: 'a2', resourceName: 'Paint', userEmail: 'alice@x.test', source: 'vdi-portal', details: { sessionId: id, poolId: 'p1', poolName: 'Office' } })
    expect(JSON.stringify(row)).not.toMatch(HIDDEN)
  })

  it('keeps 20 names, the same one once in a row, also when several come at once', async () => {
    await start(id, 'a1')
    expect((await session(id)).apps).toEqual(['Calc'])
    await Promise.all(['a2', 'a2', 'a2'].map(a => start(id, a)))
    expect((await session(id)).apps).toEqual(['Calc', 'Paint'])
    await prismaTest.vdiSession.update({ where: { id }, data: { apps: Array.from({ length: 20 }, (_, i) => `App ${i}`) } })
    await start(id, 'a1')
    expect((await session(id)).apps).toEqual([...Array.from({ length: 19 }, (_, i) => `App ${i + 1}`), 'Calc'])
  })

  it('needs the application on the server of the session, as it is now', async () => {
    await change('d1', { publishedApps: holding(CALC) })
    expect(await answer(await start(id, 'a2'))).toEqual(refusal(409, 'app_not_ready'))
    expect((await session(id)).apps).toEqual(['Calc'])
    expect(await auditRows('vdi.app.launch')).toEqual([])
  })

  it('is a bare 404 for an application of another pool or without a right, and for any session but an open one of the caller, by this portal, on a server', async () => {
    await pool({ id: 'p2', name: 'other', type: 'apps' })
    await prismaTest.vdiApp.create({ data: { id: 'b1', poolId: 'p2', ...CALC, alias: 'pxc-000000000009' } })
    await right('e9', 'b1')
    await change('d1', { publishedApps: holding(CALC, PAINT, { ...CALC, alias: 'pxc-000000000009' }) })
    const none = refusal(404, 'not_found')
    expect(await answer(await start(id, 'b1'))).toEqual(none)
    expect(await answer(await start(id, 'nope'))).toEqual(none)
    expect(await answer(await start(id, 'a1', { sub: 'bob' }))).toEqual(none)
    expect(await answer(await start(id, 'a1', { portalId: 'portal-b' }))).toEqual(none)
    expect(await answer(await start('nope'))).toEqual(none)
    await prismaTest.vdiAppEntitlement.delete({ where: { id: 'e2' } })
    expect(await answer(await start(id, 'a2'))).toEqual(none)
    await prismaTest.vdiSession.update({ where: { id }, data: { endedAt: new Date() } })
    expect(await answer(await start(id))).toEqual(none)
    await pool({ id: 'p3', name: 'desks' })
    await desktop('mine', 28650, 'in_use', { poolId: 'p3', assignedVdiUserId: 'alice' })
    await prismaTest.vdiSession.create({ data: { id: 'on-desktop', desktopId: 'mine', vdiUserId: 'alice', portalId: 'portal-a', protocol: 'rdp' } })
    expect(await answer(await start('on-desktop'))).toEqual(none)
    expect(await auditRows('vdi.app.launch')).toEqual([])
  })

  it('takes a body of the contract only, 30 times a minute', async () => {
    for (const body of [{}, { appId: '../x' }, { appId: 'a1', args: '/x' }]) expect(await answer(await brokerCall(launch.POST, { params: { sessionId: id }, body }))).toEqual(refusal(400, 'invalid_input'))
    for (let i = 0; i < 27; i++) expect((await start(id)).status).toBe(200)
    expect(await answer(await start(id))).toEqual(refusal(429, 'rate_limited'))
  })
})

describe('a sign-in refused to somebody who had rights', () => {
  const signIn = (groups: string[]) => brokerCall(resolve.POST, { body: { email: 'new@x.test', name: 'New', groups } })
  const alice = () => prismaTest.vdiUser.findUniqueOrThrow({ where: { id: 'alice' } })
  const out = () => accountsToTakeOut('p1', 'd1', [])
  /** What the session of another portal gets, whose rights are the groups that are kept. */
  const other = { portalId: 'portal-b' }
  const desk = () => brokerCall(desktopConnect.POST, { params: { poolId: 'p2' }, body: { protocol: 'rdp', passwordFor: 'corp.test' }, ...other })

  beforeEach(async () => {
    await server(1)
    await pool({ id: 'p2', name: 'desks', domainId: 'dom1', desktopNetworks: ['10.42.0.224/27'] })
    await prismaTest.vdiAppEntitlement.deleteMany({ where: { vdiUserId: 'alice' } })
    await right('g1', 'a1', { realmId: 'r-default', groupRef: 'cn=staff' })
    await prismaTest.vdiEntitlement.create({ data: { id: 'g2', poolId: 'p2', realmId: 'r-default', groupRef: 'cn=staff' } })
    await prismaTest.vdiUser.update({ where: { id: 'alice' }, data: { groups: ['cn=staff'] } })
  })

  it('takes them away everywhere: from their other portal session, and from the server', async () => {
    const { vdiSessionId } = await ticket(await open({}, other))
    expect(await out()).toEqual([])
    const before = await alice()
    expect(await answer(await signIn([' cn=guests ', 'cn=guests']))).toEqual(refusal(403, 'not_entitled'))
    const none = refusal(404, 'not_found')
    expect([await answer(await open({}, other)), await answer(await resume({}, other)), await answer(await start(vdiSessionId, 'a1', other)), await answer(await desk())]).toEqual([none, none, none, none])
    expect(await out()).toEqual([(await session(vdiSessionId)).serverAccountId])
    // The groups, and nothing else of a sign-in that was refused.
    expect(await alice()).toEqual({ ...before, groups: ['cn=guests'], updatedAt: expect.any(Date) })
    expect(await auditRows('vdi.portal.login')).toEqual([])
  })

  it('leaves one line in the log when it empties the groups, with how many there were and no name of theirs', async () => {
    await prismaTest.vdiUser.update({ where: { id: 'alice' }, data: { groups: ['cn=staff', 'cn=guests'] } })
    for (const _ of [1, 2]) expect(await answer(await signIn([' ']))).toEqual(refusal(403, 'not_entitled'))
    expect((await alice()).groups).toEqual([])
    expect(log.mock.calls.flat()).toEqual(['[vdi] groups of user alice (realm r-default) emptied by a refused sign-in through portal portal-a: 2 before, 0 after'])
  })

  it.each([
    ['was deleted since they were read', () => prismaTest.vdiUser.delete({ where: { id: 'alice' } })],
    ['had their groups emptied by another refusal since they were read', () => prismaTest.vdiUser.update({ where: { id: 'alice' }, data: { groups: [] } })],
  ])('says nothing of somebody who %s', async (_what, meanwhile) => {
    const read = await alice()
    await meanwhile()
    vi.spyOn(prismaTest.vdiUser, 'findUnique').mockResolvedValueOnce(read)
    expect(await answer(await signIn([]))).toEqual(refusal(403, 'not_entitled'))
    expect(log).not.toHaveBeenCalled()
  })

  it('says nothing in the log of groups that changed and are not empty, nor of somebody unknown', async () => {
    await signIn(['cn=guests'])
    expect(await answer(await brokerCall(resolve.POST, { sub: 'nobody', body: { email: 'x@x.test', name: 'X', groups: [] } }))).toEqual(refusal(403, 'not_entitled'))
    expect(log).not.toHaveBeenCalled()
  })

  it('keeps the groups it came with while the pools are paused: the rights are back with them', async () => {
    const { vdiSessionId } = await ticket(await open({}, other))
    await prismaTest.vdiUser.update({ where: { id: 'alice' }, data: { groups: ['cn=before'] } })
    await prismaTest.vdiPool.updateMany({ data: { enabled: false } })
    expect(await answer(await signIn([' cn=Staff ', 'cn=new']))).toEqual(refusal(403, 'not_entitled'))
    expect((await alice()).groups).toEqual(['cn=Staff', 'cn=new'])
    expect(await out()).toEqual([])
    await prismaTest.vdiPool.updateMany({ data: { enabled: true } })
    expect((await answer(await start(vdiSessionId, 'a1', other)))[0]).toBe(200)
    expect((await list(other)).map((a: any) => a.id)).toEqual(['a1'])
  })
})

describe('the other routes, for a session on a server', () => {
  let id: string
  beforeEach(async () => {
    await server(1)
    id = (await ticket(await open())).vdiSessionId
  })
  const mine = () => prismaTest.vdiServerAccount.findFirstOrThrow({ where: { sid: ALICE } })
  const report = (reason: string) => brokerCall(end.POST, { params: { sessionId: id }, body: { reason } })

  it('credentials: the account of the place, without a password, once', async () => {
    const res = await account(id)
    const body = await res.json()
    expectContract('CredentialsResponse', body)
    expect([res.headers.get('cache-control'), body.data]).toEqual(['no-store', { kind: 'domain', username: 'alice', domain: 'corp.test', netbios: 'CORP' }])
    expect(await answer(await account(id))).toEqual(refusal(409, 'credentials_used'))
    expect(await auditRows('vdi.session.credentials')).toHaveLength(1)
  })

  it('credentials: a bare 404 for anybody else, once the place is gone, or its account', async () => {
    const none = refusal(404, 'not_found')
    expect(await answer(await account(id, { sub: 'bob' }))).toEqual(none)
    expect(await answer(await account(id, { portalId: 'portal-b' }))).toEqual(none)
    const { placeAt } = await mine()
    await prismaTest.vdiServerAccount.updateMany({ data: { placeAt: null } })
    expect(await answer(await account(id))).toEqual(none)
    await prismaTest.vdiServerAccount.updateMany({ data: { placeAt } })
    await prismaTest.vdiServerAccount.deleteMany()
    expect(await answer(await account(id))).toEqual(none)
    expect((await session(id)).credentialsReadAt).toBeNull()
  })

  it('end: an account that Windows refused is asked for again at the next opening, and not after another end', async () => {
    expect((await report('exit')).status).toBe(204)
    id = (await ticket(await open())).vdiSessionId
    expect(m.change).toHaveBeenCalledTimes(1)
    expect((await report('auth_failed')).status).toBe(204)
    expect((await mine()).admittedAt).toBeNull()
    await ticket(await open())
    expect(m.change).toHaveBeenCalledTimes(2)
  })

  it('sessions: the name of the pool and the applications opened, never the server', async () => {
    await start(id, 'a2')
    const body = await (await brokerCall(sessions.GET, { method: 'GET' })).json()
    expectContract('SessionsResponse', body)
    expect(body.data).toEqual([expect.objectContaining({ id, desktopId: 'd1', desktopName: 'Office', poolId: 'p1', poolName: 'Office', apps: ['Calc', 'Paint'] })])
  })

  it('desktops and power: a server is reached by neither, even one a user was wrongly given; nobody is signed out of it', async () => {
    await prismaTest.vdiEntitlement.create({ data: { id: 'x1', poolId: 'p1', vdiUserId: 'alice' } })
    for (const wrong of [{}, { state: 'assigned', assignedVdiUserId: 'alice' }]) {
      await change('d1', wrong)
      m.pve.mockClear()
      for (const action of ['start', 'reboot', 'reset', 'logoff']) {
        expect(await answer(await brokerCall(power.POST, { params: { desktopId: 'd1' }, body: { action } }))).toEqual(refusal(404, 'not_found'))
      }
      expect((await (await brokerCall(desktops.GET, { method: 'GET' })).json()).data).toEqual([])
      _resetRateLimits()
    }
    expect(m.pve).not.toHaveBeenCalled()
    expect(m.logoff).not.toHaveBeenCalled()
    expect(await openSessions()).toEqual([id])
  })

  it('a place held by an open session is given to its owner again, not to somebody else', async () => {
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { sessionsPerServer: 1 } })
    await prismaTest.vdiServerAccount.updateMany({ data: { heldUntil: new Date(Date.now() - 60_000) } })
    await freeUnused()
    const app = await prismaTest.vdiApp.findUniqueOrThrow({ where: { id: 'a1' } })
    expect(await takePlace({ pool: { id: 'p1' }, person: { sid: BOB, accountName: 'bob', vdiUserId: 'bob' }, app })).toEqual({ ok: false, code: 'apps_full' })
  })
})
