/**
 * roadmap#285, RDP: opening a desktop over RDP and the one-shot account of its
 * session, through the real broker guard and the real rows. Proxmox and the
 * Windows of the desktop are fakes that keep their state.
 */
import fs from 'node:fs'
import path from 'node:path'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { prismaTest, testSchema, truncate } from '@/__tests__/setup/prisma-test'
import { callRoute } from '@/__tests__/setup/route-test'

import { ErrorBody } from '@/lib/vdi/broker/schemas'

import { desktop, guests, pool, resetVdi } from '../../../v1/vdi/__tests__/vdiFixtures'

const m = vi.hoisted(() => ({
  pve: vi.fn<(path: string, init?: any) => Promise<any>>(),
  waitForTask: vi.fn<(...a: any[]) => Promise<void>>(async () => {}),
  ensureAccount: vi.fn<(...a: any[]) => Promise<any>>(),
  ensureLinuxAccount: vi.fn<(...a: any[]) => Promise<any>>(),
  logoffLinux: vi.fn<(...a: any[]) => Promise<number>>(),
  allowDomainUser: vi.fn<(...a: any[]) => Promise<any>>(),
  logoff: vi.fn<(...a: any[]) => Promise<number>>(),
  os: vi.fn<(...a: any[]) => Promise<any>>(),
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
vi.mock('@/lib/proxmox/tasks', () => ({ waitForTask: m.waitForTask }))
vi.mock('@/lib/vdi/windowsGuest', () => ({ AGENT_SILENT: 'agent_silent', CHANNEL_DOWN: /^channel: /, LOCAL_TWIN: 'local_twin', ensureAccount: m.ensureAccount, allowDomainUser: m.allowDomainUser }))
vi.mock('@/lib/vdi/logoff', async (orig) => ({ ...(await orig<typeof import('@/lib/vdi/logoff')>()), logoffWindowsSessions: m.logoff, logoffLinuxSession: m.logoffLinux }))
vi.mock('@/lib/vdi/linuxGuest', async (orig) => ({ ...(await orig<typeof import('@/lib/vdi/linuxGuest')>()), ensureLinuxAccount: m.ensureLinuxAccount }))
vi.mock('@/lib/vdi/templateOs', () => ({ templateOs: m.os }))
vi.mock('@/lib/cache/inventoryCache', () => ({ setCachedGuestStatus: vi.fn() }))

process.env.VDI_BROKER_INTERNAL_TOKEN = 'tok-internal'
process.env.APP_SECRET = 'test-secret'

const { _impl: infra } = await import('@/lib/guestFileRestore/guestAddresses')
infra.infrastructureHosts = async () => ['10.42.0.101']
infra.localAddresses = () => ['127.0.0.1']
const { _impl: clock } = await import('@/lib/vdi/desktopAddress')
const { _agentTurns, inAgentTurn } = await import('@/lib/vdi/desktopVm')
const networks = await import('@/lib/vdi/networks')
const { decryptSecret } = await import('@/lib/crypto/secret')
const { _resetInfrastructure } = await import('@/lib/vdi/infrastructure')
const { _resetTraces } = await import('@/lib/vdi/log')
const { _resetGuard } = await import('@/lib/vdi/broker/guard')
const { _resetRateLimits } = await import('@/lib/vdi/broker/rateLimit')
const { FakeDirectory, makeAuthority, makeCertificate, sidBytes, testDomain } = await import('@/lib/vdi/__tests__/fakeDirectory')
const connect = await import('../me/pools/[poolId]/connect/route')
const credentials = await import('../me/sessions/[sessionId]/credentials/route')
const sessions = await import('../me/sessions/route')
const desktops = await import('../me/desktops/route')
const power = await import('../me/desktops/[desktopId]/power/route')

const SCHEMA = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'src/lib/vdi/broker/broker-v1.schema.json'), 'utf8'))
function expectContract(def: string, body: unknown) {
  const r = z.fromJSONSchema({ ...SCHEMA, $ref: `#/$defs/${def}` }).safeParse(body)
  expect(r.success, `${def}: ${JSON.stringify(r.error?.issues)}`).toBe(true)
}

type Opts = { signal?: AbortSignal; params?: Record<string, string>; body?: any; method?: 'GET' | 'POST'; sub?: string; portalId?: string }
function brokerCall(handler: any, o: Opts = {}) {
  const identity = { portalId: o.portalId ?? 'portal-a', usr: { realm: 'r-default', sub: o.sub ?? 'alice' }, ip: '203.0.113.7', ua: 'Mozilla/5.0 (portal user)' }
  return callRoute(o.signal ? (req, ctx) => handler(new Request(req, { signal: o.signal }), ctx) : handler, {
    params: o.params, body: o.body, method: o.method,
    headers: { 'x-pxc-broker-token': 'tok-internal', 'x-pxc-broker-identity': Buffer.from(JSON.stringify(identity)).toString('base64url') },
  })
}
const go = (body: any = {}, o: Opts = {}) => {
  skipped = 0
  return brokerCall(connect.POST, { params: { poolId: 'p1' }, body: { protocol: 'rdp', start: true, ...body }, ...o })
}
const account = (sessionId: string, o: Opts = {}) => brokerCall(credentials.POST, { params: { sessionId }, method: 'POST', ...o })
const answer = async (res: Response) => [res.status, await res.json()]
const refusal = (status: number, error: string) => [status, { error }]
const auditRows = (action: string) => prismaTest.auditLog.findMany({ where: { action }, orderBy: { timestamp: 'asc' } })
const openSessions = async () => (await prismaTest.vdiSession.findMany({ where: { endedAt: null } })).map(s => s.id)
const d1 = () => prismaTest.vdiDesktop.findUniqueOrThrow({ where: { id: 'd1' } })

const FP = `sha256:${'ab:'.repeat(31)}ab`
/** The desktop's VM: what Proxmox says of it, and its agent. */
const vm = { name: 'vdi-sales-1', node: 'pve1', status: 'running', uptime: 86_400, addresses: ['10.42.0.230'] as string[] | null }
const windows = new Map<string, { name: string; password: string }>()
let log: any
/** What the fake waits added to the clock, in the current request. */
let skipped = 0

