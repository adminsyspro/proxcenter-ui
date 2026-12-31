/**
 * roadmap#285: the update of a pool to another version of its template, pass after
 * pass. Rows are real, Proxmox and the guests are fakes. What an administrator may ask
 * is in poolUpdates.db.test.ts of the routes.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, testSchema, truncate } from '@/__tests__/setup/prisma-test'
import { makeBuild } from '@/__tests__/setup/vdi-build'

vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))

const { runVdiPass, newReconcilerMemory } = await import('./reconciler')
const { assignDesktop } = await import('./assign')
const { endUpdate } = await import('./poolUpdate')
type Deps = Parameters<typeof runVdiPass>[0]

const V1 = 501
const V2 = 502
const TICK = 30_000
const MIN = 60_000
const PREPARED = { rdpCertFingerprint: 'sha256:stored', machineSid: 'S-1-5-21-9-9-9' }
const PERSON = { id: 2, sid: 'S-1-5-21-1-2-3-1104', account: 'CORP\\alice', connected: true }
const info = (people = 0) => ({ sessions: Array.from({ length: people }, (_, i) => ({ ...PERSON, id: 2 + i, sid: `${PERSON.sid}${i}` })), trialDays: 97, roleInService: true, overridden: [], welcomeMessage: false })

let logged: string[] = []
let guests: Map<number, { node: string; status: string; template: boolean; name?: string }>
/** The templates as Proxmox has them, with the note of their build. */
let onPve: Map<number, { node: string; config: Record<string, unknown> }>
let clock: Date
let deps: Deps
/** Who is on each server, by its VMID. */
let people: Map<number, number>
/** Servers that do not answer. */
let silent: Set<number>
/** The fewest servers open at the end of a pass. */
let fewestOpen: number

function newDeps(): Deps {
  const no = vi.fn(async () => { throw new Error('not in these tests') })
  let next = 700
  return {
    licensed: async () => true,
    acquireLease: vi.fn(async () => true),
    readGuests: vi.fn(async () => guests),
    nextVmid: vi.fn(async (_p, taken: Set<number>) => { while (taken.has(next) || guests.has(next)) next++; return next }),
    cloneDesktop: vi.fn(async (_p, vmid: number, name: string) => { guests.set(vmid, { node: 'pve1', status: 'running', template: false, name }) }),
    destroyDesktop: vi.fn(async (_p, d) => { guests.delete(d.vmid) }),
    guestOnPve: vi.fn(async (_p, vmid: number) => { const g = guests.get(vmid); return g ? { node: g.node, name: g.name ?? '' } : null }),
    startDesktop: vi.fn(async () => {}), shutdownDesktop: vi.fn(async () => {}), askShutdown: vi.fn(async () => {}), stopDesktop: vi.fn(async () => {}), desktopStopped: vi.fn(async () => true),
    limitRdp: vi.fn(async () => { throw new Error('not in these tests') }), signOutDesktop: vi.fn(async () => { throw new Error('not in these tests') }), lookAtDesktop: vi.fn(async () => { throw new Error('not in these tests') }), nodeMemory: vi.fn(async () => new Map()),
    // The preparation of a new desktop is in reconciler.db.test.ts: `made` ends it here.
    guestState: vi.fn(async () => ({ status: 'pending' as const, detail: 'agent_silent' })),
    configureGuest: no, guestIdentity: vi.fn(async () => ({ status: 'pending' as const, detail: 'x' })), windowsState: vi.fn(async () => ({ status: 'pending' as const, detail: 'x' })),
    readDomain: no, joinDomain: no, renewMachinePassword: no, desktopAddress: vi.fn(async () => ({ address: '10.42.0.9' })),
    prepareAppsServer: vi.fn(async () => ({ ok: true as const, state: 'ready' as const })),
    readServer: vi.fn(async (_p, d) => (silent.has(d.vmid) ? { status: 'pending' as const, detail: 'agent_silent' } : { status: 'ok' as const, info: info(people.get(d.vmid) ?? 0), cutForMs: null })),
    signOutCutSessions: vi.fn(async () => ({ ok: true as const, closed: [] })),
    publishApps: vi.fn(async () => ({ ok: true as const, missing: [] })),
    changeServerMembers: vi.fn(async () => ({ ok: true as const, members: {}, removed: [], refused: {} })),
    builds: { provisioning: () => false, copyOnPve: vi.fn(async (_o, vmid: number) => onPve.get(vmid) ?? null) } as unknown as Deps['builds'],
    updates: {
      takeAway: vi.fn(async (_p, d, updateId) => {
        if (silent.has(d.vmid)) return { ok: false as const, code: 'server_silent' }
        if ((people.get(d.vmid) ?? 0) > 0) return { ok: false as const, code: 'server_has_sessions' }
        const { count } = await prismaTest.vdiDesktop.updateMany({ where: { id: d.id, state: 'ready', maintenanceAt: { not: null } }, data: { state: 'deleting', updateId } })
        return count === 1 ? { ok: true as const, forced: false } : 'changed' as const
      }),
      warn: vi.fn(async () => 'warned' as const),
      signOut: vi.fn(async (_p, d) => { people.set(d.vmid, Math.max(0, (people.get(d.vmid) ?? 0) - 1)); return 'closed' as const }),
    },
    audit: vi.fn(async () => 'a'),
    now: () => clock,
    queue: { retries: 0, backoffMs: [0] },
    memory: newReconcilerMemory(),
  }
}

