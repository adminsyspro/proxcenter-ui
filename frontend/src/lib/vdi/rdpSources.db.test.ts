/**
 * roadmap#285: who may reach Remote Desktop on the desktops (rdpSources.ts). Rows are
 * real, the guests are fakes that hold what they were last told. What each system does
 * with it is in linuxScripts.test.ts and guestSession.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, testSchema, truncate } from '@/__tests__/setup/prisma-test'

vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))
vi.mock('@/lib/audit', () => ({ audit: vi.fn(async () => 'a') }))

const { runVdiPass, newReconcilerMemory } = await import('./reconciler')
const { wantedSources } = await import('./rdpSources')
type Deps = Parameters<typeof runVdiPass>[0]

const NOW = new Date()
const MIN = 60_000
const PORTAL = '10.77.0.1/32'
let logged: string[] = []

function lab(limitRdp?: Deps['limitRdp']) {
  const clock = { t: NOW }
  const guests = new Map<number, { node: string; status: string; template: boolean; name?: string }>([[28600, { node: 'pve1', status: 'stopped', template: true, name: 'tpl' }]])
  /** What each guest lets in, as it was last told. */
  const lets = new Map<number, string[]>()
  const no = vi.fn(async () => { throw new Error('not in these tests') })
  const deps: Deps = {
    licensed: async () => true,
    acquireLease: vi.fn(async () => true),
    readGuests: vi.fn(async () => guests),
    nextVmid: async () => null,
    cloneDesktop: no, destroyDesktop: no, startDesktop: no, shutdownDesktop: no, askShutdown: no, stopDesktop: no, desktopStopped: no,
    guestOnPve: vi.fn(async (_p, vmid: number) => { const g = guests.get(vmid); return g ? { node: g.node, name: g.name ?? '' } : null }),
    limitRdp: vi.fn(limitRdp ?? (async (_p, d, sources) => { lets.set(d.vmid, sources); return { ok: true as const, elsewhere: null } })),
    signOutDesktop: no, lookAtDesktop: no, nodeMemory: vi.fn(async () => new Map()),
    guestState: no, configureGuest: no, guestIdentity: no, windowsState: no, readDomain: no, joinDomain: no, renewMachinePassword: no, desktopAddress: no,
    prepareAppsServer: no, readServer: no, signOutCutSessions: no, publishApps: no, changeServerMembers: no,
    builds: { provisioning: () => false } as unknown as Deps['builds'],
    updates: { takeAway: no, warn: no, signOut: no },
    audit: vi.fn(async () => 'a'),
    now: () => clock.t,
    queue: { retries: 0, backoffMs: [0] },
    memory: newReconcilerMemory(),
  }
  return { deps, guests, lets, passAt: (ms: number) => { clock.t = new Date(NOW.getTime() + ms); return runVdiPass(deps) }, writes: () => vi.mocked(deps.limitRdp).mock.calls.length }
}
type Lab = ReturnType<typeof lab>

async function desktop(l: Lab, n = 1, more: Record<string, unknown> = {}, status = 'running') {
  l.guests.set(28600 + n, { node: 'pve1', status, template: false, name: `vdi-${n}` })
  await prismaTest.vdiDesktop.create({ data: { id: `d${n}`, poolId: 'p1', vmid: 28600 + n, node: 'pve1', name: `vdi-${n}`, state: 'ready', updatedAt: NOW, rdpCertFingerprint: 'sha256:stored', machineSid: 'S-1-5-21-9-9-9', ...more } })
}
const row = async (id = 'd1') => (await prismaTest.vdiDesktop.findUnique({ where: { id } }))!
const portal = (id: string, rdpSources: string[], more: Record<string, unknown> = {}) => prismaTest.vdiPortal.create({ data: { id, name: id, publicKey: `key-${id}`, allowedCidrs: ['127.0.0.1'], rdpSources, ...more } })
const setPortal = (id: string, data: Record<string, unknown>) => prismaTest.vdiPortal.update({ where: { id }, data })

