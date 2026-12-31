/**
 * roadmap#285: the desktops of a pool with a domain join it, and leave it.
 * Rows are real, the directory is a small one over real LDAPS, and the Windows
 * of each desktop is a fake that only joins with the password the directory has.
 */
import { randomUUID } from 'node:crypto'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, testSchema, truncate } from '@/__tests__/setup/prisma-test'

vi.hoisted(() => { process.env.APP_SECRET ||= 'domain-join-test' })
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))
vi.mock('@/lib/audit', () => ({ audit: async () => 'a' }))

const { BIND_PASSWORD, DIRECTORY_TEXT, FakeDirectory, makeAuthority, makeCertificate, testDomain } = await import('./__tests__/fakeDirectory')
const { computerMarker } = await import('./directory')
const { withStoredDirectory } = await import('./directorySignIn')
const { deleteDomain } = await import('./domains')
const { forgetComputers } = await import('./forgetComputers')
const { runVdiPass, newReconcilerMemory } = await import('./reconciler')
const { AGENT_SILENT } = await import('./windowsGuest')
const { encryptSecret } = await import('@/lib/crypto/secret')
type Deps = Parameters<typeof runVdiPass>[0]

const NOW = new Date('2026-12-03T10:00:00Z')
const MIN = 60_000
const at = (ms: number) => new Date(NOW.getTime() + ms)
const ad = new FakeDirectory()
let caPem = ''
let logged: string[] = []

beforeAll(async () => {
  const ca = await makeAuthority('Corp CA')
  caPem = ca.pem
  for (const dc of ['dc1.corp.test', 'dc2.corp.test']) await ad.listen(dc, await makeCertificate(ca, dc))
  ad.hook({ connectTimeout: 400, timeout: 400 })
})
afterAll(() => ad.close())

beforeEach(async () => {
  ad.reset()
  logged = []
  for (const level of ['error', 'warn'] as const) vi.spyOn(console, level).mockImplementation((...said) => { logged.push(said.map(String).join(' ')) })
  await truncate(['vdi_sessions', 'vdi_entitlements', 'vdi_desktops', 'vdi_pools', 'vdi_domain_tenants', 'vdi_domains', 'vdi_users', 'vdi_realms', 'vdi_template_builds', 'vdi_templates'])
  if (!(await prismaTest.connection.findUnique({ where: { id: 'c1' } }))) {
    await prismaTest.$transaction([
      prismaTest.connection.create({ data: { id: 'c1', name: 'PVE', type: 'pve', baseUrl: 'https://pve:8006', apiTokenEnc: 'x' } }),
      prismaTest.providerConnection.create({ data: { connectionId: 'c1' } }),
    ])
  }
  await prismaTest.vdiDomain.create({ data: { id: 'dom1', name: 'Corp', netbiosName: 'CORP', ...testDomain(caPem, { controllers: ['dc1.corp.test', 'dc2.corp.test'] }) } })
})

/** The Windows of a desktop: `secret` is the password of the machine, which its domain has to know too. `controller`: the one Windows picks by itself. */
type Machine = { name: string; cert: string; domain: string | null; secret: string; controller: string }

function lab(over: Partial<Deps> = {}) {
  const clock = { t: NOW }
  const guests = new Map<number, { node: string; status: string; template: boolean; name?: string }>([[28600, { node: 'pve1', status: 'stopped', template: true, name: 'tpl' }]])
  const machines = new Map<number, Machine>()
  const inside = (vmid: number) => machines.get(vmid) ?? machines.set(vmid, { name: `WIN-${vmid}`, cert: '', domain: null, secret: '', controller: 'dc2.corp.test' }).get(vmid)!
  const power = (vmid: number, status: string) => { const g = guests.get(vmid); if (g) g.status = status }
  const inDirectory = (name: string) => ad.passwordOf(ad.byName(name))
  /** The controllers that have the computers: replication takes its time. */
  const having = new Set(['dc1.corp.test', 'dc2.corp.test'])
  const knows = (controller: string, d: { vmid: number; name: string }) => having.has(controller) && inDirectory(d.name) === `"${inside(d.vmid).secret}"`
  const joins: { vmid: number; domain: string; controller: string; password: string }[] = []
  const deps: Deps = {
    licensed: async () => true,
    acquireLease: vi.fn(async () => true),
    readGuests: async () => guests,
    nextVmid: async () => null,
    cloneDesktop: vi.fn(async () => {}),
    destroyDesktop: vi.fn(async (_p, d) => { guests.delete(d.vmid) }),
    guestOnPve: vi.fn(async (_p, vmid: number) => { const g = guests.get(vmid); return g ? { node: g.node, name: g.name ?? '' } : null }),
    startDesktop: vi.fn(async (_p, d) => power(d.vmid, 'running')),
    askShutdown: vi.fn(async () => {}), shutdownDesktop: vi.fn(async (_p, d) => power(d.vmid, 'stopped')),
    stopDesktop: vi.fn(async (_p, d) => power(d.vmid, 'stopped')),
    desktopStopped: vi.fn(async (_p, d) => guests.get(d.vmid)?.status === 'stopped'),
    limitRdp: vi.fn(async () => { throw new Error('not in these tests') }), signOutDesktop: vi.fn(async () => { throw new Error('not in these tests') }), lookAtDesktop: vi.fn(async () => { throw new Error('not in these tests') }), nodeMemory: vi.fn(async () => new Map()),
    guestState: vi.fn(async () => ({ status: 'ready' as const, edition: 'ServerStandard', build: 26100, domainJoined: false, bitlocker: false })),
    configureGuest: vi.fn(async (_p, d) => { Object.assign(inside(d.vmid), { name: d.name.toUpperCase(), cert: `sha256:${d.vmid}` }); return { ok: true as const } }),
    guestIdentity: vi.fn(async (_p, d) => ({ status: 'ok' as const, computerName: inside(d.vmid).name, machineSid: `S-1-5-21-1-1-${d.vmid}`, certFingerprint: inside(d.vmid).cert, rdpListening: true })),
    readDomain: vi.fn(async (_p, d, controller) => {
      const w = inside(d.vmid)
      return { status: 'ok' as const, computerName: w.name, joined: w.domain !== null, domain: w.domain ?? 'WORKGROUP', channel: w.domain !== null && knows(controller ?? w.controller, d) }
    }),
    joinDomain: vi.fn(async (_p, d, input) => {
      joins.push({ vmid: d.vmid, ...input })
      if (inDirectory(d.name) !== `"${input.password}"`) return { ok: false as const, detail: 'join: win32_1326 0x80131501' }
      Object.assign(inside(d.vmid), { domain: input.domain, secret: input.password })
      return { ok: true as const }
    }),
    renewMachinePassword: vi.fn(async (_p, d, { controller }) => {
      if (!knows(controller ?? inside(d.vmid).controller, d)) return { ok: false as const, detail: 'reset: win32_5 0x80131501' }
      const secret = `machine-${randomUUID()}`
      ad.byName(d.name)!.attrs.unicodepwd = [Buffer.from(`"${secret}"`, 'utf16le')]
      inside(d.vmid).secret = secret
      return { ok: true as const }
    }),
    prepareAppsServer: vi.fn(async () => ({ ok: true as const, state: 'ready' as const })),
    readServer: vi.fn(async () => ({ status: 'pending' as const })),
    signOutCutSessions: vi.fn(async () => ({ ok: true as const, closed: [] })),
    publishApps: vi.fn(async () => ({ ok: true as const, missing: [] })),
    changeServerMembers: vi.fn(async () => ({ ok: true as const, members: {}, removed: [], refused: {} })),
    desktopAddress: vi.fn(async (_p, d) => ({ address: `10.42.0.${d.vmid - 28600}` })),
    windowsState: vi.fn(async () => ({ status: 'pending' as const })),
    builds: { provisioning: () => false } as unknown as Deps['builds'],
    updates: { takeAway: vi.fn(async () => 'changed' as const), warn: vi.fn(async () => 'warned' as const), signOut: vi.fn(async () => 'closed' as const) },
    audit: vi.fn(async () => 'a'),
    now: () => clock.t,
    queue: { retries: 0, backoffMs: [0] },
    memory: newReconcilerMemory(),
    ...over,
  }
  labs.push({ deps, joins })
  const passAt = async (ms: number) => { clock.t = at(ms); return runVdiPass(deps) }
  return {
    deps, guests, inside, joins, clock, passAt, having,
    /** One pass a minute, from now to `ms`. */
    upTo: async (ms: number) => { for (let t = clock.t.getTime() - NOW.getTime() + MIN; t < ms; t += MIN) await passAt(t); return passAt(ms) },
    /** ProxCenter stops, and another one starts. */
    restart: () => { deps.memory = newReconcilerMemory() },
  }
}
type Lab = ReturnType<typeof lab>
let labs: { deps: Deps; joins: Lab['joins'] }[] = []

