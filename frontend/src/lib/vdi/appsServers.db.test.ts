/**
 * roadmap#285: the servers of a pool of applications once they are ready: who is on
 * them, the licence server and the applications they are given, the places and the
 * accounts of their people, and their start when they are found off.
 * Rows are real, Proxmox and the guests are fakes. Their preparation is in
 * reconciler.db.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, testSchema, truncate } from '@/__tests__/setup/prisma-test'

vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))

const { runVdiPass, newReconcilerMemory } = await import('./reconciler')
const { inAgentTurn } = await import('./agentTurns')
const { holds } = await import('./apps')
const { AGENT_SILENT } = await import('./windowsGuest')
const { endDuringOpening } = await import('./__tests__/heldRows')
type Deps = Parameters<typeof runVdiPass>[0]

const NOW = new Date('2026-12-03T10:00:00Z')
const OLD = new Date('2026-12-03T09:00:00Z')
const TICK = 30_000
const MIN = 60_000
const at = (ms: number) => new Date(NOW.getTime() + ms)
const PREPARED = { rdpCertFingerprint: 'sha256:stored', machineSid: 'S-1-5-21-9-9-9' }
const INFO = { sessions: [{ id: 2, sid: 'S-1-5-21-1-2-3-1104', account: 'CORP\\alice', connected: true }], trialDays: 97, roleInService: true, overridden: [] as string[], welcomeMessage: false }
const seen = (over: Partial<typeof INFO> = {}, cutForMs: number | null = null) => ({ status: 'ok' as const, info: { ...INFO, ...over }, cutForMs })
/** What the row had before the test. */
const BEFORE = { serverInfo: { ...INFO, trialDays: 98 }, serverSeenAt: OLD }

let logged: string[] = []

function lab(over: Partial<Deps> = {}) {
  const clock = { t: NOW }
  const guests = new Map<number, { node: string; status: string; template: boolean; name?: string }>([[28600, { node: 'pve1', status: 'stopped', template: true, name: 'tpl' }]])
  const no = vi.fn(async () => { throw new Error('not in these tests') })
  const deps: Deps = {
    licensed: async () => true,
    acquireLease: vi.fn(async () => true),
    readGuests: vi.fn(async () => guests),
    nextVmid: async () => null,
    cloneDesktop: no, destroyDesktop: vi.fn(async (_p, d) => { guests.delete(d.vmid) }),
    guestOnPve: vi.fn(async (_p, vmid: number) => { const g = guests.get(vmid); return g ? { node: g.node, name: g.name ?? '' } : null }),
    // The inventory is late: it still shows the server off.
    startDesktop: vi.fn(async () => {}),
    askShutdown: vi.fn(async () => {}), shutdownDesktop: vi.fn(async () => {}), stopDesktop: vi.fn(async () => {}), desktopStopped: no, limitRdp: vi.fn(async () => { throw new Error('not in these tests') }), signOutDesktop: no, lookAtDesktop: no, nodeMemory: no,
    guestState: no, configureGuest: no, guestIdentity: no, windowsState: no, readDomain: no, joinDomain: no, renewMachinePassword: no, desktopAddress: no,
    prepareAppsServer: vi.fn(async () => ({ ok: true as const, state: 'ready' as const })),
    readServer: vi.fn(async () => seen()),
    signOutCutSessions: vi.fn(async () => ({ ok: true as const, closed: [] as string[] })),
    publishApps: vi.fn(async () => ({ ok: true as const, missing: [] })),
    changeServerMembers: vi.fn(async () => ({ ok: true as const, members: {}, removed: [], refused: {} })),
    builds: { provisioning: () => false } as unknown as Deps['builds'],
    updates: { takeAway: vi.fn(async () => 'changed' as const), warn: vi.fn(async () => 'warned' as const), signOut: vi.fn(async () => 'closed' as const) },
    audit: vi.fn(async () => 'a'),
    now: () => clock.t,
    queue: { retries: 0, backoffMs: [0] },
    memory: newReconcilerMemory(),
    ...over,
  }
  const passAt = async (ms: number) => { clock.t = at(ms); return runVdiPass(deps) }
  return {
    deps, guests, clock, passAt,
    /** The passes of ProxCenter, one per tick, from the next one to `ms`. */
    upTo: async (ms: number) => { for (let t = clock.t.getTime() - NOW.getTime() + TICK; t <= ms; t += TICK) await passAt(t) },
  }
}
type Lab = ReturnType<typeof lab>

const pool = (more: Record<string, unknown> = {}) => prismaTest.vdiPool.create({
  data: { id: 'p1', tenantId: 'default', connectionId: 'c1', name: 'office', type: 'apps', templateVmid: 28600, templateNode: 'pve1', namePattern: 'srv-{n}', minSize: 0, maxSize: 9, spareCount: 0, signOutMinutes: 120, appsSignOutMinutes: 1, ...more },
})
const change = (data: Record<string, unknown>) => prismaTest.vdiPool.update({ where: { id: 'p1' }, data })
const update = (data: Record<string, unknown>, id = 'd1') => prismaTest.vdiDesktop.update({ where: { id }, data })
const row = (id = 'd1') => prismaTest.vdiDesktop.findUnique({ where: { id } })

/** A server, with its VM. */
async function server(l: Lab, n = 1, more: Record<string, unknown> = {}, status = 'running') {
  l.guests.set(28600 + n, { node: 'pve1', status, template: false, name: `srv-${n}` })
  await prismaTest.vdiDesktop.create({ data: { id: `d${n}`, poolId: 'p1', vmid: 28600 + n, node: 'pve1', name: `srv-${n}`, state: 'ready', updatedAt: OLD, ...PREPARED, sessionRules: '1', ...more } })
}
const looks = (l: Lab) => vi.mocked(l.deps.readServer).mock.calls.length
const rewrites = (l: Lab) => vi.mocked(l.deps.prepareAppsServer).mock.calls.length
const starts = (l: Lab) => vi.mocked(l.deps.startDesktop).mock.calls.map(c => c[1].vmid)