beforeEach(async () => {
  logged = []
  vi.restoreAllMocks()
  for (const level of ['error', 'warn'] as const) vi.spyOn(console, level).mockImplementation((...said) => { logged.push(said.map(String).join(' ')) })
  await truncate(['vdi_sessions', 'vdi_entitlements', 'vdi_desktops', 'vdi_pools', 'vdi_users', 'vdi_portals', 'vdi_realms'])
  if (!(await prismaTest.connection.findUnique({ where: { id: 'c1' } }))) {
    await prismaTest.$transaction([
      prismaTest.connection.create({ data: { id: 'c1', name: 'PVE', type: 'pve', baseUrl: 'https://pve:8006', apiTokenEnc: 'x' } }),
      prismaTest.providerConnection.create({ data: { connectionId: 'c1' } }),
    ])
  }
  await prismaTest.vdiPool.create({ data: { id: 'p1', tenantId: 'default', connectionId: 'c1', name: 'sales', templateVmid: 28600, templateNode: 'pve1', namePattern: 'vdi-{n}', minSize: 0, maxSize: 9, spareCount: 0 } })
})

describe('the addresses to let in', () => {
  it('are those of every enabled portal, once each', async () => {
    await portal('a', ['10.0.0.2/32', '10.0.0.1/32']); await portal('b', ['10.0.0.1/32'])
    expect(await wantedSources()).toEqual(['10.0.0.1/32', '10.0.0.2/32'])
  })

  it('are any, as long as one enabled portal has none: its users would be shut out', async () => {
    await portal('a', [PORTAL]); await portal('b', [])
    expect(await wantedSources()).toEqual([])
    await setPortal('b', { enabled: false })
    expect(await wantedSources()).toEqual([PORTAL])
  })

  it('stay what they are without an enabled portal: nobody opens a desktop, and nobody is let in', async () => {
    expect(await wantedSources()).toBeNull()
    await portal('a', [PORTAL])
    const l = lab(); await desktop(l)
    await l.passAt(0)
    await setPortal('a', { enabled: false })
    await l.passAt(1)
    expect(l.lets.get(28601)).toEqual([PORTAL])
    expect(await row()).toMatchObject({ rdpSources: [PORTAL], rdpSourcesError: null })
  })
})

