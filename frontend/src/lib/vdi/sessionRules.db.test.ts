/**
 * roadmap#285: what a pool decides for the desktops its users have left, and for
 * those to keep on (sessionRules.ts). Rows are real, Proxmox and the guests are fakes:
 * a desktop is signed out, then shut down, by nobody but us, and never under its user.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, testSchema, truncate } from '@/__tests__/setup/prisma-test'

vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))
vi.mock('@/lib/audit', () => ({ audit: vi.fn(async () => 'a') }))

const { runVdiPass, newReconcilerMemory } = await import('./reconciler')
const { askForDesktop, openSessionRow } = await import('./sessionState')
type Deps = Parameters<typeof runVdiPass>[0]

// The clock of the opening of a session is the real one.
const NOW = new Date()
const TICK = 30_000
const MIN = 60_000
const at = (ms: number) => new Date(NOW.getTime() + ms)
const PREPARED = { rdpCertFingerprint: 'sha256:stored', machineSid: 'S-1-5-21-9-9-9' }
const GB = 1 << 30
const fails = () => vi.fn(async () => { throw new Error('not in these tests') })

let logged: string[] = []

function lab(over: Partial<Deps> = {}) {
  const clock = { t: NOW }
  const guests = new Map<number, { node: string; status: string; template: boolean; name?: string; type?: string; mem?: number; maxmem?: number }>([[28600, { node: 'pve1', status: 'stopped', template: true, name: 'tpl' }]])
  /** VMIDs somebody is signed in to, and those they have on screen. */
  const [inside, onScreen] = [new Set<number>(), new Set<number>()]
  /** For how long the systems have been up. */
  const up = { ms: 60 * MIN }
  const no = fails()
  const deps: Deps = {
    licensed: async () => true,
    acquireLease: vi.fn(async () => true),
    readGuests: vi.fn(async () => guests),
    nextVmid: async () => null,
    cloneDesktop: no, destroyDesktop: vi.fn(async () => {}),
    guestOnPve: vi.fn(async (_p, vmid: number) => { const g = guests.get(vmid); return g ? { node: g.node, name: g.name ?? '' } : null }),
    startDesktop: vi.fn(async () => {}),
    shutdownDesktop: no,
    askShutdown: vi.fn(async (_p, d) => { guests.get(d.vmid)!.status = 'stopped' }),
    stopDesktop: no,
    desktopStopped: vi.fn(async (_p, d) => guests.get(d.vmid)?.status === 'stopped'),
    limitRdp: no,
    signOutDesktop: vi.fn(async (_p, d) => { inside.delete(d.vmid); return 'signed_out' as const }),
    lookAtDesktop: vi.fn(async (_p, d) => ({ signedIn: inside.has(d.vmid), connected: onScreen.has(d.vmid), upForMs: up.ms })),
    nodeMemory: vi.fn(async () => new Map([['pve1', 16 * GB]])),
    guestState: no, configureGuest: no, guestIdentity: no, windowsState: no, readDomain: no, joinDomain: no, renewMachinePassword: no, desktopAddress: no,
    prepareAppsServer: no, readServer: no, signOutCutSessions: no, publishApps: no, changeServerMembers: no,
    builds: { provisioning: () => false } as unknown as Deps['builds'],
    updates: { takeAway: no, warn: no, signOut: no },
    audit: vi.fn(async () => 'a'),
    now: () => clock.t,
    queue: { retries: 0, backoffMs: [0] },
    memory: newReconcilerMemory(),
    ...over,
  }
  const passAt = async (ms: number) => { clock.t = at(ms); return runVdiPass(deps) }
  return {
    deps, guests, inside, onScreen, up, clock, passAt,
    upTo: async (ms: number) => { for (let t = clock.t.getTime() - NOW.getTime() + TICK; t <= ms; t += TICK) await passAt(t) },
  }
}
type Lab = ReturnType<typeof lab>