beforeEach(async () => {
  Object.assign(vm, { name: 'vdi-sales-1', node: 'pve1', status: 'running', uptime: 86_400, addresses: ['10.42.0.230'] })
  windows.clear()
  Object.values(m).forEach(f => f.mockReset())
  m.pve.mockImplementation(async p => {
    if (p.startsWith('/cluster/resources')) return [{ vmid: 28601, node: vm.node, name: vm.name, type: 'qemu', status: vm.status }]
    if (!p.startsWith(`/nodes/${vm.node}/`)) throw new Error(`PVE 500 ${p}: {"message":"Configuration file 'nodes/pve1/qemu-server/28601.conf' does not exist\\n"}`)
    if (p.endsWith('/status/current')) return { name: vm.name, status: vm.status, uptime: vm.uptime }
    if (p.endsWith('/status/start')) { Object.assign(vm, { status: 'running', uptime: 1 }); return 'UPID:pve1:start' }
    if (p.endsWith('/agent/network-get-interfaces')) {
      if (!vm.addresses) throw new Error('PVE 500 QEMU guest agent is not running')
      return { result: [{ name: 'Ethernet', 'ip-addresses': vm.addresses.map(ip => ({ 'ip-address': ip, 'ip-address-type': 'ipv4' })) }] }
    }
    throw new Error(`unexpected call ${p}`)
  })
  m.ensureAccount.mockImplementation(async (_t, i) => {
    const known = windows.get(i.marker)
    if (known && i.resetPassword) known.password = i.password
    if (!known) windows.set(i.marker, { name: i.names[0], password: i.password })
    return { ok: true, name: windows.get(i.marker)!.name }
  })
  m.os.mockResolvedValue({ type: 'windows', name: 'Windows' })
  skipped = 0
  vi.spyOn(clock, 'now').mockImplementation(() => Date.now() + skipped)
  vi.spyOn(clock, 'sleep').mockImplementation(async ms => { skipped += ms })
  log = vi.spyOn(console, 'error').mockImplementation(() => {})
  _resetGuard()
  _resetTraces()
  _resetRateLimits()
  _resetInfrastructure()
  await resetVdi()
  await truncate(['vdi_portals', 'audit_logs'])
  await prismaTest.vdiPortal.createMany({ data: ['portal-a', 'portal-b'].map(id => ({ id, name: id, publicKey: 'k' })) })
  await prismaTest.vdiPortalRealm.createMany({ data: ['portal-a', 'portal-b'].map(portalId => ({ portalId, realmId: 'r-default' })) })
  await pool({ desktopNetworks: ['10.42.0.224/27'] })
  await prismaTest.vdiEntitlement.create({ data: { id: 'e1', poolId: 'p1', vdiUserId: 'alice' } })
  await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'alice', rdpCertFingerprint: FP, machineSid: 'S-1-5-21-1-2-3' })
})
afterEach(() => { vi.restoreAllMocks() })