beforeEach(async () => {
  logged = []
  vi.restoreAllMocks()
  for (const level of ['error', 'warn'] as const) vi.spyOn(console, level).mockImplementation((...said) => { logged.push(said.map(String).join(' ')) })
  await truncate(['vdi_sessions', 'vdi_entitlements', 'vdi_desktops', 'vdi_pools', 'vdi_domain_tenants', 'vdi_domains', 'vdi_users', 'vdi_realms', 'vdi_template_builds', 'vdi_templates'])
  if (!(await prismaTest.connection.findUnique({ where: { id: 'c1' } }))) {
    await prismaTest.$transaction([
      prismaTest.connection.create({ data: { id: 'c1', name: 'PVE', type: 'pve', baseUrl: 'https://pve:8006', apiTokenEnc: 'x' } }),
      prismaTest.providerConnection.create({ data: { connectionId: 'c1' } }),
    ])
  }
})

describe('the look at a ready server', () => {
  it('is taken once a minute, and says who is there and when', async () => {
    await pool()
    const l = lab()
    await server(l)
    await l.passAt(0)
    expect(await row()).toMatchObject({ state: 'ready', serverInfo: INFO, serverSeenAt: NOW })
    await l.passAt(TICK)
    expect(looks(l)).toBe(1)
    // The timer of the passes is never exact.
    await l.passAt(MIN - 40)
    expect(looks(l)).toBe(2)
    expect((await row())?.serverSeenAt).toEqual(at(MIN - 40))
    await l.upTo(3 * MIN)
    expect(looks(l)).toBe(4)
    expect(rewrites(l)).toBe(0)
  })

  it.each([
    ['in a paused pool', { enabled: false }, {}],
    ['in maintenance', {}, { maintenanceAt: OLD }],
  ])('is taken %s too', async (_what, ofPool, ofServer) => {
    await pool(ofPool)
    const l = lab()
    await server(l, 1, ofServer)
    await l.passAt(0)
    expect((await row())?.serverSeenAt).toEqual(NOW)
  })

  it('is not taken of a VM that is off, or somebody else\'s, nor of what is no ready server', async () => {
    await pool({ enabled: false })
    await prismaTest.vdiPool.create({ data: { id: 'p2', tenantId: 'default', connectionId: 'c1', name: 'sales', templateVmid: 28600, templateNode: 'pve1', namePattern: 'vdi-{n}', minSize: 0, maxSize: 9, spareCount: 0 } })
    const l = lab()
    await server(l, 1, {}, 'stopped')
    await server(l, 2)
    l.guests.get(28602)!.name = 'prod-db'
    await server(l, 3, { state: 'error', error: 'rdp_role_failed' })
    await server(l, 4, { poolId: 'p2' })
    await l.passAt(0)
    expect(l.deps.readServer).not.toHaveBeenCalled()
  })

  it('is not taken in a pool being deleted', async () => {
    await pool({ deletingAt: OLD })
    const l = lab()
    await server(l)
    await l.passAt(0)
    expect(l.deps.readServer).not.toHaveBeenCalled()
  })

  it('follows the VM where Proxmox has it, and leaves alone one that took its VMID', async () => {
    await pool()
    const l = lab({ guestOnPve: vi.fn(async (_p, vmid: number) => (vmid === 28601 ? { node: 'pve3', name: 'srv-1' } : { node: 'pve1', name: 'prod-db' })) })
    await server(l, 1)
    // Not in the inventory yet either.
    l.guests.delete(28601)
    await server(l, 2)
    await l.passAt(0)
    expect(l.deps.readServer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'p1' }), expect.objectContaining({ vmid: 28601, node: 'pve3' }))
  })

  it.each([
    ['a silent agent', async () => ({ status: 'pending' as const })],
    ['an answer that makes no sense', async () => ({ status: 'pending' as const, detail: 'unreadable_answer' })],
    ['a Proxmox that does not answer', async () => { throw new Error('connect ECONNREFUSED') }],
  ])('leaves what was known, and its date, after %s', async (_what, readServer) => {
    await pool({ licenseServer: 'new.corp.test' })
    const l = lab({ readServer: vi.fn(readServer) })
    await server(l, 1, BEFORE)
    await l.upTo(3 * MIN)
    expect(looks(l)).toBeGreaterThan(1)
    expect(await row()).toMatchObject({ state: 'ready', ...BEFORE })
    // Nor is anything written there: who knows what it is.
    expect(rewrites(l)).toBe(0)
  })

  it('says why a look taught nothing, once for as long as it lasts', async () => {
    await pool()
    let answer: { status: 'pending'; detail?: string } | ReturnType<typeof seen> = { status: 'pending', detail: 'unreadable_answer' }
    const l = lab({ readServer: vi.fn(async () => answer) })
    await server(l, 1)
    const said = () => logged.filter(t => t.includes('unreadable_answer')).length
    await l.upTo(5 * MIN)
    expect(said()).toBe(1)
    answer = seen()
    await l.upTo(7 * MIN)
    answer = { status: 'pending', detail: 'unreadable_answer' }
    await l.upTo(10 * MIN)
    expect(said()).toBe(2)
  })

  it('writes nothing in a server deleted meanwhile', async () => {
    await pool({ licenseServer: 'new.corp.test' })
    const l = lab({ readServer: vi.fn(async () => { await update({ state: 'deleting' }); return seen() }) })
    await server(l, 1, BEFORE)
    await l.passAt(0)
    expect(await row()).toMatchObject({ state: 'deleting', ...BEFORE })
    expect(rewrites(l)).toBe(0)
  })

  it('gives way to a later one, which another ProxCenter wrote meanwhile', async () => {
    await pool({ licenseServer: 'new.corp.test' })
    const later = { serverInfo: { ...INFO, trialDays: 50 }, serverSeenAt: at(MIN), licenseServer: 'newer.corp.test' }
    const l = lab({ prepareAppsServer: vi.fn(async () => { await update(later); return { ok: true as const, state: 'ready' as const } }) })
    await server(l, 1, BEFORE)
    await l.passAt(0)
    expect(rewrites(l)).toBe(1)
    expect(await row()).toMatchObject(later)
  })

  it('writes nothing once another ProxCenter has the lease', async () => {
    await pool({ licenseServer: 'new.corp.test' })
    let leader = true
    const l = lab({ acquireLease: vi.fn(async () => leader), readServer: vi.fn(async () => { leader = false; return seen() }) })
    await server(l, 1, BEFORE)
    await l.passAt(0)
    expect(await row()).toMatchObject(BEFORE)
    expect(rewrites(l)).toBe(0)
  })

  it('waits for the turn of a command an administrator has under way there', async () => {
    await pool()
    const l = lab()
    await server(l, 1)
    let end = () => {}
    const action = inAgentTurn('d1', new AbortController().signal, () => new Promise<void>(resolve => { end = resolve }))
    const pass = l.passAt(0)
    await vi.waitFor(() => expect(vi.mocked(l.deps.readGuests)).toHaveBeenCalled())
    await new Promise(r => setTimeout(r, 200))
    expect(looks(l)).toBe(0)
    end()
    await Promise.all([action, pass])
    expect(looks(l)).toBe(1)
  })

  it('holds a pass back 15 seconds at most, once, and is never doubled', async () => {
    await pool()
    const l = lab()
    let answer = (_: ReturnType<typeof seen>) => {}
    l.deps.readServer = vi.fn(() => new Promise<ReturnType<typeof seen>>(resolve => { answer = resolve }))
    await server(l, 1)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      let done = false
      const pass = l.passAt(0).then(() => { done = true })
      while (looks(l) === 0) await new Promise(r => setImmediate(r))
      await vi.advanceTimersByTimeAsync(14_999)
      expect(done).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await pass
    } finally {
      vi.useRealTimers()
    }
    // The two next ones do not wait at all.
    const from = Date.now()
    await l.passAt(MIN); await l.passAt(2 * MIN)
    expect(Date.now() - from).toBeLessThan(10_000)
    expect(looks(l)).toBe(1)
    expect((await row())?.serverSeenAt).toBeNull()
    l.clock.t = at(2 * MIN + 5_000)
    answer(seen())
    // It ends with the applications, which go out after it.
    await vi.waitFor(async () => expect((await row())?.appsWrittenAt).not.toBeNull())
    await new Promise(r => setTimeout(r, 50))
    await l.passAt(2 * MIN + TICK)
    // Dated from the answer, not from the pass that took it.
    expect(await row()).toMatchObject({ serverInfo: INFO, serverSeenAt: at(2 * MIN + 5_000) })
  }, 30_000)

  it('fails for one server only', async () => {
    await pool()
    const l = lab({ readServer: vi.fn(async (_p, d) => { if (d.vmid === 28601) throw new Error('PVE 595'); return seen() }) })
    await server(l, 1)
    await server(l, 2)
    await l.passAt(0)
    expect((await row('d1'))?.serverSeenAt).toBeNull()
    expect((await row('d2'))?.serverSeenAt).toEqual(NOW)
    expect(logged.filter(t => t.includes('PVE 595'))).toHaveLength(1)
  })
})