const pool = (more: Record<string, unknown> = {}) => prismaTest.vdiPool.create({
  data: { id: 'p1', tenantId: 'default', connectionId: 'c1', name: 'sales', templateVmid: 28600, templateNode: 'pve1', namePattern: 'vdi-{n}', minSize: 0, maxSize: 9, spareCount: 0, ...more },
})
const change = (data: Record<string, unknown>) => prismaTest.vdiPool.update({ where: { id: 'p1' }, data })
const update = (data: Record<string, unknown>, id = 'd1') => prismaTest.vdiDesktop.update({ where: { id }, data })
const row = async (id = 'd1') => (await prismaTest.vdiDesktop.findUnique({ where: { id } }))!

/** A desktop whose user has just left, still signed in, with its VM. */
async function left(l: Lab, n = 1, more: Record<string, unknown> = {}, guest: Record<string, unknown> = {}) {
  l.guests.set(28600 + n, { node: 'pve1', status: 'running', template: false, name: `vdi-${n}`, maxmem: 2 * GB, ...guest })
  l.inside.add(28600 + n)
  await prismaTest.vdiDesktop.create({ data: { id: `d${n}`, poolId: 'p1', vmid: 28600 + n, node: 'pve1', name: `vdi-${n}`, state: 'assigned', assignedVdiUserId: 'u1', lastSessionEndAt: NOW, updatedAt: NOW, ...PREPARED, ...more } })
}
const signOuts = (l: Lab) => vi.mocked(l.deps.signOutDesktop).mock.calls.length
const shutdowns = (l: Lab) => vi.mocked(l.deps.askShutdown).mock.calls.length
const looks = (l: Lab) => vi.mocked(l.deps.lookAtDesktop).mock.calls.length
const starts = (l: Lab) => vi.mocked(l.deps.startDesktop).mock.calls.map(c => c[1].vmid)
const comeBack = (signedOutAt?: Date | null) => openSessionRow({ id: crypto.randomUUID(), desktopId: 'd1', vdiUserId: 'u1', portalId: null, protocol: 'rdp' }, signedOutAt)

beforeEach(async () => {
  logged = []
  vi.restoreAllMocks()
  for (const level of ['error', 'warn'] as const) vi.spyOn(console, level).mockImplementation((...said) => { logged.push(said.map(String).join(' ')) })
  await truncate(['vdi_sessions', 'vdi_entitlements', 'vdi_desktops', 'vdi_pools', 'vdi_users', 'vdi_realms'])
  if (!(await prismaTest.connection.findUnique({ where: { id: 'c1' } }))) {
    await prismaTest.$transaction([
      prismaTest.connection.create({ data: { id: 'c1', name: 'PVE', type: 'pve', baseUrl: 'https://pve:8006', apiTokenEnc: 'x' } }),
      prismaTest.providerConnection.create({ data: { connectionId: 'c1' } }),
    ])
  }
  await prismaTest.vdiRealm.create({ data: { id: 'r1', kind: 'ldap', name: 'corp' } })
  await prismaTest.vdiUser.create({ data: { id: 'u1', realmId: 'r1', tenantId: 'default', subject: 'u1', email: 'u1@x' } })
})