const pool = (more: Record<string, unknown> = {}) => prismaTest.vdiPool.create({
  data: { id: 'p1', tenantId: 'default', connectionId: 'c1', name: 'sales', protocols: ['rdp'], domainId: 'dom1', templateVmid: 28600, templateNode: 'pve1', namePattern: 'vdi-{n}', minSize: 0, maxSize: 9, spareCount: 0, maxConcurrentPerNode: 5, ...more },
})
/** A desktop in `step` since NOW, with its VM, and its Windows named when the step comes after that. */
async function inStep(l: Lab, n: number, prepStep: string, more: Record<string, unknown> = {}) {
  const vmid = 28600 + n
  l.guests.set(vmid, { node: 'pve1', status: prepStep === 'boot' ? 'stopped' : 'running', template: false, name: `vdi-${n}` })
  if (prepStep === 'join' || prepStep === 'verify') Object.assign(l.inside(vmid), { name: `VDI-${n}`, cert: `sha256:${vmid}` })
  await prismaTest.vdiDesktop.create({ data: { id: `d${n}`, poolId: 'p1', vmid, node: 'pve1', name: `vdi-${n}`, state: 'provisioning', prepStep, prepStepAt: NOW, ...more } })
}
const row = (id = 'd1') => prismaTest.vdiDesktop.findUnique({ where: { id } })
const audits = (l: Lab, action: string) => vi.mocked(l.deps.audit).mock.calls.map(c => c[0]).filter(e => e.action === action)
const JOINED = 'vdi.desktop.domain_join' as const
const LEFT = 'vdi.desktop.domain_leave' as const
const writes = () => ad.ops.filter(o => o.op !== 'search')
const silentDirectory = () => { ad.fault = op => (op === 'hello' ? 'cut' : undefined) }

/** In every test: no password, and nothing the directory said, in a log, an audit row or the database. */
afterEach(async () => {
  const told = [
    ...logged,
    ...labs.flatMap(l => vi.mocked(l.deps.audit).mock.calls.map(c => JSON.stringify(c))),
    JSON.stringify(await prismaTest.vdiDesktop.findMany()), JSON.stringify(await prismaTest.vdiPool.findMany()),
  ].join('\n')
  const secrets = [BIND_PASSWORD, DIRECTORY_TEXT, ...labs.flatMap(l => l.joins.map(j => j.password))]
  labs = []
  vi.restoreAllMocks()
  for (const secret of secrets) expect(told).not.toContain(secret)
})

describe('a desktop of a pool with a domain', () => {
  it('joins it between its configuration and its check, one move per pass', async () => {
    await pool()
    const l = lab()
    await inStep(l, 1, 'boot')
    const steps: (string | null | undefined)[] = []
    for (let i = 1; i <= 4; i++) { await l.passAt(i * MIN); steps.push((await row())?.prepStep) }
    // Joined, and not yet believed: its certificate is not read before its secure channel is up and its password its own.
    expect(steps).toEqual(['configure', 'join', 'verify', 'verify'])
    const computer = ad.byName('vdi-1')!
    expect(computer.attrs.description.map(String)).toEqual([computerMarker('d1')])
    expect(l.joins).toEqual([{ vmid: 28601, domain: 'corp.test', controller: 'dc1.corp.test', password: expect.any(String) }])
    expect(await row()).toMatchObject({ adObjectGuid: computer.guid, adController: 'dc1.corp.test', adJoinedAt: at(4 * MIN), rdpCertFingerprint: null })
    expect(l.deps.guestIdentity).toHaveBeenCalledTimes(1)
    expect(ad.passwordOf(computer)).not.toBe(`"${l.joins[0].password}"`)

    await l.passAt(5 * MIN)
    expect(await row()).toMatchObject({ prepStep: 'stop', rdpCertFingerprint: 'sha256:28601' })
    await l.passAt(6 * MIN)
    expect(await row()).toMatchObject({ state: 'ready', prepStep: null, error: null })
    expect(l.deps.renewMachinePassword).toHaveBeenCalledTimes(1)
    // A tenant reads these rows: the name of the domain and no more of it.
    expect(audits(l, JOINED)).toEqual([{
      action: JOINED, category: 'vdi', resourceType: 'vdi_desktop', resourceId: 'd1', resourceName: 'vdi-1', tenantId: 'default',
      details: { poolId: 'p1', vmid: 28601, domainId: 'dom1', domain: 'Corp', objectGuid: computer.guid },
    }])
  })

  it('gets its role once it is a member, verified, and its password its own, when it is a server of applications', async () => {
    await pool({ type: 'apps' })
    const l = lab()
    await inStep(l, 1, 'boot')
    const steps: (string | null | undefined)[] = []
    for (let i = 1; i <= 6; i++) { await l.passAt(i * MIN); steps.push((await row())?.prepStep) }
    expect(steps).toEqual(['configure', 'join', 'verify', 'verify', 'role', null])
    expect(await row()).toMatchObject({ state: 'ready', rdpCertFingerprint: 'sha256:28601', adJoinedAt: at(4 * MIN) })
    expect(l.deps.renewMachinePassword).toHaveBeenCalledTimes(1)
    expect(l.deps.prepareAppsServer).toHaveBeenCalledTimes(1)
    expect(l.deps.shutdownDesktop).not.toHaveBeenCalled()
  })

  it('never sees that step without a domain, nor does its directory', async () => {
    await pool({ domainId: null })
    const l = lab()
    await inStep(l, 1, 'boot')
    const steps: (string | null | undefined)[] = []
    for (let i = 1; i <= 4; i++) { await l.passAt(i * MIN); steps.push((await row())?.prepStep) }
    expect(steps).toEqual(['configure', 'verify', 'stop', null])
    for (const call of [l.deps.readDomain, l.deps.joinDomain, l.deps.renewMachinePassword]) expect(call).not.toHaveBeenCalled()
    expect(ad.connections).toEqual([])
  })

  it('asks nothing of Windows before it had the time to restart, nor under its old name', async () => {
    await pool()
    const l = lab()
    await inStep(l, 1, 'join')
    l.inside(28601).name = 'WIN-28601'
    await l.passAt(45_000 - 1)
    expect(l.deps.readDomain).not.toHaveBeenCalled()
    await l.passAt(MIN)
    expect(l.deps.readDomain).toHaveBeenCalledTimes(1)
    expect(ad.connections).toEqual([])
    expect((await row())?.prepStep).toBe('join')
  })

  it('has as many failures as any other before its pool is held back', async () => {
    await pool()
    const l = lab()
    for (const n of [1, 2, 3]) { ad.computer(`vdi-${n}`, { description: 'theirs' }); await inStep(l, n, 'join') }
    await l.passAt(MIN)
    expect((await prismaTest.vdiPool.findUnique({ where: { id: 'p1' } }))?.lastError).toBe('rdp_ad_name_taken')
  })
})