describe('connect, protocol rdp', () => {
  it('answers a ticket of the contract: address, port, the stored certificate, and no account', async () => {
    const before = Date.now()
    const res = await go()
    expect(res.status).toBe(200)
    const body = await res.json()
    expectContract('ConnectResponse', body)
    const [id] = await openSessions()
    expect(body.data).toEqual({
      protocol: 'rdp', vdiSessionId: id, host: '10.42.0.230', port: 3389, remoteApp: null, certFingerprint: FP,
      expiresAt: expect.any(Number), desktop: { id: 'd1', name: 'vdi-sales-1' }, app: null, idleMinutes: null,
      redirections: { clipboardToDesktop: true, clipboardFromDesktop: true, filesToDesktop: true, filesFromDesktop: true, printing: true },
      watermark: null,
    })
    expect(body.data.expiresAt).toBeGreaterThan(before)
    expect(await prismaTest.vdiSession.findUnique({ where: { id } })).toMatchObject({ protocol: 'rdp', portalId: 'portal-a', vdiUserId: 'alice' })
    expect((await d1()).windowsAccount).toBe('alice')
  })

  it('says after how long without any input the portal cuts the session', async () => {
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { idleMinutes: 30 } })
    const body = await (await go()).json()
    expectContract('ConnectResponse', body)
    expect(body.data.idleMinutes).toBe(30)
  })

  it('gives what the pool lets in and out to a portal that holds a session to it, and opens nothing for another', async () => {
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { clipboardFromDesktop: false, filesFromDesktop: false } })
    const old = await go()
    expect([old.status, await old.json()]).toEqual([409, { error: 'portal_outdated' }])
    expect(await openSessions()).toEqual([])
    const body = await (await go({ enforces: ['redirections'] })).json()
    expectContract('ConnectResponse', body)
    expect(body.data.redirections).toEqual({ clipboardToDesktop: true, clipboardFromDesktop: false, filesToDesktop: true, filesFromDesktop: false, printing: true })
    expect((await go({ enforces: ['watermarks'] })).status).toBe(400)
  })

  it('says what to write over the session, to a portal that does', async () => {
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { watermark: ['user', 'machine', 'date'] } })
    for (const enforces of [undefined, ['redirections']]) {
      const old = await go(enforces && { enforces })
      expect([old.status, await old.json()]).toEqual([409, { error: 'portal_outdated' }])
    }
    const body = await (await go({ enforces: ['watermark'] })).json()
    expectContract('ConnectResponse', body)
    expect(body.data.watermark).toEqual({ user: expect.stringMatching(/alice/i), machine: body.data.desktop.name, address: false, date: true })
  })

  describe('while ProxCenter signs the last session out, or shuts the desktop down', () => {
    const closing = (ago: number, more: Record<string, unknown> = {}) => prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { closingAt: new Date(Date.now() - ago), ...more } })

    it('has the portal ask again, and touches nothing', async () => {
      await closing(1_000)
      const res = await go()
      expect([res.status, await res.json()]).toEqual([409, { error: 'desktop_starting' }])
      expect(await openSessions()).toEqual([])
      expect(m.ensureAccount).not.toHaveBeenCalled()
      expect((await d1()).closingAt).not.toBeNull()
    })

    it.each([
      ['is off by now', { status: 'stopped' }, 1_000], ['was started since', { uptime: 5 }, 60_000], ['was left by a process that is gone', {}, 4 * 60_000],
    ])('opens one that %s', async (_what, now, ago) => {
      Object.assign(vm, now)
      await closing(ago)
      expect((await go()).status).toBe(200)
      expect(await d1()).toMatchObject({ state: 'in_use', closingAt: null })
    })

    it.each([
      ['begins', { closingAt: new Date() }], ['is over', { signedOutAt: new Date(), closingAt: null }],
    ])('has the portal ask again when that %s while the desktop is made ready', async (_what, data) => {
      m.ensureAccount.mockImplementationOnce(async () => { await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data }); return { ok: true, name: 'alice' } })
      const res = await go()
      expect([res.status, await res.json()]).toEqual([409, { error: 'desktop_starting' }])
      expect(await openSessions()).toEqual([])
    })
  })

  it('ends the session of another device once everything else is right', async () => {
    await prismaTest.vdiSession.create({ data: { id: 'other', desktopId: 'd1', vdiUserId: 'alice', portalId: 'portal-b', protocol: 'rdp' } })
    m.ensureAccount.mockImplementationOnce(async () => { expect(await openSessions()).toEqual(['other']); return { ok: true, name: 'alice' } })
    const { data } = await (await go()).json()
    expect(await openSessions()).toEqual([data.vdiSessionId])
    expect(await prismaTest.vdiSession.findUnique({ where: { id: 'other' } })).toMatchObject({ closeReason: 'replaced' })
  })

  it('hands out and starts a prepared desktop, and waits for its address', async () => {
    await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { state: 'ready', assignedVdiUserId: null } })
    Object.assign(vm, { status: 'stopped', addresses: null })
    vi.mocked(clock.sleep).mockImplementationOnce(async () => {}).mockImplementationOnce(async () => { vm.addresses = ['10.42.0.231'] })
    const res = await go()
    expect((await res.json()).data.host).toBe('10.42.0.231')
    expect(m.pve).toHaveBeenCalledWith('/nodes/pve1/qemu/28601/status/start', expect.anything())
    expect(await auditRows('vdi.desktop.assign')).toHaveLength(1)
  })

  describe('refusals: no ticket, and the session on another device stays open', () => {
    beforeEach(async () => {
      await prismaTest.vdiSession.create({ data: { id: 'other', desktopId: 'd1', vdiUserId: 'alice', portalId: 'portal-b', protocol: 'rdp' } })
    })
    afterEach(async () => {
      expect(await openSessions()).toEqual(['other'])
      expect(await prismaTest.vdiSession.count()).toBe(1)
    })
    const calls = (end: string) => m.pve.mock.calls.filter(c => c[0].endsWith(end)).length

    it('a pool without networks: pool_networks_missing, before any desktop is handed out', async () => {
      await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { state: 'ready', assignedVdiUserId: null } })
      await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { desktopNetworks: [] } })
      expect(await answer(await go())).toEqual(refusal(409, 'pool_networks_missing'))
      expect((await d1()).assignedVdiUserId).toBeNull()
      expect(m.pve).not.toHaveBeenCalled()
    })

    it('a desktop never prepared: desktop_not_prepared, whether held or the only free one, and nothing is started', async () => {
      await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { rdpCertFingerprint: null } })
      expect(await answer(await go())).toEqual(refusal(409, 'desktop_not_prepared'))
      await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { state: 'ready', assignedVdiUserId: null } })
      expect(await answer(await go())).toEqual(refusal(409, 'desktop_not_prepared'))
      expect((await d1()).assignedVdiUserId).toBeNull()
      expect(m.pve).not.toHaveBeenCalled()
    })

    it('another VM under the VMID while the inventory shows the old name: desktop_unavailable, its agent never asked', async () => {
      guests.set(28601, { name: 'vdi-sales-1', node: 'pve1', status: 'running', template: false })
      vm.name = 'other-tenant-db'
      expect(await answer(await go())).toEqual(refusal(409, 'desktop_unavailable'))
      expect(m.pve).toHaveBeenCalledTimes(1)
      expect(m.ensureAccount).not.toHaveBeenCalled()
    })

    it('a silent agent, just started or running, asked to start or not: desktop_starting', async () => {
      Object.assign(vm, { status: 'stopped', addresses: null })
      expect(await answer(await go())).toEqual(refusal(409, 'desktop_starting'))
      expect(calls('/network-get-interfaces')).toBeGreaterThan(5)
      m.pve.mockClear()
      vm.uptime = 86_400
      expect(await answer(await go({ start: false }))).toEqual(refusal(409, 'desktop_starting'))
      expect(calls('/network-get-interfaces')).toBe(1)
      expect(m.ensureAccount).not.toHaveBeenCalled()
    })

    it('a console reconnecting on a desktop that is off: desktop_off', async () => {
      vm.status = 'stopped'
      expect(await answer(await go({ start: false }))).toEqual(refusal(409, 'desktop_off'))
      expect(calls('/status/start')).toBe(0)
    })

    it('a start that Proxmox refuses is desktop_start_failed, one that only takes long desktop_starting', async () => {
      vm.status = 'stopped'
      m.waitForTask.mockRejectedValueOnce(new Error('PVE task failed: no memory'))
      expect(await answer(await go())).toEqual(refusal(502, 'desktop_start_failed'))
      vm.status = 'stopped'
      m.waitForTask.mockRejectedValueOnce(new Error('PVE task timed out after 30s'))
      expect(await answer(await go())).toEqual(refusal(409, 'desktop_starting'))
    })

    it('Proxmox not saying whose VM it is: desktop_starting, and nothing is started', async () => {
      m.pve.mockRejectedValue(new Error('PVE 595 /nodes/pve1/qemu/28601/status/current: no route to host'))
      expect(await answer(await go())).toEqual(refusal(409, 'desktop_starting'))
      expect(calls('/status/start')).toBe(0)
      expect(m.ensureAccount).not.toHaveBeenCalled()
    })

    it('an address outside the networks on a desktop that has just started is not final: DHCP may be late', async () => {
      Object.assign(vm, { status: 'stopped', addresses: ['192.168.1.5'] })
      expect(await answer(await go())).toEqual(refusal(409, 'desktop_starting'))
      vm.uptime = 179
      expect(await answer(await go())).toEqual(refusal(409, 'desktop_starting'))
      expect(await auditRows('vdi.desktop.address_refused')).toEqual([])
      vm.uptime = 180
      expect(await answer(await go())).toEqual(refusal(409, 'address_not_in_pool_networks'))
      expect(await auditRows('vdi.desktop.address_refused')).toHaveLength(1)
      expect(m.ensureAccount).not.toHaveBeenCalled()
    })

    describe('leaves a trace of a start without a usable address: one line, and no audit row', () => {
      const lines = () => log.mock.calls.flat().filter((l: string) => l.includes('desktop d1 (VMID 28601)'))
      afterEach(async () => {
        expect(await auditRows('vdi.desktop.address_refused')).toEqual([])
        expect(lines().join()).not.toMatch(/alice/i)
      })

      it('the addresses held back, again when they change', async () => {
        Object.assign(vm, { status: 'stopped', addresses: ['192.168.1.5'] })
        for (let i = 0; i < 3; i++) expect(await answer(await go())).toEqual(refusal(409, 'desktop_starting'))
        expect(lines()).toEqual([expect.stringMatching(/not in the networks .*192\.168\.1\.5$/)])
        vm.addresses = ['192.168.7.5']
        await go()
        expect(lines()).toHaveLength(2)
      })

      it('an agent that stays silent, not one of a Windows that is still starting', async () => {
        Object.assign(vm, { status: 'stopped', addresses: null })
        await go()
        vm.uptime = 119
        await go()
        expect(lines()).toEqual([])
        for (const uptime of [120, 150, 86_400]) {
          vm.uptime = uptime
          expect(await answer(await go())).toEqual(refusal(409, 'desktop_starting'))
        }
        expect(lines()).toEqual([expect.stringMatching(/no address/)])
      })
    })

    describe('leaves a trace of a Windows that has no time to answer for the account', () => {
      const lines = () => log.mock.calls.flat().filter((l: string) => l.includes('desktop d1 (VMID 28601)'))
      /** The account step is under way when `end` ends the request. */
      const cut = async (o: Opts, end: () => void) => {
        m.ensureAccount.mockImplementation(async () => { end(); throw new Error('Cancelled') })
        expect(await answer(await go({}, o))).toEqual(refusal(409, 'desktop_starting'))
        await vi.waitFor(() => expect(_agentTurns()).toBe(0))
      }
      const deadline = async () => {
        const time = new AbortController()
        const real = AbortSignal.timeout.bind(AbortSignal)
        const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => (ms > 30_000 && ms <= 35_000 ? time.signal : real(ms)))
        await cut({}, () => time.abort(new DOMException('late', 'TimeoutError')))
        spy.mockRestore()
      }

      it('one line for a desktop up for long, whoever asks again, without the name of the user', async () => {
        for (let i = 0; i < 3; i++) await deadline()
        expect(lines()).toEqual([expect.stringMatching(/^\[vdi\] Windows account of desktop d1 \(VMID 28601\): .*no answer/)])
        expect(lines().join()).not.toMatch(/alice/i)
      })

      it('none for one that has just started, nor for a portal that has left', async () => {
        vm.uptime = 119
        await deadline()
        vm.uptime = 86_400
        const left = new AbortController()
        await cut({ signal: left.signal }, () => left.abort())
        expect(lines()).toEqual([])
      })
    })

    it('an address outside the networks, or of the infrastructure: address_not_in_pool_networks, audited', async () => {
      await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { desktopNetworks: ['10.42.0.0/24'] } })
      for (const address of ['192.168.1.5', '10.42.0.101']) {
        vm.addresses = [address]
        expect(await answer(await go())).toEqual(refusal(409, 'address_not_in_pool_networks'))
      }
      const rows = await auditRows('vdi.desktop.address_refused')
      expect(rows.map(r => (r.details as any).addresses)).toEqual([['192.168.1.5'], ['10.42.0.101']])
      expect(rows[0]).toMatchObject({ status: 'failure', resourceId: 'd1', userEmail: 'alice@x.test', source: 'vdi-portal', details: { networks: ['10.42.0.0/24'], poolId: 'p1', vmid: 28601 } })
      expect(m.ensureAccount).not.toHaveBeenCalled()
    })

    it('an address the provider does not allow the tenant, or cannot tell: the same refusal', async () => {
      const allows = vi.spyOn(networks, 'tenantAllowsAddress')
      allows.mockResolvedValueOnce(false)
      expect(await answer(await go())).toEqual(refusal(409, 'address_not_in_pool_networks'))
      allows.mockRejectedValueOnce(new Error('db down'))
      expect(await answer(await go())).toEqual(refusal(409, 'address_not_in_pool_networks'))
      expect(allows).toHaveBeenCalledWith('default', '10.42.0.230')
      expect(await auditRows('vdi.desktop.address_refused')).toHaveLength(2)
      expect(m.ensureAccount).not.toHaveBeenCalled()
    })

    it('an account Windows refuses: 502 windows_account_failed, the detail in the log only', async () => {
      m.ensureAccount.mockResolvedValue({ ok: false, detail: 'create: AccessDenied 0x5' })
      expect(await answer(await go())).toEqual(refusal(502, 'windows_account_failed'))
      expect(log.mock.calls.flat().join()).toContain('AccessDenied')
    })

    it('a Windows too slow to make the account within the request: desktop_starting', async () => {
      const real = AbortSignal.timeout.bind(AbortSignal)
      const time = new AbortController()
      vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => (ms > 30_000 && ms <= 35_000 && !time.signal.aborted ? time.signal : real(ms)))
      m.ensureAccount.mockImplementation(async () => { time.abort(new DOMException('late', 'TimeoutError')); throw new Error('Cancelled') })
      expect(await answer(await go())).toEqual(refusal(409, 'desktop_starting'))
      expect((await d1()).windowsPasswordEnc).not.toBeNull()
    })

    it('a deadline that cuts the comparison of the address short is no refused address', async () => {
      const real = AbortSignal.timeout.bind(AbortSignal)
      const time = new AbortController()
      vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => (ms > 30_000 && ms <= 35_000 ? time.signal : real(ms)))
      vi.spyOn(infra, 'infrastructureHosts').mockImplementationOnce(async () => { time.abort(new DOMException('late', 'TimeoutError')); return [] })
      expect(await answer(await go())).toEqual(refusal(409, 'desktop_starting'))
      // The answer does not wait for the work it cut short: let that end.
      await inAgentTurn('d1', new AbortController().signal, async () => {})
      expect(await auditRows('vdi.desktop.address_refused')).toEqual([])
    })

    it('the portal leaving while Windows makes the account: the session on the other device goes on', async () => {
      const left = new AbortController()
      m.ensureAccount.mockImplementationOnce(async () => { left.abort(); throw new Error('Cancelled') })
      await go({}, { signal: left.signal })
      // Also when Windows had just finished.
      const late = new AbortController()
      m.ensureAccount.mockImplementationOnce(async () => { late.abort(); return { ok: true, name: 'alice' } })
      await go({}, { signal: late.signal })
      await inAgentTurn('d1', new AbortController().signal, async () => {})
      expect(m.ensureAccount).toHaveBeenCalledTimes(2)
    })

    it('the portal leaving before the start: the VM is not started for nobody', async () => {
      const left = new AbortController()
      vm.status = 'stopped'
      const answers = m.pve.getMockImplementation()!
      m.pve.mockImplementation(async (p, init) => { const a = await answers(p, init); left.abort(); return a })
      await go({}, { signal: left.signal })
      expect(calls('/status/start')).toBe(0)
      expect(vm.status).toBe('stopped')
    })

    it('a realm detached while the account was made: nothing is opened', async () => {
      m.ensureAccount.mockImplementationOnce(async () => {
        await prismaTest.vdiPortalRealm.deleteMany({ where: { portalId: 'portal-a' } })
        return { ok: true, name: 'alice' }
      })
      expect(await answer(await go())).toEqual(refusal(403, 'realm_not_served'))
    })

    it('another open session, for a console reconnecting on its own: session_elsewhere, the VM left alone', async () => {
      expect(await answer(await go({ takeover: false }))).toEqual(refusal(409, 'session_elsewhere'))
      expect(m.pve).not.toHaveBeenCalled()
    })
  })

  it('waits, on the second call of a cold start too, for the address DHCP gives after the first IPv6 one', async () => {
    Object.assign(vm, { uptime: 70, addresses: ['2001:db8::10'] })
    vi.mocked(clock.sleep).mockImplementationOnce(async () => { vm.addresses = ['2001:db8::10', '10.42.0.230'] })
    expect((await (await go()).json()).data.host).toBe('10.42.0.230')
    expect(await auditRows('vdi.desktop.address_refused')).toEqual([])
    // Up for long, there is nothing left to wait for.
    Object.assign(vm, { uptime: 200, addresses: ['2001:db8::10'] })
    vi.mocked(clock.sleep).mockClear()
    expect(await answer(await go())).toEqual(refusal(409, 'address_not_in_pool_networks'))
    expect(clock.sleep).not.toHaveBeenCalled()
  })

  it('asks Windows again when Proxmox is slow or cut, and opens', async () => {
    m.ensureAccount.mockRejectedValueOnce(new Error('The operation was aborted due to timeout')).mockRejectedValueOnce(new Error('PVE 596 /nodes/pve1/qemu/28601/agent/exec: Connection timed out'))
    expect((await go()).status).toBe(200)
    expect(m.ensureAccount).toHaveBeenCalledTimes(3)
  })

  it('keeps a trace of a Windows password put back, and of a doubt about it, never of what else the guest says', async () => {
    const trace = async (warning: string) => {
      log.mockClear()
      m.ensureAccount.mockResolvedValueOnce({ ok: true, name: 'alice', warning })
      const { data } = await (await go()).json()
      const row = (await auditRows('vdi.session.start')).find(r => (r.details as any).sessionId === data.vdiSessionId)!
      return { logged: log.mock.calls.flat(), audited: (row.details as any).warning }
    }
    expect(await trace('password_reset')).toEqual({ logged: [expect.stringMatching(/desktop d1 .*: password_reset$/)], audited: 'password_reset' })
    expect(await trace('password_not_checked_1326')).toEqual({ logged: [expect.stringMatching(/desktop d1 .*: password_not_checked_1326$/)], audited: undefined })
    expect(await trace('password_reset for alice')).toEqual({ logged: [expect.stringMatching(/desktop d1 .*: unknown_warning$/)], audited: undefined })
  })

  it('finds the desktop on the node it moved to, and remembers it', async () => {
    vm.node = 'pve2'
    expect((await go()).status).toBe(200)
    expect((await d1()).node).toBe('pve2')
    expect(m.pve.mock.calls.map(c => c[0]).filter(p => p.includes('/agent/'))).toEqual(['/nodes/pve2/qemu/28601/agent/network-get-interfaces'])
    expect(m.ensureAccount.mock.calls[0][0].node).toBe('pve2')
  })

  it('a silent guest is asked for 3 min twice in a row, not for ever, and still opens once it answers', async () => {
    vm.addresses = null
    for (let i = 0; i < 72; i++) expect((await (await go()).json()).error).toBe('desktop_starting')
    let res = await go()
    for (let i = 0; i < 20 && res.status === 409; i++) res = await go()
    expect(await answer(res)).toEqual(refusal(429, 'rate_limited'))
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0)
    vm.addresses = ['10.42.0.230']
    expect((await go()).status).toBe(200)
  })

  it('can be asked every 5 s for 3 min while the desktop starts; other answers still count', async () => {
    vm.addresses = null
    for (let i = 0; i < 36; i++) expect((await go()).status).toBe(409)
    vm.addresses = ['192.168.1.5']
    for (let i = 0; i < 10; i++) expect((await (await go()).json()).error).toBe('address_not_in_pool_networks')
    expect((await go()).status).toBe(429)
  })

  it('makes one call to the agent of a desktop at a time: two connects, and a sign-out', async () => {
    let running = 0
    let most = 0
    const alone = async <T>(result: T) => {
      most = Math.max(most, ++running)
      await new Promise(r => setTimeout(r, 20))
      running--
      return result
    }
    m.ensureAccount.mockImplementation(async () => alone({ ok: true, name: 'alice' }))
    m.logoff.mockImplementation(async () => alone(1))
    const all = await Promise.all([go(), go(), brokerCall(power.POST, { params: { desktopId: 'd1' }, body: { action: 'logoff' } })])
    expect(all.map(r => r.status)).toEqual([200, 200, 200])
    expect(m.ensureAccount).toHaveBeenCalledTimes(2)
    expect(most).toBe(1)
  })

  it('opens a desktop whose start ended with a warning: Proxmox started it', async () => {
    vm.status = 'stopped'
    const { waitForTask } = await vi.importActual<typeof import('@/lib/proxmox/tasks')>('@/lib/proxmox/tasks')
    m.waitForTask.mockImplementation(waitForTask as any)
    const answers = m.pve.getMockImplementation()!
    m.pve.mockImplementation(async (p, init) => (p.includes('/tasks/') ? { status: 'stopped', exitstatus: 'WARNINGS: 1' } : answers(p, init)))
    expect((await go()).status).toBe(200)
  })
})