const rows = () => prismaTest.vdiDesktop.findMany({ orderBy: { vmid: 'asc' } })
const row = (id: string) => prismaTest.vdiDesktop.findUnique({ where: { id } })
const thePool = () => prismaTest.vdiPool.findUniqueOrThrow({ where: { id: 'p1' } })
const theUpdate = () => prismaTest.vdiPoolUpdate.findUniqueOrThrow({ where: { id: 'u1' } })
const phases = () => vi.mocked(deps.audit).mock.calls.map(([e]) => e).filter(e => e.action === 'vdi.pool.version').map(e => (e.details as { phase: string }).phase)
const isOpen = (d: Awaited<ReturnType<typeof rows>>[number]) => d.state === 'ready' && d.maintenanceAt === null

/** One pass, 30 s after the one before. Its clones are ready at once, unless `clones` says otherwise. */
async function pass(clones: 'made' | 'left' | 'broken' = 'made') {
  clock = new Date(clock.getTime() + TICK)
  await runVdiPass(deps)
  const { type } = await thePool()
  if (type === 'apps') fewestOpen = Math.min(fewestOpen, (await rows()).filter(isOpen).length)
  if (clones === 'made') await prismaTest.vdiDesktop.updateMany({ where: { state: 'provisioning' }, data: { state: 'ready', prepStep: null, ...PREPARED } })
  if (clones === 'broken') await prismaTest.vdiDesktop.updateMany({ where: { state: 'provisioning' }, data: { state: 'error', error: 'guest_agent_timeout' } })
}
const passes = async (n: number) => { for (let i = 0; i < n; i++) await pass() }
/** Until the update is over, at most `n` passes. */
async function toEnd(n = 60) {
  for (let i = 0; i < n; i++) {
    await pass()
    if ((await theUpdate()).endedAt) return i + 1
  }
  throw new Error('not over')
}

const pool = (more: Record<string, unknown> = {}) => prismaTest.vdiPool.create({
  data: { id: 'p1', tenantId: 'default', connectionId: 'c1', name: 'office', templateVmid: V1, templateNode: 'pve1', namePattern: 'vdi-{n}', minSize: 4, maxSize: 6, spareCount: 0, ...more },
})
async function desktop(n: number, more: Record<string, unknown> = {}) {
  guests.set(600 + n, { node: 'pve1', status: 'running', template: false, name: `vdi-${n}` })
  await prismaTest.vdiDesktop.create({ data: { id: `d${n}`, poolId: 'p1', vmid: 600 + n, node: 'pve1', name: `vdi-${n}`, state: 'ready', templateVmid: V1, ...PREPARED, ...more } })
}
const server = async (n: number, on = 0, more: Record<string, unknown> = {}) => {
  people.set(600 + n, on)
  await desktop(n, { serverInfo: info(on), serverSeenAt: clock, publishedApps: { written: 1 }, appsWrittenAt: clock, ...more })
}
const update = (more: Record<string, unknown> = {}) => prismaTest.vdiPoolUpdate.create({
  data: { id: 'u1', poolId: 'p1', buildId: 'b2', version: 2, fromVmid: V1, fromVersion: 1, startAt: clock, createdBy: 'admin', ...more },
})