describe('the sign-out of a user who has left', () => {
  it('comes once the delay of the pool is over, once, and is journalled', async () => {
    await pool({ signOutMinutes: 15 })
    const l = lab()
    await left(l)
    await l.upTo(15 * MIN - TICK)
    expect(signOuts(l)).toBe(0)
    await l.upTo(15 * MIN)
    expect(l.deps.signOutDesktop).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'p1' }), expect.objectContaining({ vmid: 28601, machineSid: PREPARED.machineSid }))
    expect(await row()).toMatchObject({ state: 'assigned', signedOutAt: NOW, closingAt: null, shutDownAt: null })
    expect(l.deps.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'vdi.desktop.power', resourceId: 'd1', details: expect.objectContaining({ action: 'logoff', byRule: true, vdiUserId: 'u1' }) }))
    await l.upTo(60 * MIN)
    expect(signOuts(l)).toBe(1)
    expect(shutdowns(l)).toBe(0)
  })

  it('never comes in a pool that does not ask for it, whatever the time', async () => {
    await pool()
    const l = lab()
    await left(l)
    await l.passAt(0); await l.passAt(24 * 60 * MIN)
    expect(signOuts(l) + looks(l) + shutdowns(l)).toBe(0)
  })

  it('at once leaves the time of a page that is loaded again', async () => {
    await pool({ signOutMinutes: 0 })
    const l = lab()
    await left(l)
    await l.passAt(TICK - 1)
    expect(signOuts(l)).toBe(0)
    await l.passAt(TICK)
    expect(signOuts(l)).toBe(1)
  })

  it('counts from the disconnection when the pool changes, or when ProxCenter was stopped meanwhile', async () => {
    await pool()
    const l = lab()
    await left(l)
    await l.passAt(0)
    await change({ signOutMinutes: 60 })
    await l.passAt(180 * MIN)
    expect(signOuts(l)).toBe(1)
  })

  it.each([
    ['in use', { state: 'in_use' }], ['free, never used', { state: 'ready', assignedVdiUserId: null, lastSessionEndAt: null }], ['never opened', { lastSessionEndAt: null }],
    ['being deleted', { state: 'deleting' }], ['in error', { state: 'error', error: 'x' }], ['made before RDP', { rdpCertFingerprint: null, machineSid: null }],
    ['already signed out', { signedOutAt: at(1) }],
  ])('leaves alone a desktop %s', async (_what, of) => {
    await pool({ signOutMinutes: 15, powerPolicy: 'none' })
    const l = lab({ destroyDesktop: vi.fn(async () => { throw new Error('later') }) })
    await left(l, 1, of)
    await l.passAt(60 * MIN)
    expect(signOuts(l)).toBe(0)
  })

  it.each([['a pool being deleted', { deletingAt: NOW, enabled: false }], ['a pool made before RDP', { protocols: [] }]])('nor one of %s', async (_what, of) => {
    await pool({ signOutMinutes: 15, ...of })
    const l = lab()
    await left(l)
    await l.passAt(60 * MIN)
    expect(signOuts(l)).toBe(0)
  })

  it('goes on in a paused pool', async () => {
    await pool({ signOutMinutes: 15, enabled: false })
    const l = lab()
    await left(l)
    await l.passAt(15 * MIN)
    expect(signOuts(l)).toBe(1)
  })

  it('is given up when the user comes back, or the rule changes, at the last moment', async () => {
    await pool({ signOutMinutes: 15 })
    const l = lab()
    await left(l)
    l.deps.desktopStopped = vi.fn(async () => { await comeBack(); return false })
    await l.passAt(15 * MIN)
    expect(signOuts(l)).toBe(0)
    expect(await row()).toMatchObject({ state: 'in_use', closingAt: null })

    await prismaTest.vdiSession.deleteMany()
    await update({ state: 'assigned' })
    l.deps.desktopStopped = vi.fn(async () => { await change({ signOutMinutes: null }); return false })
    await l.passAt(18 * MIN)
    expect(signOuts(l)).toBe(0)
  })

  it('is done by one of two ProxCenters', async () => {
    await pool({ signOutMinutes: 15, powerPolicy: 'off_after_sign_out' })
    const [a, b] = [lab(), lab()]
    await left(a)
    b.guests.set(28601, a.guests.get(28601)!)
    await Promise.all([a.passAt(15 * MIN), b.passAt(15 * MIN)])
    expect(signOuts(a) + signOuts(b)).toBe(1)
    expect(shutdowns(a) + shutdowns(b)).toBe(1)
  })

  it('takes a desktop left by a process that is gone, not one of a process at work', async () => {
    await pool({ signOutMinutes: 15 })
    const l = lab()
    await left(l, 1, { closingAt: at(14 * MIN) })
    await l.upTo(16.5 * MIN)
    expect(signOuts(l)).toBe(0)
    await l.upTo(18 * MIN)
    expect(signOuts(l)).toBe(1)
  })

  it('is tried again two minutes later when somebody is still there, and the desktop can be opened meanwhile', async () => {
    await pool({ signOutMinutes: 15, powerPolicy: 'off_after_sign_out' })
    const l = lab({ signOutDesktop: vi.fn(async () => 'still_there' as const) })
    await left(l)
    await l.passAt(15 * MIN)
    expect(await row()).toMatchObject({ closingAt: null, signedOutAt: null })
    expect(logged.join()).toContain('its session is still open')
    await l.upTo(16.5 * MIN)
    expect(signOuts(l)).toBe(1)
    await l.upTo(17 * MIN)
    expect(signOuts(l)).toBe(2)
    expect((await row()).ruleError).toBeNull()
    await l.upTo(19 * MIN)
    expect((await row()).ruleError).toBe('not_signed_out')
    expect(shutdowns(l)).toBe(0)
  })

  it('of a desktop that does not answer is said after 3 minutes, never followed by a shutdown, and forgotten once it answers', async () => {
    await pool({ signOutMinutes: 15, powerPolicy: 'off_after_sign_out' })
    const l = lab()
    await left(l)
    await l.passAt(0)
    l.deps.signOutDesktop = vi.fn(async () => 'silent' as const)
    await l.upTo(17 * MIN)
    expect((await row()).ruleError).toBeNull()
    await l.upTo(20 * MIN)
    expect(await row()).toMatchObject({ ruleError: 'agent_silent', state: 'assigned', closingAt: null, signedOutAt: null })
    expect(shutdowns(l)).toBe(0)
    l.deps.signOutDesktop = vi.fn(async () => 'signed_out' as const)
    await l.upTo(22 * MIN)
    expect(await row()).toMatchObject({ ruleError: null, signedOutAt: NOW })
    expect(shutdowns(l)).toBe(1)
  })

  it('is no longer said to have failed once nothing is asked of the desktop', async () => {
    await pool({ signOutMinutes: 15 })
    const l = lab()
    await left(l, 1, { ruleError: 'agent_silent' })
    await change({ signOutMinutes: null })
    await l.passAt(16 * MIN)
    expect((await row()).ruleError).toBeNull()
  })

  it('and the questions leave their turn to the rest of the pool: the sign-outs first, and a few questions per pass', async () => {
    await pool({ signOutMinutes: 15, powerPolicy: 'off_after_sign_out', maxSize: 20 })
    const l = lab()
    for (let n = 1; n <= 12; n++) await left(l, n)
    await left(l, 13, { lastSessionEndAt: at(-15 * MIN) })
    await l.passAt(TICK)
    expect(signOuts(l)).toBe(1)
    expect(new Set(vi.mocked(l.deps.lookAtDesktop).mock.calls.map(c => c[1].vmid)).size).toBe(9)
    await l.passAt(2 * TICK)
    expect(new Set(vi.mocked(l.deps.lookAtDesktop).mock.calls.map(c => c[1].vmid)).size).toBe(13)
  })
})