describe('a Linux desktop', () => {
  const logoff = () => brokerCall(power.POST, { params: { desktopId: 'd1' }, body: { action: 'logoff' } })
  beforeEach(async () => {
    await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { machineSid: '0123456789abcdef0123456789abcdef' } })
    m.ensureLinuxAccount.mockImplementation(async (_t, i) => ({ ok: true, name: i.names[0], signedOut: false }))
    m.logoffLinux.mockResolvedValue(1)
  })
  afterEach(() => {
    expect(m.ensureAccount).not.toHaveBeenCalled()
    expect(m.logoff).not.toHaveBeenCalled()
  })

  it('opens like a Windows one, and gives the account of its session', async () => {
    const res = await go()
    const body = await res.json()
    expectContract('ConnectResponse', body)
    expect(body.data).toMatchObject({ protocol: 'rdp', host: '10.42.0.230', certFingerprint: FP })
    const { password, start } = m.ensureLinuxAccount.mock.calls[0][1]
    expect(start).toBe(true)
    expect((await (await account(body.data.vdiSessionId)).json()).data).toEqual({ kind: 'managed', username: 'alice', password })
  })

  it('whose user signed out: signed_out for a console that reconnects, nothing opened nor closed, no line in the log; opened again when asked', async () => {
    await prismaTest.vdiSession.create({ data: { id: 'mine', desktopId: 'd1', vdiUserId: 'alice', portalId: 'portal-a', protocol: 'rdp' } })
    m.ensureLinuxAccount.mockImplementation(async (_t, i) => ({ ok: true, name: 'alice', signedOut: !i.start }))
    const res = await go({ start: false, takeover: false, replaces: 'mine' })
    const body = await res.json()
    expect([res.status, body]).toEqual(refusal(409, 'signed_out'))
    expect(ErrorBody.safeParse(body).success).toBe(true)
    expect(await openSessions()).toEqual(['mine'])
    expect(log).not.toHaveBeenCalled()
    expect((await go()).status).toBe(200)
  })

  it('that is not ready in time: desktop_starting, and a trace that names Linux', async () => {
    const real = AbortSignal.timeout.bind(AbortSignal)
    const time = new AbortController()
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => (ms > 30_000 && ms <= 35_000 ? time.signal : real(ms)))
    m.ensureLinuxAccount.mockImplementation(async () => { time.abort(new DOMException('late', 'TimeoutError')); return { ok: false, detail: 'agent_silent' } })
    expect(await answer(await go())).toEqual(refusal(409, 'desktop_starting'))
    await vi.waitFor(() => expect(_agentTurns()).toBe(0))
    expect(log.mock.calls.flat().join()).toContain('Linux account of desktop d1 (VMID 28601)')
  })

  it('that says why it is not ready: the trace says it, once, and not that nothing answered', async () => {
    const real = AbortSignal.timeout.bind(AbortSignal)
    let time = new AbortController()
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => (ms > 30_000 && ms <= 35_000 ? time.signal : real(ms)))
    for (const _ of [1, 2]) {
      time = new AbortController()
      m.ensureLinuxAccount
        .mockImplementationOnce(async () => ({ ok: false, detail: 'agent_silent', why: 'wait: listener 0x00000001' }))
        .mockImplementationOnce(async () => { time.abort(new DOMException('late', 'TimeoutError')); throw new Error('Cancelled') })
      expect(await answer(await go())).toEqual(refusal(409, 'desktop_starting'))
      await vi.waitFor(() => expect(_agentTurns()).toBe(0))
    }
    expect(log.mock.calls.flat()).toEqual([expect.stringMatching(/Linux account of desktop d1 \(VMID 28601\): .*wait: listener 0x00000001$/)])
    expect(log.mock.calls.flat().join()).not.toContain('no answer')
  })

  it('whose account cannot be read is named in the log', async () => {
    const { data } = await (await go()).json()
    process.env.APP_SECRET = 'another'
    try {
      expect(await answer(await account(data.vdiSessionId))).toEqual(refusal(502, 'windows_account_failed'))
    } finally { process.env.APP_SECRET = 'test-secret' }
    expect(log.mock.calls.flat()).toEqual([expect.stringMatching(/Linux account of desktop d1 \(VMID 28601\) unreadable/)])
  })

  it('signs its user out, whatever the template is now, and ends the sessions', async () => {
    const { data } = await (await go()).json()
    const res = await logoff()
    expect(res.status).toBe(200)
    expect(m.logoffLinux.mock.calls[0][0]).toMatchObject({ node: 'pve1', vmid: 28601 })
    expect(await prismaTest.vdiSession.findUnique({ where: { id: data.vdiSessionId } })).toMatchObject({ closeReason: 'logged_off' })
    expect((await auditRows('vdi.desktop.power'))[0].details).toMatchObject({ action: 'logoff', loggedOff: 1 })
  })

  it('off, silent, or not prepared, does not', async () => {
    vm.status = 'stopped'
    expect(await answer(await logoff())).toEqual(refusal(409, 'desktop_off'))
    vm.status = 'running'
    const { LogoffAgentUnavailable } = await import('@/lib/vdi/logoff')
    m.logoffLinux.mockRejectedValueOnce(new LogoffAgentUnavailable('silent'))
    expect(await answer(await logoff())).toEqual(refusal(409, 'agent_unavailable'))
    m.logoffLinux.mockClear()
    for (const data of [{ prepStep: 'configure' }, { prepStep: null, rdpCertFingerprint: null }]) {
      await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data })
      expect(await answer(await logoff())).toEqual(refusal(409, 'logoff_unsupported'))
    }
    expect(m.logoffLinux).not.toHaveBeenCalled()
  })
})