describe('ProxCenter stops', () => {
  const died = async () => { throw new Error('died') }

  it.each([
    ['before the answer to the creation', 'add', 'cut_after'],
    ['before the GUID of the new computer is read', 'search', 'cut'],
  ] as const)('%s: the next one finds the computer by its marker, at the same controller', async (_what, op, fault) => {
    await pool()
    const l = lab()
    await inStep(l, 1, 'join')
    // dc1 is off, and comes back later: it does not have the computer yet.
    ad.fault = (o, _dn, dc) => (dc === 'dc1.corp.test' ? 'cut' : o === op && writes().length > 0 ? fault : undefined)
    await l.passAt(MIN)
    expect(await row()).toMatchObject({ prepStep: 'join', adController: 'dc2.corp.test', adObjectGuid: null })
    expect(l.joins).toEqual([])
    const computer = ad.byName('vdi-1')!

    ad.fault = () => undefined
    l.restart()
    await l.passAt(2 * MIN)
    expect(await row()).toMatchObject({ prepStep: 'verify', adObjectGuid: computer.guid, adController: 'dc2.corp.test' })
    expect(l.joins.map(j => j.controller)).toEqual(['dc2.corp.test'])
    expect(ad.ops.every(o => o.controller === 'dc2.corp.test')).toBe(true)
    expect(ad.entries.filter(e => e.attrs.description)).toEqual([computer])
  })

  it('between the creation and the join: joined with a new one-time password', async () => {
    await pool()
    const l = lab()
    await inStep(l, 1, 'join')
    const { joinDomain } = l.deps
    const lost: string[] = []
    l.deps.joinDomain = async (_p, _d, input) => { lost.push(input.password); return died() }
    await l.passAt(MIN)
    // Written before the desktop is asked.
    const { guid } = ad.byName('vdi-1')!
    expect(await row()).toMatchObject({ prepStep: 'join', adObjectGuid: guid, adController: 'dc1.corp.test' })
    expect(logged.join()).not.toContain(lost[0])

    l.deps.joinDomain = joinDomain
    l.restart()
    await l.passAt(2 * MIN)
    expect(l.joins).toHaveLength(1)
    expect(l.joins[0].password).not.toBe(lost[0])
    expect(await row()).toMatchObject({ prepStep: 'verify', adObjectGuid: guid })
    expect(writes().map(o => o.op)).toEqual(['add', 'modify'])
  })

  it.each([['restart', true], ['answer that is lost', false]])('between the join and its answer (%s): the password of a desktop that has joined is never changed', async (_what, restart) => {
    await pool()
    const l = lab()
    await inStep(l, 1, 'join')
    const { joinDomain } = l.deps
    l.deps.joinDomain = vi.fn(async (p, d, input) => { await joinDomain(p, d, input); return restart ? died() : { ok: false as const, detail: AGENT_SILENT } })
    await l.passAt(MIN)
    expect(await row()).toMatchObject({ prepStep: 'join', error: null })
    const before = ad.passwordOf(ad.byName('vdi-1'))
    const asked = ad.connections.length

    if (restart) l.restart()
    await l.passAt(2 * MIN)
    expect((await row())?.prepStep).toBe('verify')
    expect(ad.passwordOf(ad.byName('vdi-1'))).toBe(before)
    expect(ad.connections).toHaveLength(asked)
    expect(l.deps.joinDomain).toHaveBeenCalledTimes(1)
    await l.passAt(3 * MIN)
    expect((await row())?.adJoinedAt).toEqual(at(3 * MIN))
  })

  it('while Windows is still at the join: nothing is changed under it', async () => {
    await pool()
    const l = lab()
    await inStep(l, 1, 'join', { adController: 'dc1.corp.test' })
    l.deps.readDomain = vi.fn(async () => ({ status: 'pending' as const }))
    await l.passAt(MIN)
    expect(ad.connections).toEqual([])
    expect(await row()).toMatchObject({ prepStep: 'join', error: null })
  })

  it('between the change of the machine password and its record: it is changed once more, and journaled once', async () => {
    await pool()
    const l = lab()
    await inStep(l, 1, 'join')
    await l.passAt(MIN)
    const renew = l.deps.renewMachinePassword
    l.deps.renewMachinePassword = async (p, d, domain) => { await renew(p, d, domain); return died() }
    await l.passAt(2 * MIN)
    expect(await row()).toMatchObject({ prepStep: 'verify', adJoinedAt: null })
    l.deps.renewMachinePassword = renew
    l.restart()
    await l.passAt(3 * MIN)
    await l.passAt(4 * MIN)
    expect(await row()).toMatchObject({ prepStep: 'stop', adJoinedAt: at(3 * MIN) })
    expect(audits(l, JOINED)).toHaveLength(1)
  })
})