describe('a user who works while ProxCenter believes the session lost', () => {
  it.each([['the sign-out', { signOutMinutes: 15 }], ['the shutdown', { powerPolicy: 'off_after_sign_out' }]])('is left alone by %s, and has the whole delay once they have really left', async (_what, rule) => {
    await pool({ ...rule, ...('signOutMinutes' in rule ? { powerPolicy: 'off_after_sign_out' } : {}) })
    const l = lab()
    await left(l)
    l.onScreen.add(28601)
    await l.upTo(40 * MIN)
    expect(signOuts(l) + shutdowns(l)).toBe(0)
    expect(await row()).toMatchObject({ state: 'assigned', closingAt: null, ruleError: null })
    expect((await row()).lastSessionEndAt!.getTime()).toBeGreaterThan(NOW.getTime() + 39 * MIN)
    // Said once, not at every pass.
    expect(logged.filter(x => x.includes('its user is connected'))).toHaveLength(1)
    l.onScreen.clear()
    await l.upTo(54 * MIN)
    expect(signOuts(l) + shutdowns(l)).toBe(0)
    if ('powerPolicy' in rule) return
    await l.upTo(56 * MIN)
    expect([signOuts(l), shutdowns(l)]).toEqual([1, 1])
  })

  it('is left alone too when they are back between the question and the sign-out', async () => {
    await pool({ signOutMinutes: 15, powerPolicy: 'off_after_sign_out' })
    const l = lab({ signOutDesktop: vi.fn(async () => 'connected' as const) })
    await left(l)
    await l.passAt(15 * MIN)
    expect(shutdowns(l)).toBe(0)
    expect(await row()).toMatchObject({ signedOutAt: null, closingAt: null, lastSessionEndAt: at(15 * MIN) })
  })
})