describe('the licence server of a pool', () => {
  const OF = { licenseServer: 'old.corp.test' }

  it('is written once in its servers when it changes, also when the domain puts its own back', async () => {
    await pool({ licenseServer: 'new.corp.test' })
    // What the domain imposes is only shown.
    const l = lab({ readServer: vi.fn(async () => seen({ overridden: ['LicenseServers'] })) })
    await server(l, 1, OF)
    await l.passAt(0)
    // Until it is written, the look is about the one of before.
    expect(vi.mocked(l.deps.readServer).mock.calls[0][1]).toMatchObject({ licenseServer: 'old.corp.test' })
    expect(l.deps.prepareAppsServer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ licenseServer: 'new.corp.test' }), expect.objectContaining({ vmid: 28601 }))
    expect(await row()).toMatchObject({ state: 'ready', licenseServer: 'new.corp.test', serverInfo: { overridden: ['LicenseServers'] } })
    await l.upTo(12 * MIN)
    expect(rewrites(l)).toBe(1)
    expect(vi.mocked(l.deps.readServer).mock.calls.at(-1)?.[1]).toMatchObject({ licenseServer: 'new.corp.test' })
    // Taken away, it is a change too, and has not to wait.
    await change({ licenseServer: null })
    await l.passAt(13 * MIN)
    expect(rewrites(l)).toBe(2)
    expect((await row())?.licenseServer).toBeNull()
  })

  it('is written with the delay of the pool, which is a change too, and read back as it was written', async () => {
    await pool({ signOutMinutes: null, appsSignOutMinutes: 5 })
    const l = lab()
    await server(l)
    await l.passAt(0)
    expect(vi.mocked(l.deps.readServer).mock.calls[0][1]).toMatchObject({ sessionRules: '1' })
    expect(l.deps.prepareAppsServer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ signOutMinutes: null, appsSignOutMinutes: 5 }), expect.objectContaining({ vmid: 28601 }))
    expect((await row())?.sessionRules).toBe('5')
    await l.upTo(12 * MIN)
    expect(rewrites(l)).toBe(1)
    // What else a pool decides is none of Windows' business: it would keep to the delay of a cut session until it restarts.
    await change({ idleMinutes: 15, signOutMinutes: 0 })
    await l.upTo(20 * MIN)
    expect(rewrites(l)).toBe(1)
    await change({ appsSignOutMinutes: null })
    await l.passAt(21 * MIN)
    expect((await row())?.sessionRules).toBe('never')
  })

  it('is recorded as it was written, when the pool changes again meanwhile', async () => {
    await pool({ licenseServer: 'new.corp.test' })
    const l = lab()
    l.deps.prepareAppsServer = vi.fn(async p => { if (p.licenseServer === 'new.corp.test') await change({ licenseServer: 'newer.corp.test' }); return { ok: true as const, state: 'ready' as const } })
    await server(l, 1, OF)
    await l.passAt(0)
    expect((await row())?.licenseServer).toBe('new.corp.test')
    await l.passAt(MIN)
    expect((await row())?.licenseServer).toBe('newer.corp.test')
  })

  it('is never written in a server whose role is not in service: that would install it, and restart Windows', async () => {
    await pool({ licenseServer: 'new.corp.test' })
    const l = lab({ readServer: vi.fn(async () => seen({ roleInService: false })) })
    await server(l, 1, OF)
    await l.upTo(6 * MIN)
    expect(rewrites(l)).toBe(0)
    expect(await row()).toMatchObject({ state: 'ready', licenseServer: 'old.corp.test', serverInfo: { roleInService: false } })
  })

  it.each([
    ['refuses', async () => ({ ok: false as const, detail: 'settings: UnauthorizedAccessException 0x80070005' }), 'settings: Unauthorized'],
    ['is silent', async () => ({ ok: false as const, detail: AGENT_SILENT }), AGENT_SILENT],
    ['installs its role', async () => ({ ok: true as const, state: 'installing' as const }), 'installing'],
    ['is out of reach', async () => { throw new Error('PVE 595') }, 'PVE 595'],
  ])('is tried again after 5 minutes when Windows %s, and the server stays ready', async (_what, prepareAppsServer, said) => {
    await pool({ licenseServer: 'new.corp.test' })
    const l = lab({ prepareAppsServer: vi.fn(prepareAppsServer) })
    await server(l, 1, OF)
    await l.passAt(0)
    await l.upTo(4.5 * MIN)
    expect(rewrites(l)).toBe(1)
    expect(logged.filter(t => t.includes(said))).toHaveLength(1)
    // Its looks go on, and are kept.
    expect(await row()).toMatchObject({ state: 'ready', licenseServer: 'old.corp.test', error: null, serverSeenAt: at(4 * MIN) })
    await l.upTo(5 * MIN)
    expect(rewrites(l)).toBe(2)
  })

  it('is not written in a VM that took the VMID since the look', async () => {
    await pool({ licenseServer: 'new.corp.test' })
    const l = lab()
    l.deps.readServer = vi.fn(async () => { l.guests.get(28601)!.name = 'prod-db'; return seen() })
    await server(l, 1, OF)
    await l.passAt(0)
    expect(rewrites(l)).toBe(0)
    expect((await row())?.licenseServer).toBe('old.corp.test')
  })

  it('is never written beside a look, nor beside a command of an administrator', async () => {
    await pool({ licenseServer: 'new.corp.test' })
    let inside = 0
    let peak = 0
    const slow = <T>(value: T) => async () => { peak = Math.max(peak, ++inside); await new Promise(r => setTimeout(r, 30)); inside--; return value }
    const l = lab({ readServer: vi.fn(slow(seen())), prepareAppsServer: vi.fn(slow({ ok: true as const, state: 'ready' as const })) })
    await server(l, 1, OF)
    const command = slow(undefined)
    const never = new AbortController().signal
    const pass = l.passAt(0)
    await vi.waitFor(() => expect(looks(l)).toBe(1), { interval: 1 })
    await Promise.all([pass, inAgentTurn('d1', never, command)])
    expect(rewrites(l)).toBe(1)
    expect(peak).toBe(1)
  })
})