describe('joining', () => {
  it('takes another controller when the domain no longer has the one it spoke to', async () => {
    await pool()
    const l = lab()
    await inStep(l, 1, 'join', { adController: 'retired.corp.test' })
    await l.passAt(MIN)
    expect(await row()).toMatchObject({ prepStep: 'verify', adController: 'dc1.corp.test' })
    expect(l.joins[0].controller).toBe('dc1.corp.test')
  })

  it.each([['our OU', undefined, computerMarker('d2')], ['another OU', 'OU=Servers,DC=corp,DC=test', 'mail server']])('refuses a name in use in %s, and leaves its holder alone', async (_where, ou, description) => {
    await pool()
    const theirs = ad.computer('VDI-1', { ou, description })
    const before = JSON.stringify(theirs)
    const l = lab()
    await inStep(l, 1, 'join')
    await l.passAt(MIN)
    expect(await row()).toMatchObject({ state: 'error', error: 'rdp_ad_name_taken', prepStep: null, adObjectGuid: null })
    expect(l.guests.get(28601)?.status).toBe('stopped')
    expect(writes()).toEqual([])
    expect(JSON.stringify(ad.byName('vdi-1'))).toBe(before)
    expect(l.joins).toEqual([])
  })

  it('is refused at once when the directory lets nothing be created', async () => {
    await pool()
    ad.fault = op => (op === 'add' ? 50 : undefined)
    const l = lab()
    await inStep(l, 1, 'join')
    await l.passAt(MIN)
    expect(await row()).toMatchObject({ state: 'error', error: 'rdp_ad_refused' })
    expect(audits(l, 'vdi.desktop.provision')).toEqual([expect.objectContaining({ status: 'failure', errorMessage: 'rdp_ad_refused', details: { poolId: 'p1', vmid: 28601, step: 'join', detail: 'ad_refused' } })])
  })

  it('waits 15 minutes for a directory out of reach, and goes on when it is back before', async () => {
    await pool()
    const l = lab()
    await inStep(l, 1, 'join')
    await inStep(l, 2, 'join', { prepStepAt: at(10 * MIN) })
    silentDirectory()
    await l.upTo(15 * MIN - 1)
    expect(await row()).toMatchObject({ state: 'provisioning', prepStep: 'join', error: null })
    await l.passAt(15 * MIN)
    expect(await row()).toMatchObject({ state: 'error', error: 'rdp_ad_unreachable' })
    expect(audits(l, 'vdi.desktop.provision')[0].details).toMatchObject({ detail: 'ad_unreachable' })
    ad.fault = () => undefined
    await l.passAt(16 * MIN)
    expect((await row('d2'))?.prepStep).toBe('verify')
  })

  it('tries a refused service account once for all the desktops, and again only when the domain is saved, or an hour later', async () => {
    await pool()
    await prismaTest.vdiDomain.update({ where: { id: 'dom1' }, data: { bindPasswordEnc: encryptSecret('wrong') } })
    const l = lab()
    for (const n of [1, 2]) await inStep(l, n, 'join')
    await l.passAt(MIN)
    for (const id of ['d1', 'd2']) expect(await row(id)).toMatchObject({ state: 'error', error: 'rdp_ad_refused' })
    expect(ad.binds).toHaveLength(1)
    for (const [n, ms, binds] of [[3, 30 * MIN, 1], [4, 62 * MIN, 2]] as const) {
      await prismaTest.vdiDesktop.deleteMany()
      await inStep(l, n, 'join', { prepStepAt: at(ms - MIN) })
      await l.passAt(ms)
      expect(ad.binds).toHaveLength(binds)
    }
    await prismaTest.vdiDomain.update({ where: { id: 'dom1' }, data: { bindPasswordEnc: encryptSecret(BIND_PASSWORD) } })
    await inStep(l, 5, 'join', { prepStepAt: at(62 * MIN) })
    await l.passAt(63 * MIN)
    expect((await row('d5'))?.prepStep).toBe('verify')
  })

  it.each(['resolve: win32_9003 0x80131501', 'resolve: TimeoutException 0x80131505', 'join: win32_1355 0x80131501'])('says that the desktop does not find the domain once 5 minutes of tries have shown it: %s', async detail => {
    await pool()
    const l = lab({ joinDomain: vi.fn(async () => ({ ok: false as const, detail })) })
    await inStep(l, 1, 'join')
    await l.upTo(5 * MIN)
    expect(await row()).toMatchObject({ state: 'provisioning', prepStep: 'join' })
    await l.passAt(6 * MIN)
    expect(await row()).toMatchObject({ state: 'error', error: 'rdp_domain_not_found' })
    expect(audits(l, 'vdi.desktop.provision')[0].details).toMatchObject({ detail })
  })

  it('does not count towards it the time the directory was away: its DNS often comes back after it', async () => {
    await pool()
    const l = lab()
    await inStep(l, 1, 'join')
    silentDirectory()
    await l.upTo(8 * MIN)
    ad.fault = () => undefined
    const { joinDomain } = l.deps
    l.deps.joinDomain = vi.fn(async () => ({ ok: false as const, detail: 'resolve: win32_1460 0x80131501' }))
    await l.upTo(10 * MIN)
    l.deps.joinDomain = joinDomain
    await l.passAt(11 * MIN)
    expect(await row()).toMatchObject({ prepStep: 'verify', error: null })
  })

  it.each(['join: TimeoutException 0x80131505', 'join: win32_1311 0x80131501', AGENT_SILENT])('tries again with another password after %s', async detail => {
    await pool()
    const l = lab()
    await inStep(l, 1, 'join')
    const { joinDomain } = l.deps
    const first: string[] = []
    l.deps.joinDomain = async (_p, _d, input) => { first.push(input.password); return { ok: false as const, detail } }
    await l.passAt(MIN)
    expect(await row()).toMatchObject({ prepStep: 'join', error: null })
    l.deps.joinDomain = joinDomain
    await l.passAt(2 * MIN)
    expect(l.joins[0].password).not.toBe(first[0])
    expect((await row())?.prepStep).toBe('verify')
  })

  it('fails at once on a refusal of Windows', async () => {
    await pool()
    const l = lab({ joinDomain: vi.fn(async () => ({ ok: false as const, detail: 'join: win32_1326 0x80131501' })) })
    await inStep(l, 1, 'join')
    await l.passAt(MIN)
    expect(await row()).toMatchObject({ state: 'error', error: 'rdp_domain_join_failed' })
    expect(audits(l, 'vdi.desktop.provision')[0].details).toMatchObject({ detail: 'join: win32_1326 0x80131501' })
  })

  it.each(['join', 'verify'])('fails at once in %s when Windows is in another domain, without a word to ours', async step => {
    await pool()
    const l = lab()
    await inStep(l, 1, step)
    Object.assign(l.inside(28601), { domain: 'other.test' })
    await l.passAt(MIN)
    expect(await row()).toMatchObject({ state: 'error', error: 'rdp_domain_join_failed' })
    expect(ad.connections).toEqual([])
    expect(l.deps.renewMachinePassword).not.toHaveBeenCalled()
  })

  it('is given back free, joined or not, in a pool that stops offering RDP', async () => {
    await pool({ protocols: [] })
    const l = lab()
    await inStep(l, 1, 'join')
    await l.upTo(3 * MIN)
    expect(await row()).toMatchObject({ state: 'ready', prepStep: null, error: null })
    expect(ad.connections).toEqual([])
  })
})