describe('the shutdown after a sign-out', () => {
  const OFF = { powerPolicy: 'off_after_sign_out' }

  it('follows the sign-out of the pool, and frees the desktop once its VM is off', async () => {
    await pool({ signOutMinutes: 15, ...OFF })
    const l = lab({ askShutdown: vi.fn(async () => {}) })
    await left(l)
    await l.upTo(15 * MIN)
    expect(shutdowns(l)).toBe(1)
    expect(await row()).toMatchObject({ signedOutAt: NOW, shutDownAt: null, closingAt: at(15 * MIN) })
    expect(l.deps.audit).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ action: 'shutdown', byRule: true }) }))
    await l.upTo(16 * MIN)
    expect((await row()).closingAt).not.toBeNull()
    l.guests.get(28601)!.status = 'stopped'
    await l.upTo(16.5 * MIN)
    expect(await row()).toMatchObject({ closingAt: null, shutDownAt: NOW })
    expect(shutdowns(l)).toBe(1)
  })

  it('is asked again of a desktop that stays on, as during its backup, which is said and leaves its user free to come back', async () => {
    await pool({ signOutMinutes: 15, ...OFF })
    const l = lab({ askShutdown: vi.fn(async () => {}) })
    await left(l)
    await l.upTo(17.5 * MIN)
    expect(shutdowns(l)).toBe(1)
    expect(await row()).toMatchObject({ ruleError: null })
    await l.upTo(18 * MIN)
    expect((await row()).closingAt).toBeNull()
    await l.upTo(26 * MIN)
    expect(shutdowns(l)).toBeGreaterThan(1)
    expect(await row()).toMatchObject({ signedOutAt: NOW, shutDownAt: null, ruleError: 'not_shut_down' })
    expect(vi.mocked(l.deps.audit).mock.calls.filter(([a]) => (a.details as any).action === 'shutdown')).toHaveLength(1)
    l.guests.get(28601)!.status = 'stopped'
    await l.upTo(35 * MIN)
    expect(await row()).toMatchObject({ shutDownAt: NOW, closingAt: null, ruleError: null })
    const asked = shutdowns(l)
    l.guests.get(28601)!.status = 'running'
    await l.upTo(60 * MIN)
    expect(shutdowns(l)).toBe(asked)
  })

  it('waits for a user who has just restarted their desktop, and comes if they do not', async () => {
    await pool(OFF)
    const l = lab()
    await left(l)
    l.inside.clear()
    l.up.ms = MIN
    await l.upTo(4 * MIN)
    expect(shutdowns(l)).toBe(0)
    l.up.ms = 6 * MIN
    await l.upTo(7 * MIN)
    expect(shutdowns(l)).toBe(1)
  })

  it('waits too when the time to sign out has come and nobody is signed in', async () => {
    await pool({ signOutMinutes: 15, ...OFF })
    const l = lab()
    await left(l)
    l.inside.clear()
    l.up.ms = MIN
    await l.passAt(15 * MIN)
    expect(signOuts(l) + shutdowns(l)).toBe(0)
    // Nobody was signed out: the journal does not say so.
    expect(l.deps.audit).not.toHaveBeenCalled()
    expect(await row()).toMatchObject({ signedOutAt: NOW, closingAt: null })
    l.up.ms = 6 * MIN
    await l.passAt(16 * MIN)
    expect(shutdowns(l)).toBe(1)
  })

  it('is not done under somebody who signed in since, whoever they are', async () => {
    await pool(OFF)
    const l = lab()
    await left(l, 1, { signedOutAt: NOW })
    await l.passAt(TICK)
    expect(shutdowns(l)).toBe(0)
  })

  it('never follows a mere disconnection: somebody is still signed in', async () => {
    await pool(OFF)
    const l = lab()
    await left(l)
    await l.upTo(30 * MIN)
    expect(shutdowns(l)).toBe(0)
    expect(looks(l)).toBeGreaterThan(3)
  })

  it('follows the sign-out of the user, which is asked of the desktop less and less often', async () => {
    await pool(OFF)
    const l = lab()
    await left(l)
    await l.passAt(0)
    expect(looks(l)).toBe(0)
    l.inside.clear()
    await l.passAt(TICK)
    expect(shutdowns(l)).toBe(1)
    expect(signOuts(l)).toBe(0)

    await left(l, 2)
    await l.upTo(60 * MIN)
    expect(looks(l)).toBeLessThan(25)
    const hour = looks(l)
    await l.upTo(120 * MIN)
    expect(looks(l) - hour).toBeLessThanOrEqual(5)
  })

  it('is not done to a desktop that does not answer', async () => {
    await pool(OFF)
    const l = lab({ lookAtDesktop: vi.fn(async () => null) })
    await left(l)
    await l.upTo(20 * MIN)
    expect(shutdowns(l)).toBe(0)
    expect((await row()).ruleError).toBe('agent_silent')
  })

  it('is not done again to a desktop that somebody started since', async () => {
    await pool(OFF)
    const l = lab()
    await left(l)
    l.inside.clear()
    await l.upTo(2 * TICK)
    l.guests.get(28601)!.status = 'running'
    await l.upTo(20 * MIN)
    expect(shutdowns(l)).toBe(1)
  })

  it('has nothing to do for one turned off from inside', async () => {
    await pool({ signOutMinutes: 15, ...OFF })
    const l = lab()
    await left(l, 1, {}, { status: 'stopped' })
    await l.passAt(15 * MIN)
    expect(signOuts(l) + shutdowns(l) + looks(l)).toBe(0)
    expect(await row()).toMatchObject({ signedOutAt: NOW, shutDownAt: NOW })
  })

  it('is given up when the lease is lost meanwhile, and tried again after a failure', async () => {
    await pool({ signOutMinutes: 15, ...OFF })
    const l = lab()
    await left(l)
    let mine = true
    l.deps.acquireLease = vi.fn(async () => mine)
    l.deps.signOutDesktop = vi.fn(async () => { mine = false; l.inside.clear(); return 'signed_out' as const })
    await l.passAt(15 * MIN)
    expect(shutdowns(l)).toBe(0)
    expect(await row()).toMatchObject({ signedOutAt: NOW, closingAt: null })
    mine = true
    await l.upTo(17 * MIN)
    expect(shutdowns(l)).toBe(1)
  })
})