describe('the applications of a pool', () => {
  const ALIAS = 'pxc-000000000001'
  const app = (over: Record<string, unknown> = {}) => prismaTest.vdiApp.create({ data: { id: 'a1', poolId: 'p1', alias: ALIAS, name: 'Calc', path: 'C:\\calc.exe', ...over } })
  const changeApp = (data: Record<string, unknown>) => prismaTest.vdiApp.update({ where: { id: 'a1' }, data })
  const sent = (l: Lab) => vi.mocked(l.deps.publishApps).mock.calls.map(([, d, apps]) => [d.vmid, ...apps.map(a => a.path)])
  const held = async (id = 'd1') => holds((await row(id))!, await prismaTest.vdiApp.findUniqueOrThrow({ where: { id: 'a1' } }))

  it.each([
    ['', {}, {}],
    [' in a paused pool', { enabled: false }, {}],
    [' in maintenance', {}, { maintenanceAt: OLD }],
  ])('reach a server%s with its first look, then once an hour', async (_where, ofPool, ofServer) => {
    await pool(ofPool)
    await app()
    const l = lab()
    await server(l, 1, ofServer)
    await l.passAt(0)
    expect(await held()).toBe(true)
    expect((await row())?.appsWrittenAt).toEqual(NOW)
    expect((await row())?.publishedApps).toMatchObject({ written: vi.mocked(l.deps.publishApps).mock.calls[0][3] })
    await l.upTo(59 * MIN)
    expect(sent(l)).toEqual([[28601, 'C:\\calc.exe']])
    await l.upTo(61 * MIN)
    expect(sent(l)).toHaveLength(2)
  }, 60_000)

  it('reach later, once, a server that was silent when they changed', async () => {
    await pool()
    await app()
    const l = lab()
    await server(l)
    await l.passAt(0)
    const { readServer } = l.deps
    l.deps.readServer = vi.fn(async () => ({ status: 'pending' as const }))
    await changeApp({ path: 'C:\\new.exe' })
    await l.upTo(5 * MIN)
    expect(sent(l)).toHaveLength(1)
    expect(await held()).toBe(false)
    l.deps.readServer = readServer
    await l.upTo(10 * MIN)
    expect(sent(l)).toEqual([[28601, 'C:\\calc.exe'], [28601, 'C:\\new.exe']])
    expect(await held()).toBe(true)
  })

  it('all go to a server made again', async () => {
    await pool()
    await app()
    await prismaTest.vdiApp.create({ data: { id: 'a2', poolId: 'p1', alias: 'pxc-000000000002', name: 'Edit', path: 'C:\\edit.exe' } })
    const l = lab()
    await server(l)
    await l.passAt(0)
    await prismaTest.vdiDesktop.delete({ where: { id: 'd1' } })
    await prismaTest.vdiDesktop.create({ data: { id: 'd1b', poolId: 'p1', vmid: 28601, node: 'pve1', name: 'srv-1', state: 'ready', ...PREPARED } })
    await l.passAt(MIN)
    expect(vi.mocked(l.deps.publishApps).mock.calls.map(c => c[2].length)).toEqual([2, 2])
    expect(await held('d1b')).toBe(true)
  })

  // Its VM may have been restored from a backup, with the list of that day.
  it('all go to a server that was missing, as soon as it is back', async () => {
    await pool()
    await app()
    const l = lab()
    await server(l)
    await l.passAt(0)
    const vm = l.guests.get(28601)!
    await update({ state: 'error', error: 'vm_missing' })
    l.guests.set(28601, vm)
    await l.passAt(MIN)
    expect(await row()).toMatchObject({ state: 'ready', error: null })
    await l.passAt(2 * MIN)
    expect(sent(l)).toHaveLength(2)
    expect(await held()).toBe(true)
  })

  it('leave when they are turned off or deleted, the last one too', async () => {
    await pool()
    await app()
    const l = lab()
    await server(l)
    await l.passAt(0)
    await changeApp({ enabled: false })
    await l.passAt(MIN)
    expect(sent(l).at(-1)).toEqual([28601])
    expect((await row())?.publishedApps).toEqual({ written: expect.any(Number) })
    await changeApp({ enabled: true })
    await l.passAt(2 * MIN)
    await prismaTest.vdiApp.delete({ where: { id: 'a1' } })
    await l.passAt(3 * MIN)
    expect(sent(l)).toHaveLength(4)
    expect((await row())?.publishedApps).toEqual({ written: expect.any(Number) })
  })

  it('are looked at again after 10 minutes when a program is missing', async () => {
    await pool()
    await app()
    const l = lab({ publishApps: vi.fn(async () => ({ ok: true as const, missing: [ALIAS] })) })
    await server(l)
    await l.passAt(0)
    expect((await row())?.publishedApps).toEqual({ [ALIAS]: { digest: expect.any(String), present: false }, written: expect.any(Number) })
    await l.upTo(9.5 * MIN)
    expect(sent(l)).toHaveLength(1)
    l.deps.publishApps = vi.fn(async () => ({ ok: true as const, missing: [] }))
    await l.upTo(11 * MIN)
    expect(sent(l)).toHaveLength(1)
    expect(await held()).toBe(true)
  })

  it('are not given before the role is in service, nor to a server that has not said so', async () => {
    await pool()
    await app()
    const l = lab({ readServer: vi.fn(async (_p, d) => (d.vmid === 28601 ? seen({ roleInService: false }) : { status: 'pending' as const })) })
    await server(l, 1)
    await server(l, 2)
    await l.upTo(3 * MIN)
    expect(l.deps.publishApps).not.toHaveBeenCalled()
    expect((await row())?.publishedApps).toBeNull()
  })

  it.each([
    ['it is deleted since the look', async () => { await update({ state: 'deleting' }) }],
    ['its VMID is another VM\'s by now', async (l: Lab) => { l.guests.get(28601)!.name = 'prod-db' }],
    ['another ProxCenter has the lease', async (l: Lab) => { l.deps.acquireLease = async () => false }],
  ])('are not given to a server when %s', async (_what, meanwhile) => {
    await pool()
    await app()
    const l = lab()
    l.deps.readServer = vi.fn(async () => { await meanwhile(l); return seen() })
    await server(l)
    await l.passAt(0)
    expect(looks(l)).toBe(1)
    expect(l.deps.publishApps).not.toHaveBeenCalled()
    expect((await row())?.publishedApps).toBeNull()
  })

  it.each([
    ['is silent', async () => ({ ok: false as const, detail: AGENT_SILENT }), AGENT_SILENT],
    ['refuses', async () => ({ ok: false as const, detail: 'write: SecurityException 0x8013150a' }), 'SecurityException'],
    ['is out of reach', async () => { throw new Error('PVE 595') }, 'PVE 595'],
  ])('are tried again after 5 minutes when Windows %s, and its looks are kept', async (_what, publishApps, said) => {
    await pool()
    await app()
    const l = lab({ publishApps: vi.fn(publishApps) })
    await server(l)
    await l.passAt(0)
    expect(await row()).toMatchObject({ state: 'ready', serverInfo: INFO, serverSeenAt: NOW })
    await l.upTo(4.5 * MIN)
    expect(sent(l)).toHaveLength(1)
    expect(logged.filter(t => t.includes(said))).toHaveLength(1)
    expect(logged.join()).not.toContain('calc.exe')
    await l.upTo(5 * MIN)
    expect(sent(l)).toHaveLength(2)
    expect(await held()).toBe(false)
  })

  it('come after the licence server, and in the turn of the server', async () => {
    await pool({ licenseServer: 'new.corp.test' })
    await app()
    const order: string[] = []
    let free = () => {}
    const l = lab({
      prepareAppsServer: vi.fn(async () => {
        order.push('licence')
        void inAgentTurn('d1', new AbortController().signal, () => new Promise<void>(resolve => { order.push('administrator'); free = resolve }))
        return { ok: true as const, state: 'ready' as const }
      }),
      publishApps: vi.fn(async () => { order.push('applications'); return { ok: true as const, missing: [] } }),
    })
    await server(l, 1, { licenseServer: 'old.corp.test' })
    const pass = l.passAt(0)
    await vi.waitFor(() => expect(order).toContain('administrator'))
    await new Promise(r => setTimeout(r, 100))
    expect(order).toEqual(['licence', 'administrator'])
    free()
    await pass
    expect(order.at(-1)).toBe('applications')
  })
})