describe('the system of a prepared desktop', () => {
  const shown = async () => (await (await brokerCall(desktops.GET)).json()).data[0].os

  it.each([
    ['Linux', { type: 'linux', name: 'Linux' }],
    ['of another system', { type: 'other', name: null }],
  ])('is its own, Windows, when its template is %s', async (_what, os) => {
    m.os.mockResolvedValue(os)
    m.logoff.mockResolvedValue(1)
    expect((await brokerCall(power.POST, { params: { desktopId: 'd1' }, body: { action: 'logoff' } })).status).toBe(200)
    expect(m.logoff).toHaveBeenCalledTimes(1)
    expect(await shown()).toEqual({ type: 'windows', name: 'Windows' })
  })

  it('is its own, Linux, when its template is Windows; and the one of the template when it was never told, or there is no desktop', async () => {
    await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { machineSid: '0123456789abcdef0123456789abcdef' } })
    expect(await shown()).toEqual({ type: 'linux', name: 'Linux' })
    await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { machineSid: null } })
    expect(await shown()).toEqual({ type: 'windows', name: 'Windows' })
    m.os.mockResolvedValue({ type: 'other', name: null })
    await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { machineSid: 'S-1-5-21-1-2-3', state: 'ready', assignedVdiUserId: null } })
    expect(await shown()).toEqual({ type: 'other', name: null })
  })
})