describe('after the join', () => {
  const joined = async (l: Lab) => { await inStep(l, 1, 'join'); await l.passAt(MIN); expect((await row())?.prepStep).toBe('verify') }

  const renewal = (detail: string) => (l: Lab) => { l.deps.renewMachinePassword = vi.fn(async () => ({ ok: false as const, detail })) }
  // A member whose channel is not up yet may only wait for a replication, or for its controller.
  it.each([
    ['it is no member after its restart', 5, (l: Lab) => { l.inside(28601).domain = null }, 'not_joined'],
    ['its secure channel is down', 30, (l: Lab) => { l.inside(28601).secret = 'another' }, 'reset: win32_5 0x80131501'],
    ['its controller cannot be reached', 30, renewal('reset: win32_1311 0x80131501'), 'reset: win32_1311 0x80131501'],
    ['its password cannot be changed', 30, renewal('renew: win32_1311 0x80131501'), 'renew: win32_1311 0x80131501'],
    ['its channel is down after that', 30, renewal('channel: channel_down 0x80131501'), 'channel: channel_down 0x80131501'],
  ] as const)('is not believed while %s, %i minutes at most', async (_what, minutes, change, detail) => {
    await pool()
    const l = lab()
    await joined(l)
    change(l)
    const end = (minutes + 1) * MIN
    await l.upTo(end - 1)
    expect(await row()).toMatchObject({ state: 'provisioning', prepStep: 'verify', adJoinedAt: null, rdpCertFingerprint: null })
    expect(l.deps.guestIdentity).toHaveBeenCalledTimes(0)
    await l.passAt(end)
    expect(await row()).toMatchObject({ state: 'error', error: 'rdp_domain_join_failed', adJoinedAt: null })
    expect(audits(l, 'vdi.desktop.provision')[0].details).toMatchObject({ step: 'verify', detail })
    expect(audits(l, JOINED)).toEqual([])
  })

  it('is not in error for one look without an answer in those 30 minutes', async () => {
    await pool()
    const l = lab()
    await joined(l)
    l.having.delete('dc1.corp.test')
    await l.upTo(20 * MIN)
    const { readDomain } = l.deps
    l.deps.readDomain = vi.fn(async () => { throw new Error('Proxmox is away') })
    await l.passAt(21 * MIN)
    expect(await row()).toMatchObject({ state: 'provisioning', prepStep: 'verify' })
    l.deps.readDomain = readDomain
    l.having.add('dc1.corp.test')
    await l.passAt(22 * MIN)
    expect((await row())?.adJoinedAt).toEqual(at(22 * MIN))
  })

  it('speaks to the controller that has the computer, not to the one Windows picks', async () => {
    await pool()
    const l = lab()
    l.having.delete('dc2.corp.test')
    await joined(l)
    await l.upTo(4 * MIN)
    expect(await row()).toMatchObject({ state: 'ready', adController: 'dc1.corp.test', adJoinedAt: at(2 * MIN) })
    expect(l.deps.renewMachinePassword).toHaveBeenCalledWith(expect.anything(), expect.anything(), { domain: 'corp.test', controller: 'dc1.corp.test' })
    expect(l.deps.readDomain).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), 'dc1.corp.test')
  })

  it('lets Windows choose when the domain no longer has that controller', async () => {
    await pool()
    const l = lab()
    await joined(l)
    await prismaTest.vdiDomain.update({ where: { id: 'dom1' }, data: { controllers: ['dc2.corp.test'] } })
    l.having.delete('dc1.corp.test')
    await l.upTo(3 * MIN)
    expect(await row()).toMatchObject({ prepStep: 'stop', adJoinedAt: at(2 * MIN) })
    expect(l.deps.renewMachinePassword).toHaveBeenCalledWith(expect.anything(), expect.anything(), { domain: 'corp.test', controller: null })
  })

  it('changes its password again when it had joined before, and joins once more', async () => {
    await pool()
    const l = lab()
    ad.computer('VDI-1', { description: computerMarker('d1') })
    await inStep(l, 1, 'join', { adJoinedAt: at(-60 * MIN), adController: 'dc1.corp.test' })
    await l.passAt(MIN)
    expect(await row()).toMatchObject({ prepStep: 'verify', adJoinedAt: null })
    await l.passAt(2 * MIN)
    expect((await row())?.adJoinedAt).toEqual(at(2 * MIN))
    expect(l.deps.renewMachinePassword).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['a renewal that is silent', (l: Lab) => { l.deps.renewMachinePassword = vi.fn(async () => ({ ok: false as const, detail: AGENT_SILENT })) }],
    ['a renewal that cannot run', (l: Lab) => { l.deps.renewMachinePassword = vi.fn(async () => ({ ok: false as const, detail: 'script_failed' })) }],
    ['a reading that fails', (l: Lab) => { l.deps.readDomain = vi.fn(async () => ({ status: 'pending' as const, detail: 'domain: TimeoutException 0x80131505' })) }],
    ['a reading that is silent', (l: Lab) => { l.deps.readDomain = vi.fn(async () => ({ status: 'pending' as const })) }],
  ])('keeps its 30 minutes, and what was wrong with its channel, through %s', async (_what, change) => {
    await pool()
    const l = lab()
    await joined(l)
    l.having.delete('dc1.corp.test')
    await l.upTo(4 * MIN)
    change(l)
    await l.upTo(31 * MIN - 1)
    expect(await row()).toMatchObject({ state: 'provisioning', prepStep: 'verify' })
    await l.passAt(31 * MIN)
    expect(await row()).toMatchObject({ state: 'error', error: 'rdp_domain_join_failed' })
    expect(audits(l, 'vdi.desktop.provision')[0].details).toMatchObject({ detail: 'reset: win32_5 0x80131501' })
  })

  it('has its 30 minutes too when Windows says that the channel is down, and the renewal never answers', async () => {
    await pool()
    const l = lab({ renewMachinePassword: vi.fn(async () => ({ ok: false as const, detail: AGENT_SILENT })) })
    await joined(l)
    l.having.delete('dc1.corp.test')
    await l.upTo(31 * MIN - 1)
    expect((await row())?.state).toBe('provisioning')
    await l.passAt(31 * MIN)
    expect(audits(l, 'vdi.desktop.provision')[0].details).toMatchObject({ detail: 'channel_down' })
  })

  it('still wants its secure channel up when its certificate is read, 30 minutes at most', async () => {
    await pool()
    const l = lab()
    await joined(l)
    await l.passAt(2 * MIN)
    expect((await row())?.adJoinedAt).not.toBeNull()
    l.having.delete('dc1.corp.test')
    await l.upTo(32 * MIN - 1)
    expect(await row()).toMatchObject({ state: 'provisioning', prepStep: 'verify', rdpCertFingerprint: null })
    await l.passAt(32 * MIN)
    expect(await row()).toMatchObject({ state: 'error', error: 'rdp_domain_join_failed' })
    expect(audits(l, 'vdi.desktop.provision')[0].details).toMatchObject({ detail: 'channel_down' })
  })

  it('has the time to be read once its channel is back, and is not said to have failed by it', async () => {
    await pool()
    const l = lab()
    await joined(l)
    await l.passAt(2 * MIN)
    l.having.delete('dc1.corp.test')
    await l.upTo(20 * MIN)
    l.having.add('dc1.corp.test')
    l.deps.guestIdentity = vi.fn(async () => ({ status: 'pending' as const }))
    await l.upTo(32 * MIN - 1)
    expect((await row())?.state).toBe('provisioning')
    await l.passAt(32 * MIN)
    expect(await row()).toMatchObject({ state: 'error', error: 'rdp_verify_failed' })
  })
})