beforeEach(async () => {
  logged = []
  vi.restoreAllMocks()
  for (const level of ['error', 'warn'] as const) vi.spyOn(console, level).mockImplementation((...said) => { logged.push(said.map(String).join(' ')) })
  await truncate(['vdi_sessions', 'vdi_entitlements', 'vdi_apps', 'vdi_pool_updates', 'vdi_desktops', 'vdi_pools', 'vdi_domain_tenants', 'vdi_domains', 'vdi_users', 'vdi_realms', 'vdi_template_builds', 'vdi_templates'])
  clock = new Date()
  await prismaTest.tenant.upsert({ where: { id: 'default' }, update: {}, create: { id: 'default', name: 'Default', slug: 'default', createdAt: clock, updatedAt: clock } as any })
  if (!(await prismaTest.connection.findUnique({ where: { id: 'c1' } }))) {
    await prismaTest.$transaction([
      prismaTest.connection.create({ data: { id: 'c1', name: 'PVE', type: 'pve', baseUrl: 'https://pve:8006', apiTokenEnc: 'x' } }),
      prismaTest.providerConnection.create({ data: { connectionId: 'c1' } }),
    ])
  }
  await prismaTest.vdiRealm.create({ data: { id: 'r1', tenantId: 'default', kind: 'ldap', name: 'corp' } })
  await prismaTest.vdiUser.create({ data: { id: 'alice', realmId: 'r1', tenantId: 'default', subject: 'alice', email: 'alice@x.test' } })
  await makeBuild({ id: 'b1', vmid: V1, step: 'done' })
  await makeBuild({ id: 'b2', templateId: 'b1', version: 2, vmid: V2, step: 'done' })
  guests = new Map([V1, V2].map(vmid => [vmid, { node: 'pve1', status: 'stopped', template: true, name: `tpl-${vmid}` }]))
  onPve = new Map([[V1, 'b1'], [V2, 'b2']].map(([vmid, id]) => [vmid as number, { node: 'pve1', config: { template: 1, name: `tpl-${vmid}`, description: `proxcenter-vdi-build: ${id}` } }]))
  people = new Map()
  silent = new Set()
  fewestOpen = Infinity
  deps = newDeps()
})