describe('a desktop', () => {
  it('is not asked anything when no portal says where it comes from', async () => {
    await portal('a', [])
    const l = lab(); await desktop(l)
    await l.passAt(0)
    expect(l.writes()).toBe(0)
  })

  it('is told once, again when they change, and opened again when they are taken away', async () => {
    await portal('a', [PORTAL])
    const l = lab(); await desktop(l)
    await l.passAt(0); await l.passAt(10 * MIN)
    expect(l.deps.limitRdp).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'p1' }), expect.objectContaining({ vmid: 28601, machineSid: 'S-1-5-21-9-9-9' }), [PORTAL], 0)
    expect(await row()).toMatchObject({ rdpSources: [PORTAL], rdpSourcesError: null })
    await setPortal('a', { rdpSources: ['10.77.0.2/32'] })
    await l.passAt(10 * MIN + 1)
    expect(l.lets.get(28601)).toEqual(['10.77.0.2/32'])
    await setPortal('a', { rdpSources: [] })
    await l.passAt(10 * MIN + 2)
    expect(l.lets.get(28601)).toEqual([])
    expect((await row()).rdpSources).toEqual([])
    expect(l.writes()).toBe(3)
  })

  it.each<[string, Record<string, unknown>, string]>([
    ['being prepared', { state: 'provisioning' }, 'running'],
    ['not prepared', { rdpCertFingerprint: null }, 'running'],
    ['switched off', {}, 'stopped'],
  ])('%s waits', async (_name, more, status) => {
    await portal('a', [PORTAL])
    const l = lab(); await desktop(l, 1, more, status)
    await l.passAt(0)
    expect(l.writes()).toBe(0)
    expect((await row())?.rdpSources).toEqual([])
  })

  it('somebody is connected to from elsewhere is left as it is, says from where, and is asked again', async () => {
    await portal('a', [PORTAL])
    let from: string | null = '10.0.0.7'
    const l = lab(async () => ({ ok: true, elsewhere: from })); await desktop(l, 1, { state: 'in_use' })
    await l.passAt(0)
    expect(await row()).toMatchObject({ rdpSources: [], rdpSourcesError: 'elsewhere 10.0.0.7' })
    await l.passAt(MIN)
    expect(l.writes()).toBe(1)
    from = null
    await l.passAt(6 * MIN)
    expect(await row()).toMatchObject({ rdpSources: [PORTAL], rdpSourcesError: null })
  })

  it('takes an address put right at once, and forgets the trouble when nothing is asked any more', async () => {
    await portal('a', [PORTAL])
    const l = lab(async (_p, _d, sources) => ({ ok: true, elsewhere: sources.includes('10.0.0.7/32') ? null : '10.0.0.7' })); await desktop(l); await desktop(l, 2)
    await l.passAt(0)
    expect((await row('d2')).rdpSourcesError).toBe('elsewhere 10.0.0.7')
    await setPortal('a', { rdpSources: ['10.0.0.7/32'] })
    await l.passAt(1)
    expect(await row()).toMatchObject({ rdpSources: ['10.0.0.7/32'], rdpSourcesError: null })
    await setPortal('a', { rdpSources: [PORTAL] })
    await l.passAt(2)
    expect((await row()).rdpSourcesError).toBe('elsewhere 10.0.0.7')
    // Back to what is in force there.
    await setPortal('a', { rdpSources: ['10.0.0.7/32'] })
    await l.passAt(3)
    expect((await row()).rdpSourcesError).toBeNull()
  })

  it.each<[string, () => Promise<any>]>([
    ['refuses', async () => ({ ok: false, detail: 'firewall: CimException' })],
    ['does not answer', async () => { throw new Error('agent_silent') }],
  ])('that %s says it, holds nobody else up, and is asked again', async (_name, answer) => {
    await portal('a', [PORTAL])
    const l = lab(async (_p, d) => (d.vmid === 28601 ? answer() : { ok: true, elsewhere: null })); await desktop(l); await desktop(l, 2)
    await l.passAt(0)
    expect(await row()).toMatchObject({ rdpSources: [], rdpSourcesError: 'not_written', state: 'ready' })
    expect(await row('d2')).toMatchObject({ rdpSources: [PORTAL], rdpSourcesError: null })
    expect(logged.join()).toContain('who may reach desktop d1')
    await l.passAt(6 * MIN)
    expect(l.writes()).toBe(3)
  })

  it.each<[string, string[][]]>([
    ['the addresses are taken away', [[PORTAL], []]],
    ['they are what they were before', [[PORTAL], ['10.77.0.2/32'], [PORTAL]]],
  ])('whose answer was lost is told again, even when %s', async (_name, steps) => {
    await portal('a', [])
    let lost = false
    const l: Lab = lab(async (_p, d, sources) => {
      l.lets.set(d.vmid, sources)
      if (lost) throw new Error('agent_silent')
      return { ok: true, elsewhere: null }
    })
    await desktop(l)
    for (const [i, sources] of steps.entries()) {
      lost = i === steps.length - 2
      await setPortal('a', { rdpSources: sources })
      await l.passAt(i)
      expect(await row()).toMatchObject({ rdpSourcesUnsure: lost, rdpSourcesError: lost ? 'not_written' : null })
    }
    expect(l.lets.get(28601)).toEqual(steps.at(-1))
    expect((await row()).rdpSources).toEqual(steps.at(-1))
  })

  it('held back while it is not known what it lets in stays so', async () => {
    await portal('a', [PORTAL])
    const l = lab(async () => ({ ok: true, elsewhere: '10.0.0.7' })); await desktop(l, 1, { rdpSourcesUnsure: true }); await desktop(l, 2)
    await l.passAt(0)
    expect([(await row()).rdpSourcesUnsure, (await row('d2')).rdpSourcesUnsure]).toEqual([true, false])
  })

  it('says how many sessions are open there, the ended ones left out', async () => {
    await portal('a', [PORTAL])
    const l = lab(); await desktop(l, 1, { state: 'in_use' })
    await prismaTest.vdiRealm.create({ data: { id: 'r1', tenantId: 'default', kind: 'oidc', name: 'corp' } })
    await prismaTest.vdiUser.create({ data: { id: 'u1', realmId: 'r1', tenantId: 'default', subject: 's1', email: 'a@corp.test' } })
    for (const [id, endedAt] of [['s1', null], ['s2', NOW]] as const) await prismaTest.vdiSession.create({ data: { id, desktopId: 'd1', vdiUserId: 'u1', protocol: 'rdp', startedAt: NOW, lastSeenAt: NOW, endedAt } })
    await l.passAt(0)
    expect(l.deps.limitRdp).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.anything(), [PORTAL], 1)
  })

  it('is told again every hour, and once it is back: its disk may be of another day', async () => {
    await portal('a', [PORTAL])
    const l = lab(); await desktop(l)
    await l.passAt(0); await l.passAt(59 * MIN)
    expect(l.writes()).toBe(1)
    await l.passAt(61 * MIN)
    expect(l.writes()).toBe(2)
    const guest = l.guests.get(28601)!
    guest.status = 'stopped'; await l.passAt(62 * MIN)
    guest.status = 'running'; await l.passAt(63 * MIN)
    expect(l.writes()).toBe(3)
  })
})