describe('a user who comes back', () => {
  it('waits while their desktop closes, and opens it as usual afterwards', async () => {
    await pool()
    const l = lab()
    await left(l, 1, { closingAt: new Date() })
    expect(await comeBack()).toBeNull()
    expect(await row()).toMatchObject({ state: 'assigned' })
    await update({ closingAt: null, ruleError: 'agent_silent' })
    expect(await comeBack()).not.toBeNull()
    expect(await row()).toMatchObject({ state: 'in_use', ruleError: null, askedAt: null })
  })

  it('is not signed out while their desktop opens, which may take a while, nor for ever', async () => {
    await pool({ signOutMinutes: 15 })
    const l = lab()
    await left(l)
    // The clock of the opening is the real one.
    await update({ lastSessionEndAt: at(-15 * MIN) })
    expect(await askForDesktop('d1')).toEqual({ closingAt: null, signedOutAt: null })
    await l.passAt(TICK)
    expect(signOuts(l)).toBe(0)
    await l.upTo(5 * MIN)
    expect(signOuts(l)).toBe(1)
  })

  it('is not signed out while they load their page again, asked for just before its session ends', async () => {
    await pool({ signOutMinutes: 0 })
    const l = lab()
    await left(l, 1, { askedAt: at(-1_000) })
    await l.passAt(TICK)
    expect(signOuts(l)).toBe(0)
  })

  it('is not kept out by a process that is gone', async () => {
    await pool()
    const l = lab()
    await left(l, 1, { closingAt: new Date(Date.now() - 4 * MIN) })
    expect(await comeBack()).not.toBeNull()
    expect((await row()).closingAt).toBeNull()
  })

  it('is asked again when the desktop was closed while it was made ready for them', async () => {
    await pool()
    const l = lab()
    await left(l)
    await update({ signedOutAt: NOW })
    expect(await comeBack(null)).toBeNull()
    expect(await comeBack(NOW)).not.toBeNull()
  })
})