describe('a pool of desktops', () => {
  it('is not stopped by a node that has no memory left for a desktop to keep on', async () => {
    await pool({ powerPolicy: 'always_on' })
    for (const n of [1, 2, 3]) await desktop(n)
    await desktop(4, { state: 'assigned', assignedVdiUserId: 'alice' })
    Object.assign(guests.get(604)!, { status: 'stopped', maxmem: 2 ** 32 })
    deps.nodeMemory = vi.fn(async () => new Map([['pve1', 2 ** 32]]))
    await update()
    await passes(3)
    expect(await thePool()).toMatchObject({ lastError: 'node_memory_full' })
    await toEnd()
    expect(await theUpdate()).toMatchObject({ state: 'done' })
  })

  it('waits for its time, then clones the new version and replaces the desktops nobody has, half of them at a time', async () => {
    await pool()
    for (const n of [1, 2, 3, 4]) await desktop(n)
    await update({ startAt: new Date(clock.getTime() + 5 * MIN) })
    await passes(9)
    expect((await thePool()).templateVmid).toBe(V1)
    expect(deps.destroyDesktop).not.toHaveBeenCalled()

    await pass()
    expect(await thePool()).toMatchObject({ templateVmid: V2, templateNode: 'pve1' })
    expect(await theUpdate()).toMatchObject({ state: 'running', total: 4, startedAt: clock })
    expect((await rows()).filter(d => d.state === 'ready')).toHaveLength(2)
    await toEnd()
    expect((await rows()).map(d => [d.state, d.templateVmid])).toEqual(Array(4).fill(['ready', V2]))
    expect(await theUpdate()).toMatchObject({ state: 'done', error: null })
    expect(phases()).toEqual(['started', 'done'])
  })

  it('never has fewer than half of them free, however slow the new ones are', async () => {
    await pool()
    for (const n of [1, 2, 3, 4]) await desktop(n)
    await update()
    for (let i = 0; i < 6; i++) {
      await pass('left')
      expect((await rows()).filter(d => d.state === 'ready').length).toBeGreaterThanOrEqual(2)
    }
    expect(deps.cloneDesktop).toHaveBeenCalledTimes(2)
  })

  it('leaves the desktops somebody has, or had', async () => {
    await pool()
    await desktop(1, { state: 'assigned', assignedVdiUserId: 'alice' })
    await desktop(2, { windowsAccount: 'bob' })
    await desktop(3)
    await update()
    await toEnd()
    const [taken, had, ...others] = await rows()
    expect([taken, had]).toMatchObject([{ id: 'd1', state: 'assigned', templateVmid: V1 }, { id: 'd2', state: 'ready', templateVmid: V1 }])
    expect(others.every(d => d.templateVmid === V2)).toBe(true)
    expect(vi.mocked(deps.destroyDesktop).mock.calls.map(([, d]) => d.vmid)).toEqual([603])
  })

  it('lets go of the one a user takes at that very moment', async () => {
    await pool({ minSize: 1 })
    await desktop(1)
    await update()
    // Between the read of the pass and the write.
    vi.mocked(deps.builds.copyOnPve).mockImplementation(async (_o, vmid) => {
      await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { state: 'assigned', assignedVdiUserId: 'alice' } })
      return onPve.get(vmid) as any
    })
    await toEnd()
    expect(await row('d1')).toMatchObject({ state: 'assigned', templateVmid: V1 })
    expect(deps.destroyDesktop).not.toHaveBeenCalled()
  })

  it('gives a new user a desktop of the new version when there is one', async () => {
    await pool({ templateVmid: V2 })
    for (const n of [1, 2, 3]) await desktop(n, { templateVmid: n === 3 ? V2 : V1 })
    await prismaTest.vdiEntitlement.create({ data: { id: 'e1', poolId: 'p1', vdiUserId: 'alice' } })
    expect(await assignDesktop({ vdiUserId: 'alice', tenantId: 'default', groups: [] } as any, 'p1')).toMatchObject({ ok: true, desktop: { id: 'd3' } })
  })

  it('goes on where it was after a restart', async () => {
    await pool()
    for (const n of [1, 2, 3, 4]) await desktop(n)
    await update()
    await pass('left')
    deps = { ...newDeps(), audit: deps.audit }
    await toEnd()
    expect((await rows()).map(d => d.templateVmid)).toEqual([V2, V2, V2, V2])
    expect(phases()).toEqual(['started', 'done'])
  })

  it('goes back to the older version the same way', async () => {
    await pool({ templateVmid: V2, minSize: 2 })
    for (const n of [1, 2]) await desktop(n, { templateVmid: V2 })
    await update({ buildId: 'b1', version: 1, fromVmid: V2, fromVersion: 2 })
    await toEnd()
    expect((await rows()).map(d => d.templateVmid)).toEqual([V1, V1])
  })

  it('also replaces one that failed before anybody had it, but not one whose VM is missing', async () => {
    await pool({ minSize: 2 })
    await desktop(1, { state: 'error', error: 'guest_agent_timeout' })
    await desktop(2, { state: 'error', error: 'vm_missing' })
    guests.delete(602)
    await desktop(3)
    await update()
    await toEnd()
    expect(await row('d1')).toBeNull()
    expect(await row('d2')).toMatchObject({ error: 'vm_missing', templateVmid: V1 })
  })

  it('stops at the first new one that fails, and leaves the rest in service', async () => {
    await pool()
    for (const n of [1, 2, 3, 4]) await desktop(n)
    await update()
    await pass('broken')
    for (let i = 0; i < 4; i++) await pass('broken')
    expect(await theUpdate()).toMatchObject({ state: 'stopped', error: 'guest_agent_timeout' })
    expect((await rows()).filter(d => d.state === 'ready' && d.templateVmid === V1)).toHaveLength(2)
    expect(vi.mocked(deps.audit).mock.calls.map(([e]) => e).find(e => e.status === 'failure' && e.action === 'vdi.pool.version')).toMatchObject({ errorMessage: 'guest_agent_timeout', details: { phase: 'stopped', version: 2 } })
    await passes(3)
    expect((await rows()).filter(d => d.state === 'ready' && d.templateVmid === V1)).toHaveLength(2)
  })

  it('stops when the pool cannot be given a desktop, and shows why', async () => {
    await pool({ minSize: 2 })
    for (const n of [1, 2]) await desktop(n)
    await update()
    vi.mocked(deps.cloneDesktop).mockRejectedValue(Object.assign(new Error('no space'), { code: 'quota_exceeded' }))
    for (let i = 0; i < 8; i++) await pass('left')
    expect(await theUpdate()).toMatchObject({ state: 'stopped', error: expect.any(String) })
    expect((await rows()).filter(d => d.state === 'ready')).toMatchObject([{ templateVmid: V1 }])
  })

  describe('destroys nothing', () => {
    const untouched = async () => {
      expect(deps.destroyDesktop).not.toHaveBeenCalled()
      expect((await rows()).map(d => d.state)).toEqual(['ready', 'ready'])
    }
    beforeEach(async () => {
      await pool({ minSize: 2 })
      for (const n of [1, 2]) await desktop(n)
    })

    it.each([
      ['is gone', () => { onPve.delete(V2) }],
      ['is another VM by now', () => { onPve.get(V2)!.config.description = 'by hand' }],
      ['is no template any more', () => { onPve.get(V2)!.config.template = 0 }],
    ])('when the version %s', async (_what, change) => {
      await update()
      change()
      await passes(2)
      expect(await theUpdate()).toMatchObject({ state: 'stopped', error: 'template_missing' })
      expect((await thePool()).templateVmid).toBe(V1)
      await untouched()
    })

    it('when the version was deleted', async () => {
      await update()
      await prismaTest.vdiTemplateBuild.delete({ where: { id: 'b2' } })
      await pass()
      expect(await theUpdate()).toMatchObject({ state: 'stopped', error: 'template_missing' })
      await untouched()
    })

    it('while Proxmox does not answer, and starts once it does', async () => {
      await update()
      vi.mocked(deps.builds.copyOnPve).mockRejectedValueOnce(new Error('timeout')).mockRejectedValueOnce(new Error('timeout'))
      await passes(2)
      expect((await theUpdate()).state).toBe('scheduled')
      await untouched()
      await toEnd()
      expect((await theUpdate()).state).toBe('done')
    })

    it('while the pool is paused, and goes on after', async () => {
      await update()
      await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { enabled: false } })
      await passes(3)
      await untouched()
      await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { enabled: true } })
      await toEnd()
      expect((await rows()).map(d => d.templateVmid)).toEqual([V2, V2])
    })

    it('without the lease, nor in a pool that is being deleted', async () => {
      await update()
      vi.mocked(deps.acquireLease).mockResolvedValue(false)
      await pass()
      expect((await theUpdate()).state).toBe('scheduled')
      vi.mocked(deps.acquireLease).mockResolvedValue(true)
      await untouched()
      await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { deletingAt: clock } })
      await runVdiPass(deps)
      expect(phases()).toEqual([])
    })

    it('once it is cancelled', async () => {
      await update()
      expect(await endUpdate({ id: 'u1', poolId: 'p1' }, 'cancelled', null, clock)).toBe(true)
      expect(await endUpdate({ id: 'u1', poolId: 'p1' }, 'cancelled', null, clock)).toBe(false)
      await passes(2)
      expect((await thePool()).templateVmid).toBe(V1)
      await untouched()
    })
  })

  describe('with a VM that cannot be destroyed', () => {
    const refuses = (vmid: number) => vi.mocked(deps.destroyDesktop).mockImplementation(async (_p, d) => {
      if (d.vmid === vmid) throw new Error('PVE 500: VM is locked')
      guests.delete(d.vmid)
    })

    it('clones nothing while one that somebody else gave back is being destroyed: it counts in the quota', async () => {
      const { waitsForDestroys } = await import('./poolUpdate')
      const p = await pool()
      await desktop(1, { state: 'deleting' })
      const [d] = await rows()
      const waits = (more: object) => waitsForDestroys({ updating: new Set(['p1']) } as any, { ...p, desktops: [{ ...d, ...more }] } as any)
      expect([{}, { error: 'destroy_failed' }, { error: 'destroy_failed', updateId: 'u1' }, { error: 'ad_unreachable' }].map(waits)).toEqual([true, false, true, false])
    })

    it('goes on beside one that somebody else gave back', async () => {
      await pool({ maxSize: 8 })
      for (const n of [1, 2]) await desktop(n)
      await desktop(9, { state: 'deleting', error: 'destroy_failed' })
      refuses(609)
      await update()
      await toEnd()
      expect((await theUpdate()).state).toBe('done')
      expect((await row('d9'))?.state).toBe('deleting')
    })

    it('tries again before it stops for one of its own', async () => {
      await pool()
      for (const n of [1, 2, 3, 4]) await desktop(n)
      refuses(601)
      await update()
      expect(await toEnd()).toBeGreaterThan(8)
      expect(await theUpdate()).toMatchObject({ state: 'stopped', error: 'destroy_failed' })
    })

    it('is not held back by one whose VM is gone, and that waits for its directory', async () => {
      const { progress } = await import('./poolUpdateView')
      const p = await pool()
      await desktop(1, { state: 'deleting', updateId: 'u1' })
      const [d] = await rows()
      expect([null, 'destroy_failed', 'ad_unreachable'].map(error => progress({ ...p, desktops: [{ ...d, error }] }).destroying)).toEqual([1, 1, 0])
    })
  })

  it('replaces one that came back after an update that began with nothing to replace', async () => {
    await pool()
    await desktop(1, { state: 'error', error: 'vm_missing', assignedVdiUserId: null })
    guests.delete(601)
    await update()
    await pass('left')
    expect((await theUpdate()).total).toBe(0)
    await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { state: 'ready', error: null } })
    guests.set(601, { node: 'pve1', status: 'running', template: false, name: 'vdi-1' })
    await toEnd()
    expect(await row('d1')).toBeNull()
  })

  it('knows the version of the desktops made by a ProxCenter that did not write it', async () => {
    await pool({ minSize: 1, maxSize: 2 })
    await desktop(1, { templateVmid: null, state: 'assigned', assignedVdiUserId: 'alice' })
    await update()
    await toEnd()
    expect(await row('d1')).toMatchObject({ templateVmid: V1, state: 'assigned' })
  })

  it('follows a pool whose size changes on the way', async () => {
    await pool()
    for (const n of [1, 2, 3, 4]) await desktop(n)
    await update()
    await pass()
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { minSize: 1, maxSize: 2 } })
    await toEnd()
    expect((await rows()).every(d => d.templateVmid === V2)).toBe(true)
  })
})