describe('a desktop that is deleted', () => {
  /** Joined, and deleted by an administrator. `over`: what differs in its row. */
  async function leaving(l: Lab, n = 1, over: Record<string, unknown> = {}, description = computerMarker(`d${n}`)) {
    const computer = ad.computer(`VDI-${n}`, { description })
    l.guests.set(28600 + n, { node: 'pve1', status: 'running', template: false, name: `vdi-${n}` })
    await prismaTest.vdiDesktop.create({
      data: { id: `d${n}`, poolId: 'p1', vmid: 28600 + n, node: 'pve1', name: `vdi-${n}`, state: 'deleting', adObjectGuid: computer.guid, adController: 'dc1.corp.test', adJoinedAt: NOW, ...over },
    })
    return computer
  }
  const names = () => ad.entries.filter(e => e.attrs.samaccountname).map(e => String(e.attrs.samaccountname[0]))

  it('takes its computer with it, once its VM is gone, and nothing else', async () => {
    await pool()
    ad.computer('VDI-7', { description: computerMarker('d7') })
    ad.computer('MAIL', { description: 'mail server' })
    const l = lab()
    const { guid } = await leaving(l)
    const destroy = l.deps.destroyDesktop
    l.deps.destroyDesktop = vi.fn(async (p, d) => { expect(names()).toContain('VDI-1$'); await destroy(p, d) })
    await l.passAt(MIN)
    expect(await row()).toBeNull()
    expect(names()).toEqual(['VDI-7$', 'MAIL$'])
    expect(audits(l, LEFT)).toEqual([{
      action: LEFT, category: 'vdi', resourceType: 'vdi_desktop', resourceId: 'd1', resourceName: 'vdi-1', tenantId: 'default',
      details: { poolId: 'p1', vmid: 28601, domainId: 'dom1', objectGuid: guid, result: 'deleted' },
    }])
    expect(audits(l, 'vdi.desktop.delete')).toHaveLength(1)
  })

  it('keeps its computer while its VM cannot be destroyed', async () => {
    await pool()
    const l = lab({ destroyDesktop: vi.fn(async () => { throw new Error('locked') }) })
    await leaving(l)
    await l.passAt(MIN)
    expect((await row())?.error).toBe('destroy_failed')
    expect(names()).toEqual(['VDI-1$'])
  })

  it.each([
    ['out of reach', 'ad_unreachable', silentDirectory],
    ['refusing', 'ad_refused', () => { ad.fault = op => (op === 'delete' ? 50 : undefined) }],
  ] as const)('stays, without its VM, and says why while the directory is %s; its pool and its domain stay too', async (_what, error, breaks) => {
    await pool({ deletingAt: NOW, enabled: false })
    const l = lab()
    await leaving(l)
    breaks()
    await l.passAt(MIN)
    await l.passAt(2 * MIN)
    expect(await row()).toMatchObject({ state: 'deleting', error })
    expect(l.guests.has(28601)).toBe(false)
    expect(l.deps.destroyDesktop).toHaveBeenCalledTimes(1)
    expect(names()).toEqual(['VDI-1$'])
    expect(audits(l, 'vdi.desktop.delete')).toEqual([])
    // Said once, not at every pass.
    expect(logged.filter(t => t.includes(error))).toHaveLength(1)
    await expect(deleteDomain('dom1')).rejects.toMatchObject({ code: 'domain_in_use' })

    ad.fault = () => undefined
    await l.passAt(3 * MIN)
    expect(await row()).toBeNull()
    expect(names()).toEqual([])
    expect(await prismaTest.vdiPool.count()).toBe(0)
    await deleteDomain('dom1')
  })

  it('never takes a computer that is no longer ours, and names it', async () => {
    await pool()
    const l = lab()
    const { guid } = await leaving(l, 1, {}, 'taken over by the helpdesk')
    await l.passAt(MIN)
    expect(await row()).toBeNull()
    expect(names()).toEqual(['VDI-1$'])
    expect(audits(l, LEFT)).toEqual([expect.objectContaining({ status: 'warning', errorMessage: 'ad_not_ours', details: expect.objectContaining({ objectGuid: guid, result: 'not_ours' }) })])
  })

  it('goes without a word on a computer that is gone already, as when ProxCenter stopped right after it removed it', async () => {
    await pool()
    const l = lab()
    await leaving(l)
    ad.entries = ad.entries.filter(e => !e.attrs.samaccountname)
    await l.passAt(MIN)
    expect(await row()).toBeNull()
    expect(audits(l, LEFT)).toEqual([])
  })

  it.each([['no GUID', null], ['the GUID of an earlier one', randomUUID()]])('has its computer found by its marker when ProxCenter stopped before it could record it: %s', async (_what, adObjectGuid) => {
    await pool()
    const l = lab()
    const { guid } = await leaving(l, 1, { adObjectGuid })
    // Same name for one that is not ours: left alone.
    await leaving(l, 2, { adObjectGuid: null }, 'theirs')
    await l.passAt(MIN)
    expect(await prismaTest.vdiDesktop.count()).toBe(0)
    expect(names()).toEqual(['VDI-2$'])
    expect(audits(l, LEFT)).toEqual([expect.objectContaining({ resourceId: 'd1', details: expect.objectContaining({ objectGuid: guid }) })])
  })

  it('does not wait for the directory when nothing was ever asked of it', async () => {
    await pool()
    const l = lab()
    ad.entries = []
    await leaving(l, 1, { adObjectGuid: null, adController: null, adJoinedAt: null })
    silentDirectory()
    await l.passAt(MIN)
    expect(await row()).toBeNull()
    expect(ad.connections).toEqual([])
  })

  it('goes, and names the computer it leaves, when its pool has no domain any more', async () => {
    await pool({ domainId: null })
    const l = lab()
    const { guid } = await leaving(l)
    await l.passAt(MIN)
    expect(await row()).toBeNull()
    expect(audits(l, LEFT)).toEqual([expect.objectContaining({ status: 'warning', errorMessage: 'ad_domain_unknown', details: expect.objectContaining({ objectGuid: guid }) })])
    expect(names()).toEqual(['VDI-1$'])
  })

  it('says that the computer it leaves is that of a server, in a pool of applications', async () => {
    await pool({ type: 'apps', domainId: null })
    const l = lab()
    await leaving(l)
    await l.passAt(MIN)
    expect(audits(l, LEFT)).toEqual([expect.objectContaining({ errorMessage: 'ad_domain_unknown', details: expect.objectContaining({ server: true }) })])
  })

  it('asks another controller when the domain no longer has the one it spoke to', async () => {
    await pool()
    const l = lab()
    await leaving(l, 1, { adController: 'retired.corp.test' })
    await l.passAt(MIN)
    expect(names()).toEqual([])
    expect(audits(l, LEFT)).toEqual([expect.objectContaining({ details: expect.objectContaining({ result: 'deleted' }) })])
  })

  it('names the computer another controller does not have: it may only not have it yet', async () => {
    await pool()
    const l = lab()
    const { guid } = await leaving(l, 1, { adController: 'retired.corp.test' })
    ad.entries = ad.entries.filter(e => !e.attrs.samaccountname)
    await l.passAt(MIN)
    expect(await row()).toBeNull()
    expect(audits(l, LEFT)).toEqual([expect.objectContaining({ status: 'warning', errorMessage: 'ad_gone_elsewhere', details: expect.objectContaining({ objectGuid: guid, result: 'gone' }) })])
  })

  it.each([
    ['mute before the sign-in', 'hello'],
    ['mute once it has the password', 'bind'],
  ])('asks another controller when the one it spoke to is %s, a day after its join and not before', async (_what, muted) => {
    await pool()
    const l = lab()
    await leaving(l, 1, { adJoinedAt: at(-24 * 60 * MIN + 2 * MIN) })
    await leaving(l, 2, { adJoinedAt: null })
    ad.fault = (op, _dn, dc) => (dc === 'dc1.corp.test' && op === muted ? 'mute' : undefined)
    await l.passAt(MIN)
    expect((await row())?.error).toBe('ad_unreachable')
    expect(ad.connections).not.toContain('dc2.corp.test')
    await l.passAt(2 * MIN)
    expect(await row()).toBeNull()
    expect(names()).toEqual(['VDI-2$'])
    await l.upTo(5 * MIN)
    expect((await row('d2'))?.error).toBe('ad_unreachable')
  })

  describe('whose computer an administrator has ProxCenter forget', () => {
    const p1 = () => prismaTest.vdiPool.findUniqueOrThrow({ where: { id: 'p1' } })
    const forget = async (...ids: string[]) => forgetComputers(await p1(), ids)

    it('goes at once with its pool and its domain, when nobody answers there any more', async () => {
      await pool({ deletingAt: NOW, enabled: false })
      const l = lab()
      await leaving(l)
      silentDirectory()
      await l.passAt(MIN)
      expect(await forget('d1')).toEqual(['d1'])
      await l.passAt(2 * MIN)
      expect(await prismaTest.vdiPool.count()).toBe(0)
      await deleteDomain('dom1')
      expect(audits(l, LEFT)).toEqual([])
    })

    it('is left alone by a removal that signs in after that: the journal says that its computer stays', async () => {
      await pool()
      const l = lab()
      await leaving(l)
      silentDirectory()
      await l.passAt(MIN)
      let forgotten: string[] = []
      ad.fault = async op => { if (op === 'bind') forgotten = await forget('d1'); return undefined }
      await l.passAt(2 * MIN)
      expect(forgotten).toEqual(['d1'])
      expect(await row()).toBeNull()
      expect(names()).toEqual(['VDI-1$'])
      expect(audits(l, LEFT)).toEqual([])
      expect(audits(l, 'vdi.desktop.delete')).toEqual([])
    })

    it('is not forgotten once its removal has begun, which alone writes its row and the journal', async () => {
      await pool()
      const l = lab()
      await leaving(l)
      ad.fault = op => (op === 'delete' ? 50 : undefined)
      await l.passAt(MIN)
      expect((await row())?.error).toBe('ad_refused')
      let forgotten: string[] | null = null
      ad.fault = async op => { if (op === 'delete') forgotten ??= await forget('d1'); return undefined }
      await l.passAt(2 * MIN)
      expect(forgotten).toEqual([])
      expect(await row()).toBeNull()
      expect(names()).toEqual([])
      expect(audits(l, LEFT)).toEqual([expect.objectContaining({ details: expect.objectContaining({ result: 'deleted' }) })])
      expect(audits(l, 'vdi.desktop.delete')).toHaveLength(1)
    })
  })

  /** More desktops than a node takes jobs in a pass, their VMs gone, their directory away. */
  async function stuck(l: Lab) {
    for (let n = 1; n <= 25; n++) await leaving(l, n)
    silentDirectory()
    await l.upTo(3 * MIN)
    expect((await prismaTest.vdiDesktop.findMany()).map(d => d.error)).toEqual(Array(25).fill('ad_unreachable'))
    expect(l.deps.destroyDesktop).toHaveBeenCalledTimes(25)
  }

  it.each([['the same', false], ['a new', true]])('never takes the place of a VM to destroy or to make, for %s ProxCenter', async (_what, restart) => {
    await pool()
    const l = lab({ nextVmid: async () => 28700, cloneDesktop: vi.fn(async () => {}) })
    await stuck(l)
    if (restart) l.restart()
    await leaving(l, 60)
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { minSize: 1 } })
    vi.mocked(l.deps.guestOnPve).mockClear()
    await l.passAt(4 * MIN)
    expect(l.guests.has(28660)).toBe(false)
    expect(l.deps.cloneDesktop).toHaveBeenCalledTimes(1)
    // Proxmox said that the other VMs are gone: it is not asked again.
    expect(l.deps.guestOnPve).toHaveBeenCalledTimes(1)

    ad.fault = () => undefined
    await l.passAt(5 * MIN)
    expect(await prismaTest.vdiDesktop.count({ where: { state: 'deleting' } })).toBe(0)
    expect(names()).toEqual([])
    expect(audits(l, 'vdi.desktop.delete')).toHaveLength(26)
  }, 30_000)

  it('has its VM destroyed before those that may have none are looked for', async () => {
    await pool()
    const l = lab()
    for (let n = 1; n <= 25; n++) { await leaving(l, n); l.guests.delete(28600 + n) }
    await leaving(l, 60)
    await l.passAt(MIN)
    expect(l.guests.has(28660)).toBe(false)
  })

  it.each([['its computer is gone', true], ['its computer is there', false]])('is removed and journaled once, when an earlier removal ends while a pass begins: %s', async (_what, gone) => {
    await pool()
    const l = lab()
    await leaving(l, 1, { error: 'ad_unreachable' })
    l.guests.delete(28601)
    if (gone) ad.entries = ad.entries.filter(e => !e.attrs.samaccountname)
    const { readGuests } = l.deps
    // The pass has read its rows by then.
    l.deps.readGuests = async id => { await prismaTest.vdiDesktop.deleteMany(); return readGuests(id) }
    const report = await l.passAt(MIN)
    expect(report.destroyed).toBe(0)
    expect(vi.mocked(l.deps.audit)).not.toHaveBeenCalled()
    expect(ad.connections).toEqual([])
    expect(l.deps.memory!.gone.size).toBe(0)
  })

  it('comes after those whose directory was asked longer ago', async () => {
    await pool()
    const l = lab()
    for (const [n, triedAt] of [[1, 30], [2, 10], [3, 20]] as const) {
      await leaving(l, n, { error: 'ad_refused' })
      l.guests.delete(28600 + n)
      l.deps.memory!.gone.set(`d${n}`, { node: 'pve1', vmGone: false, triedAt })
    }
    await l.passAt(MIN)
    expect(audits(l, LEFT).map(a => a.resourceId)).toEqual(['d2', 'd3', 'd1'])
  })

  it('has its VM destroyed again when it is back, from a backup or under a cache that was late', async () => {
    await pool()
    const l = lab()
    await leaving(l)
    silentDirectory()
    await l.passAt(MIN)
    l.guests.set(28601, { node: 'pve1', status: 'stopped', template: false, name: 'vdi-1' })
    await l.passAt(2 * MIN)
    expect(l.guests.has(28601)).toBe(false)
    expect(l.deps.destroyDesktop).toHaveBeenCalledTimes(2)
  })

  describe('with a directory that takes its time', () => {
    beforeEach(() => ad.hook({ connectTimeout: 1_500, timeout: 1_500 }))
    afterEach(() => ad.hook({ connectTimeout: 400, timeout: 400 }))
    const since = (t: number) => Date.now() - t

    it('is asked beside the jobs, which do not wait for its answer', async () => {
      await pool()
      const l = lab()
      await leaving(l, 1, { error: 'ad_unreachable' })
      l.guests.delete(28601)
      await leaving(l, 2)
      ad.fault = () => 'mute'
      const started = Date.now()
      let destroyed = Infinity
      const destroy = l.deps.destroyDesktop
      l.deps.destroyDesktop = vi.fn(async (p, d) => { await destroy(p, d); destroyed = since(started) })
      await l.passAt(MIN)
      expect(destroyed).toBeLessThan(1_000)
      // The pass itself did wait: it had the time.
      expect(since(started)).toBeGreaterThan(1_400)
    })

    it('is not waited for by a pass that was long already: the next one would come late', async () => {
      await pool()
      const l = lab()
      const { readGuests } = l.deps
      l.deps.readGuests = async id => { l.clock.t = new Date(l.clock.t.getTime() + 20_000); return readGuests(id) }
      await leaving(l)
      ad.fault = () => 'mute'
      const started = Date.now()
      await l.passAt(MIN)
      expect(since(started)).toBeLessThan(1_200)
      await vi.waitFor(async () => expect((await row())?.error).toBe('ad_unreachable'), { timeout: 4_000 })
    })

    it('makes no VM wait, nor the pass more than its bound, and asks once at a time', async () => {
      await pool()
      const l = lab({ queue: { retries: 0, backoffMs: [0], leavingMs: 100 } })
      await leaving(l)
      ad.fault = () => 'mute'
      let started = Date.now()
      await l.passAt(MIN)
      expect(since(started)).toBeLessThan(1_200)
      const underWay = l.deps.memory!.domains.get('dom1')?.leaving
      expect(underWay).toBeInstanceOf(Promise)

      let destroyed = Infinity
      const destroy = l.deps.destroyDesktop
      l.deps.destroyDesktop = vi.fn(async (p, d) => { await destroy(p, d); destroyed = since(started) })
      await leaving(l, 2)
      started = Date.now()
      await l.passAt(2 * MIN)
      expect(destroyed).toBeLessThan(1_000)
      expect(since(started)).toBeLessThan(1_200)
      expect(ad.connections).toHaveLength(1)
      expect(l.deps.memory!.domains.get('dom1')?.leaving).toBe(underWay)

      // It ends by itself, and the next pass finds both.
      await vi.waitFor(async () => expect((await row())?.error).toBe('ad_unreachable'), { timeout: 4_000 })
      ad.fault = () => undefined
      l.deps.queue = { retries: 0, backoffMs: [0] }
      await l.passAt(3 * MIN)
      expect(await prismaTest.vdiDesktop.count()).toBe(0)
      expect(names()).toEqual([])
    })
  })

  it('leaves a service account alone that a connecting user has found refused', async () => {
    await pool()
    const domain = await prismaTest.vdiDomain.update({ where: { id: 'dom1' }, data: { bindPasswordEnc: encryptSecret('wrong') } })
    await expect(withStoredDirectory(domain, async () => {}, { now: () => NOW.getTime() })).rejects.toThrow('ad_bind_refused')
    const l = lab()
    await leaving(l, 1)
    await l.passAt(MIN)
    expect((await row())?.error).toBe('ad_refused')
    expect(ad.binds).toHaveLength(1)
  })

  it('costs a refused service account one try, however many desktops and passes', async () => {
    await pool()
    await prismaTest.vdiDomain.update({ where: { id: 'dom1' }, data: { bindPasswordEnc: encryptSecret('wrong') } })
    const l = lab()
    for (const n of [1, 2, 3]) await leaving(l, n)
    await l.upTo(5 * MIN)
    expect((await prismaTest.vdiDesktop.findMany()).map(d => d.error)).toEqual(Array(3).fill('ad_refused'))
    expect(ad.binds).toHaveLength(1)
  })

  it.each([
    ['before the computer is created', async () => ad.binds.length > 0, []],
    ['before its GUID is recorded', async () => ad.byName('vdi-1') !== undefined, ['add']],
    ['before the desktop is asked to join', async () => Boolean((await row())?.adObjectGuid), ['add']],
  ] as const)('during its join, %s: it is not joined, and leaves nothing behind', async (_what, now, written) => {
    await pool()
    const l = lab()
    await inStep(l, 1, 'join')
    // The lease is looked at right before each thing that is recorded or asked.
    l.deps.acquireLease = vi.fn(async () => {
      if (await now()) await prismaTest.vdiDesktop.updateMany({ data: { state: 'deleting' } })
      return true
    })
    await l.passAt(MIN)
    expect((await row())?.state).toBe('deleting')
    expect(writes().map(o => o.op)).toEqual(written)
    expect(l.joins).toEqual([])
    await l.passAt(2 * MIN)
    expect(await row()).toBeNull()
    expect(names()).toEqual([])
  })

  it('waits for the end of a question about its join, which may still create the computer', async () => {
    await pool()
    const l = lab()
    await leaving(l)
    const prep = { key: 'join', since: 0, seenAt: 0, looks: 0, gaps: 0, call: { key: 'join', since: 0, ended: false, answer: Promise.resolve(null) } }
    l.deps.memory!.prep.set('d1', prep)
    await l.passAt(MIN)
    expect(await row()).toMatchObject({ state: 'deleting', error: null })
    expect(l.guests.has(28601)).toBe(false)
    prep.call.ended = true
    await l.passAt(2 * MIN)
    expect(await row()).toBeNull()
  })
})