describe('the desktops of a pool that keeps them on', () => {
  const ON = { powerPolicy: 'always_on' }
  const FREE = { state: 'ready', assignedVdiUserId: null, lastSessionEndAt: null }
  const OFF = { status: 'stopped' }

  it('are started again when they are found off, those of the users first, and not more than every 5 minutes', async () => {
    await pool({ ...ON, maxConcurrentPerNode: 1 })
    const l = lab()
    await left(l, 1, FREE, OFF)
    await left(l, 2, {}, OFF)
    await left(l, 3)
    await l.passAt(0)
    expect(starts(l)).toEqual([28602, 28601])
    await l.upTo(4.5 * MIN)
    expect(starts(l)).toHaveLength(2)
    await l.passAt(5 * MIN)
    expect(starts(l)).toHaveLength(4)
    expect(signOuts(l) + shutdowns(l)).toBe(0)
  })

  it.each([
    ['of a paused pool', { enabled: false }, {}, {}],
    ['of a pool that asks for nothing', { powerPolicy: 'none' }, {}, {}],
    ['in error', {}, { state: 'error', error: 'x' }, {}],
    ['whose VMID is another VM\'s', {}, {}, { name: 'prod-db' }],
  ])('are left off %s', async (_what, ofPool, ofDesktop, ofGuest) => {
    await pool({ ...ON, ...ofPool })
    const l = lab()
    await left(l, 1, { ...FREE, ...ofDesktop }, { ...OFF, ...ofGuest })
    await l.passAt(0)
    expect(starts(l)).toEqual([])
  })

  it('are started within the memory of their node, which the pool says when it is short, until it no longer is', async () => {
    await pool(ON)
    const l = lab({ nodeMemory: vi.fn(async () => new Map([['pve1', 9 * GB]])) })
    // 3 GB for a running VM of 3, 1 of the 4 a container may use: and 1 kept for the node: room for two desktops of 2.
    l.guests.set(9000, { node: 'pve1', status: 'running', template: false, type: 'qemu', mem: GB, maxmem: 3 * GB })
    l.guests.set(9001, { node: 'pve1', status: 'running', template: false, type: 'lxc', mem: GB, maxmem: 4 * GB })
    l.guests.set(9002, { node: 'pve2', status: 'running', template: false, maxmem: 64 * GB })
    for (const n of [1, 2, 3]) await left(l, n, FREE, OFF)
    await l.passAt(0)
    expect(starts(l)).toEqual([28601, 28602])
    expect((await prismaTest.vdiPool.findFirstOrThrow()).lastError).toBe('node_memory_full')
    l.guests.delete(9000)
    await l.passAt(5 * MIN)
    expect(new Set(starts(l))).toEqual(new Set([28601, 28602, 28603]))
    expect((await prismaTest.vdiPool.findFirstOrThrow()).lastError).toBeNull()
  })

  it('are left off when nobody can say how much memory there is', async () => {
    await pool(ON)
    const l = lab({ nodeMemory: fails() })
    await left(l, 1, FREE, OFF)
    await l.passAt(0)
    expect(starts(l)).toEqual([])
    expect(logged.join()).toContain('memory of the nodes')
  })
})