describe('the people of a pool', () => {
  const ALICE = 'S-1-5-21-1-2-3-1104'
  /** Let in long ago, with a place that was used. */
  const account = (over: Record<string, unknown> = {}, id = 'alice', sid = ALICE) => prismaTest.vdiServerAccount.create({
    data: { id, desktopId: 'd1', poolId: 'p1', sid, accountName: id, ours: true, admittedAt: OLD, placeAt: OLD, heldUntil: OLD, usedAt: OLD, ...over },
  })
  const kept = (id = 'alice') => prismaTest.vdiServerAccount.findUnique({ where: { id } })
  const removals = (l: Lab) => vi.mocked(l.deps.changeServerMembers).mock.calls.map(([, d, change]) => [d.vmid, change])
  /** The pool with its domain, and Alice with a right in it. */
  async function office(more: Record<string, unknown> = {}) {
    await prismaTest.vdiDomain.create({ data: { id: 'dom1', name: 'Corp', dnsName: 'corp.test', netbiosName: 'CORP', controllers: ['dc1.corp.test'], caPem: 'x', bindUser: 'svc', bindPasswordEnc: 'x', computersOu: 'OU=x' } as any })
    await pool({ domainId: 'dom1', ...more })
    await prismaTest.vdiRealm.create({ data: { id: 'r1', tenantId: 'default', kind: 'ldap', name: 'corp' } })
    await prismaTest.vdiUser.create({ data: { id: 'u1', realmId: 'r1', tenantId: 'default', subject: 's', email: 'a@x.test' } })
    await prismaTest.vdiApp.create({ data: { id: 'a1', poolId: 'p1', alias: 'pxc-1', name: 'Calc', path: 'C:\\calc.exe', entitlements: { create: { id: 'e1', vdiUserId: 'u1' } } } })
  }
  const linked = { users: { create: { vdiUserId: 'u1' } } }
  const away = async () => { await prismaTest.vdiRealm.delete({ where: { id: 'r1' } }) }

  describe('who left their session', () => {
    const LEFT = { ...INFO.sessions[0], connected: false }
    const closings = (l: Lab) => vi.mocked(l.deps.signOutCutSessions).mock.calls.map(c => c[2])
    const told = (l: Lab) => vi.mocked(l.deps.audit).mock.calls.map(([e]) => e).filter(e => e.action === 'vdi.server.session_close')
    /** A server where the oldest cut session has been so for `cutForMs`. */
    async function left(cutForMs: number | null, more: Record<string, unknown> = {}, d: Record<string, unknown> = {}) {
      await office(more)
      const l = lab({ readServer: vi.fn(async () => seen({ sessions: [LEFT] }, cutForMs)), signOutCutSessions: vi.fn(async () => ({ ok: true as const, closed: [ALICE] })) })
      await server(l, 1, d)
      await account(linked)
      return l
    }

    it.each([
      ['before the delay', 120 * MIN - 1, {}, []],
      ['at the delay', 120 * MIN, {}, [{ afterMs: 120 * MIN, except: [] }]],
      ['at once, but for a page that is loaded again', 29_999, { signOutMinutes: 0 }, []],
      ['at once', 30_000, { signOutMinutes: 0 }, [{ afterMs: 30_000, except: [] }]],
      ['never', 1_000 * MIN, { signOutMinutes: null }, []],
      ['when nobody did', null, { signOutMinutes: 0 }, []],
      ['in a paused pool too', 120 * MIN, { enabled: false }, [{ afterMs: 120 * MIN, except: [] }]],
    ] as const)('are signed out by the rule of the pool: %s', async (_when, cut, rule, asked) => {
      const l = await left(cut, rule)
      await l.passAt(0)
      expect(closings(l)).toEqual(asked)
    })

    it('are signed out in maintenance too, by a rule that changes from the next look on', async () => {
      const l = await left(20 * MIN, {}, { maintenanceAt: OLD })
      await l.passAt(0)
      expect(closings(l)).toEqual([])
      await change({ signOutMinutes: 15 })
      await l.passAt(MIN)
      expect(closings(l)).toEqual([{ afterMs: 15 * MIN, except: [] }])
    })

    it('are left when ProxCenter has just given them a place: they are on their way', async () => {
      const l = await left(120 * MIN)
      await prismaTest.vdiServerAccount.update({ where: { id: 'alice' }, data: { heldUntil: new Date(Date.now() + 60_000) } })
      await l.passAt(0)
      expect(closings(l)).toEqual([{ afterMs: 120 * MIN, except: [ALICE] }])
    })

    it('are in the journal once, however long Windows takes to end the session', async () => {
      const l = await left(120 * MIN)
      await l.upTo(5 * MIN)
      expect(closings(l).length).toBeGreaterThan(2)
      expect(told(l)).toEqual([expect.objectContaining({ resourceId: 'd1', details: { poolId: 'p1', vmid: 28601, sid: ALICE, account: LEFT.account, byRule: true } })])
      // Back, then gone again: another session.
      l.deps.readServer = vi.fn(async () => seen())
      await l.upTo(7 * MIN)
      l.deps.readServer = vi.fn(async () => seen({ sessions: [LEFT] }, 120 * MIN))
      await l.upTo(9 * MIN)
      expect(told(l)).toHaveLength(2)
    })

    it.each([
      ['Windows refuses', async () => ({ ok: false as const, detail: 'sessions: COMException 0x80070005' })],
      ['Proxmox does not answer', async () => { throw new Error('PVE 595') }],
    ])('are tried again five minutes later when %s, and the look is kept', async (_why, signOutCutSessions) => {
      const l = await left(120 * MIN)
      l.deps.signOutCutSessions = vi.fn(signOutCutSessions)
      await l.upTo(4 * MIN)
      expect(closings(l)).toHaveLength(1)
      expect(logged.join('\n')).toMatch(/sessions left on server d1 \(VMID 28601\) not closed/)
      expect((await row())?.serverSeenAt).not.toEqual(OLD)
      expect(told(l)).toEqual([])
      await l.upTo(7 * MIN)
      expect(closings(l)).toHaveLength(2)
    })

    it('are left when the rule changed, or another machine took the number, since the look', async () => {
      const l = await left(120 * MIN)
      l.deps.readServer = vi.fn(async () => { await change({ signOutMinutes: null }); return seen({ sessions: [LEFT] }, 120 * MIN) })
      await l.passAt(0)
      await change({ signOutMinutes: 15 })
      l.deps.readServer = vi.fn(async () => { l.guests.get(28601)!.name = 'prod-db'; return seen({ sessions: [LEFT] }, 120 * MIN) })
      await l.passAt(6 * MIN)
      expect(closings(l)).toEqual([])
    })
  })

  it('keep their place while a look shows them, and lose it with the first that does not', async () => {
    await office()
    const l = lab()
    await server(l)
    await account(linked)
    await l.passAt(0)
    expect((await kept())?.placeAt).toEqual(OLD)
    l.deps.readServer = vi.fn(async () => ({ status: 'pending' as const }))
    await l.upTo(3 * MIN)
    expect((await kept())?.placeAt).toEqual(OLD)
    l.deps.readServer = vi.fn(async () => seen({ sessions: [] }))
    await l.upTo(4 * MIN)
    expect(await kept()).toMatchObject({ placeAt: null, admittedAt: OLD })
  })

  it('keep it when they came between the question and its answer', async () => {
    await office()
    const l = lab()
    await server(l)
    await account({ ...linked, heldUntil: at(-1) })
    l.deps.readServer = vi.fn(async () => {
      // Over by the time of the answer: by the clock of the database, as for all of them.
      await new Promise(r => setTimeout(r, 20))
      await prismaTest.vdiServerAccount.update({ where: { id: 'alice' }, data: { heldUntil: new Date() } })
      await new Promise(r => setTimeout(r, 20))
      return seen({ sessions: [] })
    })
    await l.passAt(0)
    expect((await kept())?.placeAt).toEqual(OLD)
    l.deps.readServer = vi.fn(async () => seen({ sessions: [] }))
    await l.passAt(MIN)
    expect((await kept())?.placeAt).toBeNull()
  })

  it('get nothing from a look that another ProxCenter has bettered', async () => {
    await office()
    const l = lab({ readServer: vi.fn(async () => { await update({ serverSeenAt: at(MIN) }); return seen({ sessions: [] }) }) })
    await server(l)
    await account(linked)
    await l.passAt(0)
    expect((await kept())?.placeAt).toEqual(OLD)
  })

  it('lose a reservation that opened nothing, on a server that is silent or off', async () => {
    await office({ enabled: false })
    const l = lab()
    await server(l, 1, {}, 'stopped')
    await account({ ...linked, usedAt: null, heldUntil: new Date(Date.now() + MIN) })
    await l.passAt(0)
    expect((await kept())?.placeAt).toEqual(OLD)
    await prismaTest.vdiServerAccount.updateMany({ data: { heldUntil: new Date() } })
    await l.passAt(TICK)
    expect(looks(l)).toBe(0)
    expect((await kept())?.placeAt).toBeNull()
  })

  it('leave the server with their rights, once, after a look, and their session goes on', async () => {
    await office()
    const l = lab({ changeServerMembers: vi.fn(async (_p, _d, c) => ({ ok: true as const, members: {}, removed: c.remove, refused: {} })) })
    await server(l)
    await account(linked)
    await l.passAt(0)
    expect(removals(l)).toEqual([])
    await away()
    await l.upTo(3 * MIN)
    expect(removals(l)).toEqual([[28601, { domain: 'corp.test', add: [], remove: [ALICE] }]])
    expect(await kept()).toBeNull()
    expect(l.deps.audit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action: 'vdi.server.account', tenantId: 'default', details: expect.objectContaining({ change: 'removed' }) }))
    // Windows still shows them, and counts as such.
    expect((await row())?.serverInfo).toMatchObject({ sessions: [{ sid: ALICE }] })
  })

  it.each<[string, (l: Lab) => Promise<unknown>]>([
    ['in a paused pool', () => change({ enabled: false })],
    ['of a silent server', async l => { l.deps.readServer = vi.fn(async () => ({ status: 'pending' as const })) }],
    ['when the pool is paused since the look', async l => { l.deps.readServer = vi.fn(async () => { await change({ enabled: false }); return seen() }) }],
    ['when the server is deleted since the look', async l => { l.deps.readServer = vi.fn(async () => { await update({ state: 'deleting' }); return seen() }) }],
    ['when its VMID is another VM\'s by now', async l => { l.deps.readServer = vi.fn(async () => { l.guests.get(28601)!.name = 'prod-db'; return seen() }) }],
  ])('are not taken out %s', async (_what, meanwhile) => {
    await office()
    const l = lab()
    await server(l)
    await account(linked)
    await away()
    await meanwhile(l)
    await l.passAt(0)
    expect(removals(l)).toEqual([])
    expect((await kept())?.admittedAt).toEqual(OLD)
  })

  it.each<[string, (l: Lab) => Promise<unknown>]>([
    ['the pool is paused', () => change({ enabled: false })],
    ['the server is deleted', () => update({ state: 'deleting' })],
    ['another ProxCenter has the lease', async l => { l.deps.acquireLease = async () => false }],
  ])('are left where they are, past the first 50, once %s', async (_what, meanwhile) => {
    await office()
    const l = lab()
    l.deps.changeServerMembers = vi.fn(async (_p, _d, c) => { await meanwhile(l); return { ok: true as const, members: {}, removed: c.remove, refused: {} } })
    await server(l)
    for (let i = 0; i < 60; i++) await account({ placeAt: null, heldUntil: null, usedAt: null }, `u${i}`, `S-1-5-21-1-2-3-${3000 + i}`)
    await l.passAt(0)
    expect(removals(l).map(([, c]) => (c as any).remove.length)).toEqual([50])
    expect(await prismaTest.vdiServerAccount.count({ where: { admittedAt: OLD } })).toBe(10)
  })

  it('that Windows would not put out wait 5 minutes, with one line in the log, and hold back nobody else', async () => {
    await office()
    const refused = { [ALICE]: 'remove: AccessDenied 0x80070005' }
    const l = lab({ changeServerMembers: vi.fn(async (_p, _d, c) => ({ ok: true as const, members: {}, removed: [], refused: c.remove.includes(ALICE) ? refused : {} })) })
    await server(l)
    await account()
    await l.upTo(2 * MIN)
    await account({}, 'bob', 'S-1-5-21-1-2-3-1105')
    await l.upTo(4 * MIN)
    expect(removals(l).map(([, c]) => (c as any).remove)).toEqual([[ALICE], ['S-1-5-21-1-2-3-1105']])
    expect(await kept('bob')).toBeNull()
    await l.upTo(12 * MIN)
    expect(removals(l)).toHaveLength(4)
    expect(logged.filter(t => t.includes('AccessDenied'))).toHaveLength(1)
    expect(logged.join()).not.toContain(ALICE)
    expect(await kept()).toMatchObject({ admittedAt: null })
  })

  it.each([
    ['does not answer', async () => ({ ok: false as const, detail: AGENT_SILENT }), AGENT_SILENT],
    ['is out of reach', async () => { throw new Error('PVE 595') }, 'PVE 595'],
  ])('are tried again after 5 minutes when Windows %s, and the look is kept', async (_what, changeServerMembers, said) => {
    await office()
    const l = lab({ changeServerMembers: vi.fn(changeServerMembers) })
    await server(l)
    await account()
    await l.passAt(0)
    expect(await row()).toMatchObject({ serverInfo: INFO, serverSeenAt: NOW })
    await l.upTo(4.5 * MIN)
    expect(removals(l)).toHaveLength(1)
    expect(logged.filter(t => t.includes(said))).toHaveLength(1)
    await l.upTo(5 * MIN)
    expect(removals(l)).toHaveLength(2)
    expect(await kept()).not.toBeNull()
  })

  it('leave the look of a server alone when their places cannot be settled', async () => {
    await office()
    const l = lab()
    await server(l)
    const failing = vi.spyOn(prismaTest.vdiServerAccount, 'findMany').mockRejectedValue(new Error('database gone'))
    const settling = vi.spyOn(prismaTest, '$transaction').mockRejectedValue(new Error('database gone'))
    await l.passAt(0)
    failing.mockRestore()
    settling.mockRestore()
    expect(await row()).toMatchObject({ serverInfo: INFO, serverSeenAt: NOW })
    expect(logged.join()).toContain('database gone')
  })
})