it('a desktop whose system was never told gets the script of neither', async () => {
  await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { machineSid: null } })
  expect(await answer(await go())).toEqual(refusal(502, 'windows_account_failed'))
  expect(m.ensureAccount).not.toHaveBeenCalled()
  expect(m.ensureLinuxAccount).not.toHaveBeenCalled()
})

describe('POST /broker/v1/me/sessions/{sessionId}/credentials', () => {
  const open = async () => (await (await go()).json()).data.vdiSessionId as string

  it('gives the account of the session once, never cached, audited without it', async () => {
    const id = await open()
    const res = await account(id)
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const body = await res.json()
    expectContract('CredentialsResponse', body)
    expect(body.data).toEqual({ kind: 'managed', username: 'alice', password: windows.get('ProxCenter VDI d1')!.password })
    expect(await answer(await account(id))).toEqual(refusal(409, 'credentials_used'))
    const rows = await auditRows('vdi.session.credentials')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ resourceId: 'd1', userEmail: 'alice@x.test', source: 'vdi-portal', details: { sessionId: id, poolId: 'p1', portalId: 'portal-a' } })
  })

  it('is given to one of three calls at once', async () => {
    const id = await open()
    const statuses = (await Promise.all([account(id), account(id), account(id)])).map(r => r.status).sort()
    expect(statuses).toEqual([200, 409, 409])
  })

  it('answers a bare 404 for another user, another portal, a session ended or not rdp, an unknown one, or a released desktop', async () => {
    const id = await open()
    const notFound = refusal(404, 'not_found')
    expect(await answer(await account(id, { sub: 'bob' }))).toEqual(notFound)
    expect(await answer(await account(id, { portalId: 'portal-b' }))).toEqual(notFound)
    expect(await answer(await account('nope'))).toEqual(notFound)
    for (const [change, undo] of [[{ protocol: 'novnc' }, { protocol: 'rdp' }], [{ endedAt: new Date() }, { endedAt: null }]]) {
      await prismaTest.vdiSession.update({ where: { id }, data: change })
      expect(await answer(await account(id))).toEqual(notFound)
      await prismaTest.vdiSession.update({ where: { id }, data: undo })
    }
    await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { state: 'deleting' } })
    expect(await answer(await account(id))).toEqual(notFound)
    await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { state: 'in_use' } })
    expect((await prismaTest.vdiSession.findUniqueOrThrow({ where: { id } })).credentialsReadAt).toBeNull()
    expect((await account(id)).status).toBe(200)
  })

  it('refuses a realm detached from the portal', async () => {
    const id = await open()
    await prismaTest.vdiPortalRealm.deleteMany({ where: { portalId: 'portal-a' } })
    expect(await answer(await account(id))).toEqual(refusal(403, 'realm_not_served'))
  })

  it('a password that cannot be read is windows_account_failed, and does not use the session up', async () => {
    const id = await open()
    process.env.APP_SECRET = 'another'
    try {
      expect(await answer(await account(id))).toEqual(refusal(502, 'windows_account_failed'))
    } finally { process.env.APP_SECRET = 'test-secret' }
    expect((await account(id)).status).toBe(200)
  })

  it('leaves the password nowhere else: audit, logs, the other answers, the sessions', async () => {
    const connectBody = await (await go()).text()
    const id = JSON.parse(connectBody).data.vdiSessionId
    const given = (await (await account(id)).json()).data.password
    const again = await (await account(id)).text()
    m.ensureAccount.mockResolvedValueOnce({ ok: false, detail: 'create: no_free_name' })
    const failed = await (await go()).text()
    const enc = (await d1()).windowsPasswordEnc!
    expect(decryptSecret(enc)).toBe(given)
    const others = await Promise.all([sessions, desktops].map(r => brokerCall(r.GET).then(res => res.text())))
    const kept = [await prismaTest.auditLog.findMany(), await prismaTest.vdiSession.findMany(), log.mock.calls].map(x => JSON.stringify(x))
    for (const text of [connectBody, again, failed, ...others, ...kept]) {
      expect(text.length).toBeGreaterThan(2)
      expect(text).not.toContain(given)
      expect(text).not.toContain(enc)
    }
  })
})