describe('a pool of applications', () => {
  const APPS = { type: 'apps', minSize: 3, maxSize: 3, sessionsPerServer: 10 }

  it('replaces its servers one after the other, with all but one open all along', async () => {
    await pool(APPS)
    for (const n of [1, 2, 3]) await server(n)
    await update({ keepOpen: 2 })
    await toEnd()
    expect((await rows()).map(d => [d.state, d.templateVmid, d.maintenanceAt])).toEqual(Array(3).fill(['ready', V2, null]))
    expect(fewestOpen).toBe(2)
    expect(deps.updates.signOut).not.toHaveBeenCalled()
  })

  it('waits for people to leave, takes the server with the fewest first, and tells nobody', async () => {
    await pool(APPS)
    await server(1, 3)
    await server(2, 1)
    await server(3, 2)
    await update({ keepOpen: 2 })
    await passes(8)
    const [d1, d2, d3] = await rows()
    expect([d1, d2, d3].map(d => d.maintenanceAt !== null)).toEqual([false, true, false])
    expect(d2.updateId).toBe('u1')
    expect(deps.destroyDesktop).not.toHaveBeenCalled()
    people.set(602, 0)
    await passes(4)
    expect(await row('d2')).toBeNull()
    for (const vmid of [601, 603]) people.set(vmid, 0)
    await toEnd()
    expect(deps.updates.warn).not.toHaveBeenCalled()
    expect(deps.updates.signOut).not.toHaveBeenCalled()
  })

  it('tells people, once, and signs them out five minutes later', async () => {
    await pool({ ...APPS, minSize: 1, maxSize: 1 })
    await server(1, 2)
    await update({ sessions: 'close', locale: 'fr' })
    while (!vi.mocked(deps.updates.warn).mock.calls.length) await pass()
    const told = clock.getTime()
    const [, target, sessions, said] = vi.mocked(deps.updates.warn).mock.calls[0]
    expect([target.id, sessions.length, said.text]).toEqual(['d1', 2, expect.stringContaining('dans 5 minutes')])
    while (!vi.mocked(deps.updates.signOut).mock.calls.length) await pass()
    expect(clock.getTime() - told).toBeGreaterThanOrEqual(5 * MIN)
    expect(clock.getTime() - told).toBeLessThanOrEqual(6 * MIN)
    await toEnd()
    expect(deps.updates.warn).toHaveBeenCalledTimes(1)
    expect((await rows()).map(d => d.templateVmid)).toEqual([V2])
  })

  it('leaves the only server open while anybody is on it', async () => {
    await pool({ ...APPS, minSize: 1, maxSize: 1 })
    await server(1, 1)
    await update()
    await passes(6)
    expect(await row('d1')).toMatchObject({ state: 'ready', maintenanceAt: null })
    people.set(601, 0)
    await toEnd()
    expect(await row('d1')).toBeNull()
  })

  it('opens the only server again when somebody came right before it closed', async () => {
    await pool({ ...APPS, minSize: 1, maxSize: 1 })
    await server(1)
    await update()
    vi.mocked(deps.updates.takeAway).mockResolvedValueOnce({ ok: false, code: 'server_has_sessions' })
    await pass()
    expect(await row('d1')).toMatchObject({ state: 'ready', maintenanceAt: null, updateId: null })
  })

  it('never destroys a server that does not answer: it stops, and opens again what it had closed', async () => {
    await pool(APPS)
    for (const n of [1, 2, 3]) await server(n)
    silent.add(601)
    await update({ keepOpen: 2 })
    await toEnd()
    expect(await theUpdate()).toMatchObject({ state: 'stopped', error: 'server_silent' })
    expect(await row('d1')).toMatchObject({ state: 'ready', maintenanceAt: null, updateId: null })
  })

  describe('with servers that nobody is sure of', () => {
    const closed = async () => (await rows()).filter(d => d.maintenanceAt !== null).length
    const writeApp = () => prismaTest.vdiApp.create({ data: { id: 'a1', poolId: 'p1', alias: 'pxc-1', name: 'ERP', path: 'C:\\erp.exe', args: '', enabled: true } as any })

    it('closes none while an application just published is not on them all', async () => {
      await pool(APPS)
      for (const n of [1, 2, 3]) await server(n)
      await writeApp()
      vi.mocked(deps.publishApps).mockResolvedValue({ ok: false, detail: 'agent_silent' })
      await update({ keepOpen: 2 })
      await passes(4)
      expect(await closed()).toBe(0)
      expect(deps.destroyDesktop).not.toHaveBeenCalled()
    })

    it('closes none when their last look is old, as after a stop of ProxCenter', async () => {
      await pool(APPS)
      for (const n of [1, 2, 3]) await server(n, 1, { serverSeenAt: new Date(Date.now() - 10 * MIN) })
      vi.mocked(deps.readServer).mockResolvedValue({ status: 'pending', detail: 'agent_silent' })
      await update({ keepOpen: 2, sessions: 'close' })
      await passes(3)
      expect(await closed()).toBe(0)
      expect(deps.updates.warn).not.toHaveBeenCalled()
    })

    it('replaces first the one whose role is out of service', async () => {
      await pool(APPS)
      for (const n of [1, 2]) await server(n)
      await server(3, 0, { serverInfo: { ...info(), roleInService: false } })
      vi.mocked(deps.readServer).mockImplementation(async (_p, d) => ({ status: 'ok' as const, info: { ...info(), roleInService: d.vmid !== 603 }, cutForMs: null }))
      await update({ keepOpen: 2 })
      await pass()
      // Empty: it is gone at once.
      expect(await row('d3')).toBeNull()
      expect((await rows()).filter(isOpen)).toHaveLength(2)
    })

    it('replaces one of the version that had failed, when it is asked for again', async () => {
      await pool({ ...APPS, templateVmid: V2 })
      for (const n of [1, 2]) await server(n)
      await desktop(3, { templateVmid: V2, state: 'error', error: 'clone_failed', createdAt: new Date(clock.getTime() - 60 * MIN) })
      await update({ keepOpen: 2 })
      await toEnd()
      expect((await theUpdate()).state).toBe('done')
      expect((await rows()).map(d => [d.state, d.templateVmid])).toEqual(Array(3).fill(['ready', V2]))
      expect(await row('d3')).toBeNull()
    })

    it.each([
      ['a server whose VM is missing', { state: 'error', error: 'vm_missing' }],
      ['a new one that an administrator closed', { templateVmid: V2, maintenanceAt: new Date() }],
    ])('stops when %s leaves too few open, and says so', async (_what, more) => {
      await pool(APPS)
      for (const n of [1, 2]) await server(n)
      await server(3, 0, more)
      if ('state' in more) guests.delete(603)
      await update({ keepOpen: 2 })
      expect(await toEnd(60)).toBeGreaterThan(28)
      expect(await theUpdate()).toMatchObject({ state: 'stopped', error: 'update_too_few_open' })
      expect((await rows()).filter(d => d.templateVmid === V1 && isOpen(d))).toHaveLength(2)
    })

    it('goes on for as long as a replacement is being made, whatever another server answers', async () => {
      await pool(APPS)
      for (const n of [1, 2, 3]) await server(n)
      vi.mocked(deps.readServer).mockImplementation(async (_p, d) => (d.vmid === 603 ? { status: 'pending' as const, detail: 'agent_silent' } : { status: 'ok' as const, info: info(0), cutForMs: null }))
      await update({ keepOpen: 2 })
      for (let i = 0; i < 40; i++) {
        await pass('left')
        // Its steps go on: none of them lasts too long.
        await prismaTest.vdiDesktop.updateMany({ where: { state: 'provisioning' }, data: { prepStepAt: clock } })
      }
      expect([(await theUpdate()).state, (await theUpdate()).error]).toEqual(['running', null])
    })

    it('stops when a new server never gets the applications, and says so', async () => {
      await pool(APPS)
      for (const n of [1, 2, 3]) await server(n)
      vi.mocked(deps.publishApps).mockResolvedValue({ ok: false, detail: 'agent_silent' })
      await update({ keepOpen: 2 })
      const n = await toEnd(80)
      expect(await theUpdate()).toMatchObject({ state: 'stopped', error: 'update_not_open' })
      expect(n).toBeGreaterThan(30)
      expect((await rows()).filter(d => d.templateVmid === V1 && isOpen(d))).toHaveLength(2)
    })
  })

  it('does not go on while the new server is not open yet', async () => {
    await pool(APPS)
    for (const n of [1, 2, 3]) await server(n)
    await update({ keepOpen: 2 })
    for (let i = 0; i < 8; i++) await pass('left')
    expect((await rows()).filter(d => d.templateVmid === V1 && isOpen(d))).toHaveLength(2)
    expect(deps.destroyDesktop).toHaveBeenCalledTimes(1)
  })

  it('stops when the new version lacks a program the servers before it had', async () => {
    const erp = { alias: 'pxc-1', name: 'ERP', path: 'C:\\erp.exe', args: '' }
    const { appDigest } = await import('./apps')
    await pool({ ...APPS, minSize: 2, maxSize: 2 })
    await prismaTest.vdiApp.create({ data: { id: 'a1', poolId: 'p1', enabled: true, ...erp } as any })
    for (const n of [1, 2]) await server(n, 0, { publishedApps: { 'pxc-1': { digest: appDigest(erp), present: true }, written: 1 } })
    vi.mocked(deps.publishApps).mockResolvedValue({ ok: true, missing: ['pxc-1'] })
    await update({ keepOpen: 1 })
    await toEnd()
    expect(await theUpdate()).toMatchObject({ state: 'stopped', error: 'update_app_missing' })
    expect((await rows()).filter(d => d.templateVmid === V1 && isOpen(d))).toHaveLength(1)
  })

  it('replaces a server that an administrator had closed, and leaves it so when it is cancelled', async () => {
    await pool(APPS)
    await server(1, 1, { maintenanceAt: clock })
    for (const n of [2, 3]) await server(n, 1)
    await update({ keepOpen: 2 })
    await passes(3)
    expect((await rows()).filter(isOpen)).toHaveLength(2)
    await endUpdate({ id: 'u1', poolId: 'p1' }, 'cancelled', null, clock)
    expect(await row('d1')).toMatchObject({ maintenanceAt: expect.any(Date), updateId: null })
    expect((await rows()).filter(isOpen)).toHaveLength(2)
  })

  it('opens again the servers it was emptying when it is cancelled', async () => {
    await pool(APPS)
    for (const n of [1, 2, 3]) await server(n, 1)
    await update({ keepOpen: 1, sessions: 'close' })
    await passes(5)
    expect((await rows()).filter(isOpen)).toHaveLength(1)
    await endUpdate({ id: 'u1', poolId: 'p1' }, 'cancelled', null, clock)
    expect((await rows()).map(d => [d.maintenanceAt, d.updateId, d.signOutAt])).toEqual(Array(3).fill([null, null, null]))
    await passes(15)
    expect(deps.updates.signOut).not.toHaveBeenCalled()
  })
})