describe('a ready server found off', () => {
  it('is started once, and not again for 5 minutes, whatever the inventory shows', async () => {
    await pool()
    const l = lab()
    await server(l, 1, {}, 'stopped')
    await l.passAt(0)
    expect(l.deps.startDesktop).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'p1' }), expect.objectContaining({ vmid: 28601, node: 'pve1', name: 'srv-1' }))
    await l.upTo(4.5 * MIN)
    expect(starts(l)).toHaveLength(1)
    await l.passAt(5 * MIN)
    expect(starts(l)).toHaveLength(2)
    expect((await row())?.state).toBe('ready')
  })

  it.each([
    ['a start that fails', { startDesktop: vi.fn(async () => { throw new Error('storage gone') }) }, 'startDesktop', 'storage gone'],
    ['a Proxmox that does not say whose VM it is', { guestOnPve: vi.fn(async () => { throw new Error('PVE 595') }) }, 'guestOnPve', 'PVE 595'],
  ] as const)('is left alone for 5 minutes after %s too', async (_what, over, call, said) => {
    await pool()
    const l = lab(over)
    await server(l, 1, {}, 'stopped')
    vi.mocked(l.deps[call]).mockClear()
    await l.passAt(0)
    await l.upTo(4.5 * MIN)
    expect(l.deps[call]).toHaveBeenCalledTimes(1)
    expect(logged.filter(t => t.includes(said))).toHaveLength(1)
    expect((await row())?.state).toBe('ready')
    await l.passAt(5 * MIN)
    expect(l.deps[call]).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['in maintenance', {}, { maintenanceAt: OLD }],
    ['in a paused pool', { enabled: false }, {}],
    ['in a pool being deleted', { deletingAt: OLD, enabled: false }, {}],
    ['in error', {}, { state: 'error', error: 'rdp_role_failed' }],
    ['in its role', {}, { state: 'provisioning', prepStep: 'role', prepStepAt: NOW }],
    ['in a pool of desktops', { type: 'persistent' }, {}],
  ])('is not started %s', async (_what, ofPool, ofServer) => {
    await pool(ofPool)
    const l = lab({ prepareAppsServer: vi.fn(async () => ({ ok: true as const, state: 'installing' as const })) })
    await server(l, 1, ofServer, 'stopped')
    await l.passAt(0); await l.passAt(TICK)
    expect(l.deps.startDesktop).not.toHaveBeenCalled()
  })

  it.each([
    ['it is put in maintenance', () => update({ maintenanceAt: NOW })],
    ['it is deleted', () => update({ state: 'deleting' })],
    ['its pool is paused', () => change({ enabled: false })],
  ])('is not started when %s at that very moment', async (_what, meanwhile) => {
    await pool()
    const l = lab()
    l.deps.guestOnPve = vi.fn(async () => { await meanwhile(); return { node: 'pve1', name: 'srv-1' } })
    await server(l, 1, {}, 'stopped')
    await l.passAt(0)
    expect(l.deps.guestOnPve).toHaveBeenCalledTimes(1)
    expect(l.deps.startDesktop).not.toHaveBeenCalled()
  })

  it('is not started when its VMID is another VM\'s, for the inventory or for Proxmox', async () => {
    await pool()
    const l = lab()
    await server(l, 1, {}, 'stopped')
    await server(l, 2, {}, 'stopped')
    l.guests.get(28601)!.name = 'prod-db'
    l.deps.guestOnPve = vi.fn(async () => ({ node: 'pve1', name: 'prod-db' }))
    await l.passAt(0)
    expect(l.deps.startDesktop).not.toHaveBeenCalled()
    expect(vi.mocked(l.deps.guestOnPve).mock.calls.map(c => c[1])).toEqual([28602])
  })

  it('is not started while the inventory cannot be read, nor once the lease is lost', async () => {
    await pool()
    const l = lab()
    await server(l, 1, {}, 'stopped')
    const { readGuests } = l.deps
    l.deps.readGuests = vi.fn(async () => null)
    await l.passAt(0)
    l.deps.readGuests = readGuests
    let asked = 0
    l.deps.acquireLease = vi.fn(async () => ++asked === 1)
    await l.passAt(TICK)
    expect(l.deps.startDesktop).not.toHaveBeenCalled()
  })

  it('is started also in a pool that its failures hold back, within the cap of its node', async () => {
    await pool({ maxConcurrentPerNode: 1 })
    let inside = 0
    let peak = 0
    const l = lab({ startDesktop: vi.fn(async () => { peak = Math.max(peak, ++inside); await new Promise(r => setTimeout(r, 20)); inside-- }) })
    await server(l, 1, {}, 'stopped')
    await server(l, 2, {}, 'stopped')
    await server(l, 3, { state: 'error', error: 'rdp_apps_needs_server' })
    await l.passAt(0)
    expect(starts(l).toSorted()).toEqual([28601, 28602])
    expect(peak).toBe(1)
  })
})

it('a server destroyed while somebody opens a session on it: both end', async () => {
  await pool()
  const l = lab()
  await server(l, 1, { state: 'deleting' })
  await prismaTest.vdiRealm.create({ data: { id: 'r1', tenantId: 'default', kind: 'ldap', name: 'corp' } })
  await prismaTest.vdiUser.create({ data: { id: 'alice', realmId: 'r1', tenantId: 'default', subject: 'alice', email: 'alice@x.test' } })
  const account = await prismaTest.vdiServerAccount.create({ data: { id: 'c1', desktopId: 'd1', poolId: 'p1', sid: 'S-1-5-21-1-2-3-1104', accountName: 'alice', ours: true, placeAt: OLD, heldUntil: OLD, usedAt: OLD } })
  expect(await endDuringOpening(account, 'd1', () => l.passAt(0))).toEqual(['done', 'done'])
  expect(logged.join()).not.toContain('could not record')
  expect(await row()).toBeNull()
  expect(await prismaTest.vdiSession.count()).toBe(0)
})