describe('a pool with a domain', () => {
  const ad = new FakeDirectory()
  const SID = 'S-1-5-21-1-2-3-1104'
  const required = { error: 'windows_password_required', account: { username: 'alice', domain: 'corp.test' } }
  /** The Remote Desktop users of the desktop. */
  let group: Set<string>
  let caPem = ''
  const own = (body: any = {}, o: Opts = {}) => go({ passwordFor: 'CORP.test', ...body }, o)
  const free = () => prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { state: 'ready', assignedVdiUserId: null } })
  const elsewhere = () => prismaTest.vdiSession.create({ data: { id: 'other', desktopId: 'd1', vdiUserId: 'alice', portalId: 'portal-b', protocol: 'rdp' } })

  beforeAll(async () => {
    const ca = await makeAuthority('Corp CA')
    caPem = ca.pem
    await ad.listen('dc1.corp.test', await makeCertificate(ca, 'dc1.corp.test'))
    ad.hook({ connectTimeout: 1_000, timeout: 1_000 })
  })
  afterAll(() => ad.close())
  beforeEach(async () => {
    ad.reset()
    ad.user('alice', 'alice@x.test')
    group = new Set()
    m.allowDomainUser.mockImplementation(async (_t, i) => { 
      if (group.has(i.sid)) return { ok: true, member: 'there' }
      if (!i.claimed) return { ok: true, member: 'absent' }
      group.add(i.sid)
      return { ok: true, member: 'added' }
    })
    await prismaTest.vdiDomain.create({ data: { id: 'dom1', name: 'Corp', netbiosName: 'CORP', ...testDomain(caPem) } })
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { domainId: 'dom1' } })
    await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { adJoinedAt: new Date(), adController: 'dc1.corp.test' } })
  })
  // In every test: the account ProxCenter makes itself has no part in this.
  afterEach(async () => {
    expect(m.ensureAccount).not.toHaveBeenCalled()
    expect((await d1()).windowsPasswordEnc).toBeNull()
  })

  it('opens with the account of the user, let in once the address is right and before the takeover, for one sign-in to the directory', async () => {
    await elsewhere()
    const answers = m.allowDomainUser.getMockImplementation()!
    m.allowDomainUser.mockImplementation(async (t, i) => {
      expect(m.pve.mock.calls.at(-1)![0]).toMatch(/network-get-interfaces$/)
      expect(await openSessions()).toEqual(['other'])
      return answers(t, i)
    })
    const res = await own()
    expect(res.status).toBe(200)
    const body = await res.json()
    expectContract('ConnectResponse', body)
    expect(JSON.stringify(body)).not.toMatch(/alice|corp/i)
    expect(await openSessions()).toEqual([body.data.vdiSessionId])
    expect(await d1()).toMatchObject({ windowsAccount: 'alice', windowsAccountSid: SID })
    expect(ad.binds).toHaveLength(1)
    // Which account: its name, its SID, and the name of the domain a tenant knows.
    const [row] = await auditRows('vdi.session.start')
    expect(row).toMatchObject({ resourceId: 'd1', userEmail: 'alice@x.test', details: { windowsAccount: 'alice', windowsAccountSid: SID, domain: 'Corp' } })
    expect(JSON.stringify(row)).not.toMatch(/corp\.test/)
  })

  it('an account let in is audited once, also when the connection is refused right after', async () => {
    const answers = m.allowDomainUser.getMockImplementation()!
    m.allowDomainUser.mockImplementation(async (t, i) => {
      const r = await answers(t, i)
      if (r.member === 'added') await prismaTest.vdiPortalRealm.deleteMany({ where: { portalId: 'portal-a' } })
      return r
    })
    expect(await answer(await own())).toEqual(refusal(403, 'realm_not_served'))
    await prismaTest.vdiPortalRealm.create({ data: { portalId: 'portal-a', realmId: 'r-default' } })
    for (let i = 0; i < 2; i++) expect((await own()).status).toBe(200)
    const rows = await auditRows('vdi.desktop.account')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ resourceId: 'd1', userEmail: 'alice@x.test', source: 'vdi-portal', status: 'success' })
    expect(rows[0].details).toEqual({ poolId: 'p1', vmid: 28601, domain: 'Corp', windowsAccount: 'alice', windowsAccountSid: SID, vdiUserId: 'alice', portalId: 'portal-a', realmId: 'r-default' })
  })

  it('and says which one it replaces', async () => {
    await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { windowsAccount: 'before', windowsAccountSid: 'S-1-5-21-1-2-3-9' } })
    await own()
    expect((await auditRows('vdi.desktop.account')).map(r => r.details)).toEqual([expect.objectContaining({ windowsAccountSid: SID, replacedAccountSid: 'S-1-5-21-1-2-3-9' })])
  })

  it('a desktop that carried an account of ours gives nothing: 502 windows_account_failed, the session not used up', async () => {
    const id = (await (await own()).json()).data.vdiSessionId
    await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { windowsPasswordEnc: 'enc' } })
    expect(await answer(await account(id))).toEqual(refusal(502, 'windows_account_failed'))
    await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { windowsPasswordEnc: null } })
    expect((await account(id)).status).toBe(200)
  })

  it('gives the account once per session, by its bare name, and has no password to give', async () => {
    const id = (await (await own()).json()).data.vdiSessionId
    const res = await account(id)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const body = await res.json()
    expectContract('CredentialsResponse', body)
    expect(body.data).toEqual({ kind: 'domain', username: 'alice', domain: 'corp.test', netbios: 'CORP' })
    expect(await answer(await account(id))).toEqual(refusal(409, 'credentials_used'))
    expect(await auditRows('vdi.session.credentials')).toHaveLength(1)
  })

  it('follows a user renamed in the directory', async () => {
    await own()
    ad.entries.find(e => e.attrs.samaccountname?.[0].toString() === 'alice')!.attrs.samaccountname = [Buffer.from('amartin')]
    const id = (await (await own()).json()).data.vdiSessionId
    expect((await (await account(id)).json()).data.username).toBe('amartin')
    expect((await d1()).windowsAccountSid).toBe(SID)
  })

  it('a console reconnecting leaves the group as it is', async () => {
    const { data } = await (await own()).json()
    m.allowDomainUser.mockClear()
    expect((await own({ start: false, takeover: false, replaces: data.vdiSessionId })).status).toBe(200)
    expect(m.allowDomainUser.mock.calls.map(c => c[1])).toEqual([{ domain: 'corp.test', sid: SID, accountName: 'alice', previousSid: null, claimed: true }])
  })

  it('what costs nothing is said before the directory is asked', async () => {
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { desktopNetworks: [] } })
    expect(await answer(await own())).toEqual(refusal(409, 'pool_networks_missing'))
    expect(ad.connections).toEqual([])
  })

  describe('before a desktop is handed out or started', () => {
    beforeEach(async () => {
      await free()
      vm.status = 'stopped'
    })
    afterEach(async () => {
      expect(await d1()).toMatchObject({ state: 'ready', assignedVdiUserId: null, windowsAccount: null })
      expect(m.pve).not.toHaveBeenCalled()
      expect(m.allowDomainUser).not.toHaveBeenCalled()
      expect(await prismaTest.vdiSession.count()).toBe(0)
      expect(await auditRows('vdi.desktop.assign')).toEqual([])
    })

    it.each([
      ['no account', () => ad.reset(), 409, 'windows_account_not_found'],
      ['two accounts for one address', () => ad.user('alice2', 'alice@x.test', { objectSid: sidBytes(21, 1, 2, 3, 1105) }), 409, 'windows_account_not_found'],
      ['a disabled account', () => { ad.reset(); ad.user('alice', 'alice@x.test', { userAccountControl: '514' }) }, 409, 'windows_account_disabled'],
      ['a directory that is off', () => { ad.fault = () => 'cut' }, 503, 'domain_unavailable'],
    ] as const)('%s', async (_what, change, status, error) => {
      change()
      expect(await answer(await own())).toEqual(refusal(status, error))
      // Said first: a password would be asked for in vain.
      expect(await answer(await own({ passwordFor: null }))).toEqual(refusal(status, error))
    })

    it.each([[undefined], [null], ['other.test'], ['corp.test.other']])('a password the portal has for %s: windows_password_required, with the account to ask it for', async passwordFor => {
      const res = await own({ passwordFor })
      const body = await res.json()
      expect([res.status, body]).toEqual([409, required])
      expect(ErrorBody.safeParse(body).success).toBe(true)
    })
  })

  describe('refusals of the desktop: no session, and the one on another device stays open', () => {
    beforeEach(async () => { await elsewhere() })
    afterEach(async () => {
      expect(await openSessions()).toEqual(['other'])
      expect(await prismaTest.vdiSession.count()).toBe(1)
    })

    it('a password to ask for', async () => {
      expect(await answer(await go())).toEqual([409, required])
      expect(m.pve).not.toHaveBeenCalled()
    })

    it('a local account of the same name', async () => {
      m.allowDomainUser.mockResolvedValue({ ok: false, detail: 'local_twin' })
      expect(await answer(await own())).toEqual(refusal(409, 'windows_account_local_twin'))
    })

    it('a desktop that is not in the domain, the detail in the log only', async () => {
      m.allowDomainUser.mockResolvedValue({ ok: false, detail: 'domain: other_domain 0x80131501' })
      expect(await answer(await own())).toEqual(refusal(502, 'windows_account_failed'))
      expect(log.mock.calls.flat().join()).toContain('other_domain')
    })

    it('a desktop that does not reach its domain: a good password would be called wrong', async () => {
      m.allowDomainUser.mockResolvedValue({ ok: false, detail: 'channel: win32_1311 0x80131501' })
      expect(await answer(await own())).toEqual(refusal(409, 'windows_domain_unreachable'))
      expect(await auditRows('vdi.desktop.account')).toEqual([])
    })

    it('a Windows too slow to answer within the request: desktop_starting', async () => {
      const real = AbortSignal.timeout.bind(AbortSignal)
      const time = new AbortController()
      vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => (ms > 30_000 && ms <= 35_000 && !time.signal.aborted ? time.signal : real(ms)))
      m.allowDomainUser.mockImplementation(async () => { time.abort(new DOMException('late', 'TimeoutError')); throw new Error('Cancelled') })
      expect(await answer(await own())).toEqual(refusal(409, 'desktop_starting'))
      await vi.waitFor(() => expect(log.mock.calls.flat().join()).toMatch(/Windows account of desktop d1 .*no answer/))
    })

    it('another session, for a console reconnecting on its own', async () => {
      expect(await answer(await own({ takeover: false }))).toEqual(refusal(409, 'session_elsewhere'))
      expect(m.allowDomainUser).not.toHaveBeenCalled()
    })
  })

  it('a desktop released after a domain account is handed to nobody else', async () => {
    await own()
    await free()
    await prismaTest.vdiEntitlement.create({ data: { id: 'e2', poolId: 'p1', vdiUserId: 'bob' } })
    ad.user('bob', 'bob@x.test', { objectSid: sidBytes(21, 1, 2, 3, 1105) })
    expect(await answer(await own({}, { sub: 'bob' }))).toEqual(refusal(409, 'none_available'))
    expect((await (await brokerCall(desktops.GET, { method: 'GET' })).json()).data[0].available).toBe(0)
  })
})
