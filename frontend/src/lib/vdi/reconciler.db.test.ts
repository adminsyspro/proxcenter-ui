/**
 * roadmap#285: one pass of the VDI reconciler. Rows are real (test schema),
 * PVE and the inventory cache are fakes: the pass must read state from the
 * inventory only, clone through the capped queue, stop on a refusal instead
 * of retrying it every pass, and close the sessions their portal stopped reporting.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, testSchema, truncate } from '@/__tests__/setup/prisma-test'

vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))

const { runVdiPass, VdiRefusal, newReconcilerMemory } = await import('./reconciler')
const { AGENT_SILENT } = await import('./windowsGuest')
type Deps = Parameters<typeof runVdiPass>[0]

const NOW = new Date('2026-12-03T10:00:00Z')
const OLD = new Date('2026-12-03T09:00:00Z')

function fakes(over: Partial<Deps> = {}) {
  const live = { n: 0, peak: 0 }
  const guests = new Map<number, { node: string; status: string; template: boolean; name?: string }>([[28600, { node: 'pve1', status: 'stopped', template: true, name: 'tpl' }]])
  let next = 28610
  const power = (vmid: number, status: string) => { const g = guests.get(vmid); if (g) g.status = status }
  /** What each guest is inside: a Windows with a name of its own and no RDP, until it is configured. */
  const windows = new Map<number, { name: string; sid: string; cert: string }>()
  let certs = 0
  const inside = (vmid: number) => {
    if (!windows.has(vmid)) windows.set(vmid, { name: `WIN-${vmid}`, sid: `S-1-5-21-1-1-${vmid}`, cert: '' })
    return windows.get(vmid)!
  }
  const deps: Deps = {
    licensed: vi.fn(async () => true),
    acquireLease: vi.fn(async () => true),
    readGuests: vi.fn(async () => guests),
    nextVmid: vi.fn(async (_p, taken: Set<number>) => { while (taken.has(next)) next++; return next++ }),
    cloneDesktop: vi.fn(async (_p, vmid: number, _name: string) => {
      live.n++; live.peak = Math.max(live.peak, live.n)
      await new Promise(r => setTimeout(r, 5))
      live.n--
      guests.set(vmid, { node: 'pve1', status: 'stopped', template: false, name: _name })
    }),
    destroyDesktop: vi.fn(async () => {}),
    guestOnPve: vi.fn(async (_p, vmid: number) => { const g = guests.get(vmid); return g ? { node: g.node, name: g.name ?? '' } : null }),
    startDesktop: vi.fn(async (_p, d) => power(d.vmid, 'running')),
    askShutdown: vi.fn(async () => {}), shutdownDesktop: vi.fn(async (_p, d) => power(d.vmid, 'stopped')),
    stopDesktop: vi.fn(async (_p, d) => power(d.vmid, 'stopped')),
    desktopStopped: vi.fn(async (_p, d) => guests.get(d.vmid)?.status === 'stopped'),
    limitRdp: vi.fn(async () => { throw new Error('not in these tests') }), signOutDesktop: vi.fn(async () => { throw new Error('not in these tests') }), lookAtDesktop: vi.fn(async () => { throw new Error('not in these tests') }), nodeMemory: vi.fn(async () => new Map()),
    guestState: vi.fn(async () => ({ status: 'ready' as const, edition: 'Professional', build: 26100, domainJoined: false, bitlocker: false })),
    // Restarted at once. Windows writes its name in capitals.
    configureGuest: vi.fn(async (_p, d) => { Object.assign(inside(d.vmid), { name: d.name.toUpperCase(), cert: `sha256:${d.vmid}-${++certs}` }); return { ok: true as const } }),
    guestIdentity: vi.fn(async (_p, d) => {
      const w = inside(d.vmid)
      return w.cert
        ? { status: 'ok' as const, computerName: w.name, machineSid: w.sid, certFingerprint: w.cert, rdpListening: true }
        : { status: 'pending' as const, detail: 'listening: nothing_on_3389 0x80131501' }
    }),
    desktopAddress: vi.fn(async (_p, d) => ({ address: `10.42.0.${d.vmid - 28600}` })),
    // Not one domain in these tests: domainJoin.db.test.ts has them.
    readDomain: vi.fn(async () => ({ status: 'pending' as const })),
    joinDomain: vi.fn(async () => ({ ok: false as const, detail: 'no' })),
    renewMachinePassword: vi.fn(async () => ({ ok: false as const, detail: 'no' })),
    // Nor a server that is ready: appsServers.db.test.ts has them. Its role is there at once, unless a test says otherwise.
    prepareAppsServer: vi.fn(async () => ({ ok: true as const, state: 'ready' as const })),
    readServer: vi.fn(async () => ({ status: 'pending' as const })),
    signOutCutSessions: vi.fn(async () => ({ ok: true as const, closed: [] })),
    publishApps: vi.fn(async () => ({ ok: true as const, missing: [] })),
    changeServerMembers: vi.fn(async () => ({ ok: true as const, members: {}, removed: [], refused: {} })),
    // Not one build in these tests: templateBuild.db.test.ts has them.
    windowsState: vi.fn(async () => ({ status: 'pending' as const })),
    builds: { provisioning: vi.fn(() => false) } as unknown as Deps['builds'],
    updates: { takeAway: vi.fn(async () => 'changed' as const), warn: vi.fn(async () => 'warned' as const), signOut: vi.fn(async () => 'closed' as const) },
    audit: vi.fn(async () => 'a'),
    now: () => NOW,
    queue: { retries: 0, backoffMs: [0] },
    memory: newReconcilerMemory(),
    ...over,
  }
  return { deps, live, guests, windows, inside }
}

async function seed(pool: Record<string, unknown> = {}) {
  if (!(await prismaTest.connection.findUnique({ where: { id: 'c1' } }))) {
    await prismaTest.$transaction([
      prismaTest.connection.create({ data: { id: 'c1', name: 'PVE', type: 'pve', baseUrl: 'https://pve:8006', apiTokenEnc: 'x' } }),
      prismaTest.providerConnection.create({ data: { connectionId: 'c1' } }),
    ])
  }
  await prismaTest.vdiRealm.create({ data: { id: 'r1', kind: 'ldap', name: 'corp' } })
  await prismaTest.vdiUser.create({ data: { id: 'u1', realmId: 'r1', tenantId: 'default', subject: 'u1', email: 'u1@x' } })
  return prismaTest.vdiPool.create({
    data: { id: 'p1', tenantId: 'default', connectionId: 'c1', name: 'sales', templateVmid: 28600, templateNode: 'pve1', namePattern: 'vdi-sales-{n}', minSize: 3, maxSize: 5, spareCount: 1, ...pool },
  })
}

const desktop = (id: string, vmid: number, state: string, extra: Record<string, unknown> = {}) =>
  prismaTest.vdiDesktop.create({ data: { id, poolId: 'p1', vmid, node: 'pve1', name: `vdi-sales-${vmid - 28600}`, state, updatedAt: OLD, ...extra } })

const prisma = () => prismaTest.vdiDesktop
const PREPARED = { rdpCertFingerprint: 'sha256:stored', machineSid: 'S-1-5-21-9-9-9' }

beforeEach(async () => {
  await truncate(['vdi_sessions', 'vdi_entitlements', 'vdi_desktops', 'vdi_pools', 'vdi_domain_tenants', 'vdi_domains', 'vdi_users', 'vdi_realms', 'vdi_template_builds', 'vdi_templates'])
})

describe('runVdiPass', () => {
  it('does nothing and reads nothing when another process holds the lease', async () => {
    await seed()
    const { deps } = fakes({ acquireLease: vi.fn(async () => false) })
    expect((await runVdiPass(deps)).leader).toBe(false)
    expect(deps.readGuests).not.toHaveBeenCalled()
  })

  it('spends no PVE call and takes no lease without the vdi licence', async () => {
    await seed()
    const { deps } = fakes({ licensed: vi.fn(async () => false) })
    await runVdiPass(deps)
    expect(deps.acquireLease).not.toHaveBeenCalled()
    expect(deps.readGuests).not.toHaveBeenCalled()
  })

  describe('a node that is slow', () => {
    const MIN = 60_000
    const secondPool = (id: string, templateNode: string, more: Record<string, unknown> = {}) => prismaTest.vdiPool.create({
      data: { id, tenantId: 'default', connectionId: 'c1', name: id, templateVmid: 28600, templateNode, namePattern: `${id}-{n}`, minSize: 2, maxSize: 9, spareCount: 0, maxConcurrentPerNode: 1, ...more },
    })
    /** A clone takes `ms` on pve1, and nothing elsewhere. */
    const setup = (ms: number) => {
      const f = fakes()
      let clock = NOW.getTime()
      f.deps.now = () => new Date(clock)
      const { cloneDesktop } = f.deps
      const cloned: string[] = []
      f.deps.cloneDesktop = vi.fn(async (pool, vmid, name) => {
        cloned.push(name)
        if (pool.templateNode === 'pve1') clock += ms
        return cloneDesktop(pool, vmid, name)
      })
      return { ...f, cloned, pass: async () => { clock += 30_000; cloned.length = 0; await runVdiPass(f.deps); return [...cloned] } }
    }

    it('ends the pass after a minute: what is left is done by the next one, without a trace of failure', async () => {
      await seed({ minSize: 5, spareCount: 0, maxConcurrentPerNode: 1 })
      const f = setup(25_000)
      expect(await f.pass()).toEqual(['vdi-sales-1', 'vdi-sales-2', 'vdi-sales-3'])
      expect(await prisma().count()).toBe(3)
      expect((await prismaTest.vdiPool.findUnique({ where: { id: 'p1' } }))?.lastError).toBeNull()
      expect(await f.pass()).toEqual(['vdi-sales-4', 'vdi-sales-5'])
    })

    it('no pool waits for ever behind those that always have work', async () => {
      await seed({ minSize: 5, spareCount: 0, maxConcurrentPerNode: 1 })
      await secondPool('p2', 'pve1')
      await secondPool('p3', 'pve1')
      const f = setup(2 * MIN)
      const served = [await f.pass(), await f.pass(), await f.pass(), await f.pass()].flat()
      expect(served).toEqual(['vdi-sales-1', 'p2-1', 'p3-1', 'vdi-sales-2'])
    })

    it('nor behind one that fills the queue of its node', async () => {
      await seed({ minSize: 25, maxSize: 90, spareCount: 0, maxConcurrentPerNode: 1 })
      await secondPool('p2', 'pve1')
      const f = setup(2 * MIN)
      expect([await f.pass(), await f.pass()].flat()).toEqual(['vdi-sales-1', 'p2-1'])
    })

    it('nor a pool that is served on another node, on the slow one', async () => {
      await seed({ minSize: 0, spareCount: 0, maxConcurrentPerNode: 1 })
      await secondPool('p2', 'pve1', { minSize: 0 })
      const f = setup(0)
      let clock = NOW.getTime()
      f.deps.now = () => new Date(clock)
      const deleting = [['a1', 28601, 'pve1', 'p1'], ['b1', 28602, 'pve1', 'p2'], ['b2', 28603, 'pve2', 'p2'], ['b3', 28604, 'pve2', 'p2']] as const
      for (const [id, vmid, node, poolId] of deleting) {
        await desktop(id, vmid, 'deleting', { node, poolId })
        f.guests.set(vmid, { node, name: `vdi-sales-${vmid - 28600}`, status: 'stopped', template: false })
      }
      f.deps.guestOnPve = vi.fn(async (_p, vmid: number) => f.guests.get(vmid) as any)
      const tried: number[] = []
      f.deps.destroyDesktop = vi.fn(async (_p, d) => { 
        tried.push(d.vmid)
        // The fast node goes through its jobs while the slow one is at its first.
        if (d.node === 'pve1') await new Promise(r => setTimeout(r, 50))
        clock += d.node === 'pve1' ? 2 * MIN : 1_000
        throw new Error('hung')
      })
      for (let i = 0; i < 4; i++) { clock += 30_000; await runVdiPass(f.deps) }
      expect(tried.filter(v => v === 28601)).toHaveLength(2)
      expect(tried.filter(v => v === 28602)).toHaveLength(2)
    })

    it('nor a desktop behind another one that can never be destroyed', async () => {
      await seed({ minSize: 0, spareCount: 0, maxConcurrentPerNode: 1 })
      await desktop('d1', 28601, 'deleting')
      await desktop('d2', 28602, 'deleting')
      const f = setup(0)
      let clock = NOW.getTime()
      f.deps.now = () => new Date(clock)
      f.deps.guestOnPve = vi.fn(async (_p, vmid: number) => ({ node: 'pve1', name: `vdi-sales-${vmid - 28600}` }))
      f.deps.destroyDesktop = vi.fn(async (_p, d) => { clock += 2 * MIN; if (d.vmid === 28601) throw new Error('hung') })
      await f.pass()
      await f.pass()
      expect((await prisma().findMany()).map(d => d.id)).toEqual(['d1'])
    })

    it('nor the clones of a pool behind its desktops that can never be destroyed', async () => {
      await seed({ minSize: 1, spareCount: 0, maxConcurrentPerNode: 1 })
      await desktop('d1', 28601, 'deleting')
      await desktop('d2', 28602, 'deleting')
      const f = fakes()
      let clock = NOW.getTime()
      f.deps.now = () => new Date(clock)
      f.deps.guestOnPve = vi.fn(async (_p, vmid: number) => ({ node: 'pve1', name: `vdi-sales-${vmid - 28600}` }))
      f.deps.destroyDesktop = vi.fn(async () => { clock += 2 * MIN; throw new Error('hung') })
      for (let i = 0; i < 3; i++) { clock += 30_000; await runVdiPass(f.deps) }
      expect(f.deps.cloneDesktop).toHaveBeenCalledTimes(1)
    })
  })

  it.each([{ windowsPasswordEnc: 'enc' }, { windowsAccount: 'alice' }, { windowsAccountSid: 'S-1-5-21-1-2-3-1104' }])('does not count as free a desktop that carried an account: nobody gets it, but its VM is there: %j', async carried => {
    await seed({ minSize: 2, maxSize: 3, spareCount: 1 })
    await desktop('d1', 28601, 'ready', { ...PREPARED, ...carried })
    await desktop('d2', 28602, 'ready', PREPARED)
    const { deps, guests } = fakes()
    guests.set(28601, { node: 'pve2', name: 'vdi-sales-1', status: 'stopped', template: false })
    guests.set(28602, { node: 'pve2', name: 'vdi-sales-2', status: 'stopped', template: false })
    expect((await runVdiPass(deps)).cloned).toBe(1)
    // Three VMs: the pool is full.
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { minSize: 3 } })
    await runVdiPass(deps)
    expect(deps.cloneDesktop).toHaveBeenCalledTimes(1)
  })

  it('tops the pool up to max(min, assigned + spare) with linked clones named after the pattern', async () => {
    await seed()
    const { deps, guests } = fakes()
    guests.set(28601, { node: 'pve1', status: 'running', template: false, name: 'vdi-sales-1' })
    await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'u1' })
    const r = await runVdiPass(deps)
    expect(r.cloned).toBe(2)
    const rows = await prismaTest.vdiDesktop.findMany({ where: { poolId: 'p1' }, orderBy: { vmid: 'asc' } })
    expect(rows.map(d => [d.state, d.prepStep, d.name])).toEqual([['assigned', null, 'vdi-sales-1'], ['provisioning', 'boot', 'vdi-sales-2'], ['provisioning', 'boot', 'vdi-sales-3']])
    expect(deps.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'vdi.desktop.provision', category: 'vdi', tenantId: 'default' }))
  })

  it('never runs more clones at once on a node than the pool cap', async () => {
    await seed({ minSize: 5, maxConcurrentPerNode: 2 })
    const { deps } = fakes()
    const clone = deps.cloneDesktop
    let inside = 0
    let peak = 0
    let entered = 0
    let vmidsAsked = 0
    let release = () => {}
    const pairSeen = new Promise<void>(resolve => { release = resolve })
    deps.cloneDesktop = vi.fn(async (...args: Parameters<typeof clone>) => {
      const turn = ++entered
      peak = Math.max(peak, ++inside)
      // The first clone is held until the second is in, then both stay a while: a third one would show.
      if (turn === 1) await pairSeen
      if (turn === 2) {
        vmidsAsked = vi.mocked(deps.nextVmid).mock.calls.length
        await new Promise(r => setTimeout(r, 50))
        release()
      }
      await clone(...args)
      inside--
    })
    expect((await runVdiPass(deps)).cloned).toBe(5)
    expect(peak).toBe(2)
    // A third had not even begun: a clone picks its VMID first.
    expect(vmidsAsked).toBe(2)
  })

  it('never exceeds maxSize, desktops in error included', async () => {
    await seed({ minSize: 5, maxSize: 5 })
    const { deps, guests } = fakes()
    for (const v of [28601, 28602, 28603]) guests.set(v, { node: 'pve1', status: 'stopped', template: false, name: `vdi-sales-${v - 28600}` })
    await desktop('d1', 28601, 'ready'); await desktop('d2', 28602, 'ready'); await desktop('d3', 28603, 'ready')
    await desktop('e1', 28604, 'error', { error: 'clone failed' }); await desktop('e2', 28605, 'error', { error: 'clone failed' })
    expect((await runVdiPass(deps)).cloned).toBe(0)
  })

  it('marks a desktop whose VM disappeared from PVE only once two passes agree, and keeps its user', async () => {
    await seed({ minSize: 1, spareCount: 0 })
    const { deps } = fakes()
    await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'u1' })
    await runVdiPass(deps)
    expect((await prisma().findUnique({ where: { id: 'd1' } }))?.state).toBe('assigned')
    await runVdiPass(deps)
    expect(await prisma().findUnique({ where: { id: 'd1' } })).toMatchObject({ state: 'error', error: 'vm_missing', assignedVdiUserId: 'u1' })
  })

  it('does not judge desktops when the inventory lacks the template, as after a failed PVE call', async () => {
    await seed({ minSize: 1, spareCount: 0 })
    const { deps, guests } = fakes()
    guests.clear()
    await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'u1' })
    await runVdiPass(deps)
    await runVdiPass(deps)
    expect((await prisma().findUnique({ where: { id: 'd1' } }))?.state).toBe('assigned')
  })

  it('takes a VMID now held by another VM for a missing desktop', async () => {
    await seed({ minSize: 1, spareCount: 0 })
    const { deps, guests } = fakes()
    guests.set(28601, { node: 'pve1', status: 'running', template: false, name: 'someone-else' })
    await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'u1' })
    await runVdiPass(deps); await runVdiPass(deps)
    expect((await prisma().findUnique({ where: { id: 'd1' } }))?.error).toBe('vm_missing')
  })

  it('gives a desktop back to its user when its VM shows up again', async () => {
    await seed({ minSize: 1, spareCount: 0 })
    const { deps, guests } = fakes()
    guests.set(28601, { node: 'pve1', status: 'running', template: false, name: 'vdi-sales-1' })
    await desktop('d1', 28601, 'error', { error: 'vm_missing', assignedVdiUserId: 'u1' })
    await runVdiPass(deps)
    expect(await prisma().findUnique({ where: { id: 'd1' } })).toMatchObject({ state: 'assigned', error: null })
  })

  // As the vdi_drop_ssh migration leaves the desktops it found in the middle of a step.
  it.each(['running', 'stopped'])('frees a desktop without user whose VM is there (%s), and clones nothing in its place', async status => {
    await seed({ minSize: 1, spareCount: 0 })
    const { deps, guests } = fakes()
    guests.set(28601, { node: 'pve1', status, template: false, name: 'vdi-sales-1' })
    await desktop('d1', 28601, 'error', { error: 'vm_missing', updatedAt: NOW, ...PREPARED })
    await runVdiPass(deps)
    expect(await prisma().findMany()).toMatchObject([{ id: 'd1', state: 'ready', error: null }])
    expect(deps.cloneDesktop).not.toHaveBeenCalled()
  })

  it('leaves a desktop whose VM is gone in error, and clones another one', async () => {
    await seed({ minSize: 1, spareCount: 0 })
    const { deps } = fakes()
    await desktop('d1', 28601, 'error', { error: 'vm_missing' })
    await runVdiPass(deps)
    const rows = await prisma().findMany({ orderBy: { vmid: 'asc' } })
    expect(rows.map(d => [d.state, d.error])).toEqual([['error', 'vm_missing'], ['provisioning', null]])
  })

  it('settles the desktops a dead pass left provisioning: free when the VM is there and nothing is to prepare, else in error', async () => {
    await seed({ protocols: [], minSize: 0, spareCount: 0 })
    const { deps, guests } = fakes()
    for (const vmid of [28601, 28603]) guests.set(vmid, { node: 'pve1', status: 'stopped', template: false, name: `vdi-sales-${vmid - 28600}` })
    await desktop('d1', 28601, 'provisioning')
    await desktop('d2', 28602, 'provisioning')
    // Still being cloned.
    await desktop('d3', 28603, 'provisioning', { updatedAt: NOW })
    await runVdiPass(deps)
    const rows = await prisma().findMany({ orderBy: { vmid: 'asc' } })
    expect(rows.map(d => [d.state, d.error])).toEqual([['ready', null], ['error', 'provision_interrupted'], ['provisioning', null]])
  })

  it('does not judge desktops when the inventory of the connection cannot be read', async () => {
    await seed({ minSize: 1, spareCount: 0 })
    const { deps } = fakes({ readGuests: vi.fn(async () => null) })
    await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'u1' })
    const r = await runVdiPass(deps)
    expect((await prismaTest.vdiDesktop.findUnique({ where: { id: 'd1' } }))?.state).toBe('assigned')
    expect(r.cloned).toBe(0)
  })

  it('stops a pool whose template is gone instead of cloning it every pass', async () => {
    await seed()
    const { deps, guests } = fakes()
    guests.delete(28600)
    expect((await runVdiPass(deps)).cloned).toBe(0)
    expect(deps.cloneDesktop).not.toHaveBeenCalled()
    expect((await prismaTest.vdiPool.findUnique({ where: { id: 'p1' } }))?.lastError).toBe('template_missing')
  })

  it('records a quota refusal on the pool, frees the VMID and clones nothing more this pass', async () => {
    await seed()
    const { deps } = fakes({ cloneDesktop: vi.fn(async () => { throw new VdiRefusal('Quota exceeded: VMs: 6/6 used') }) })
    const r = await runVdiPass(deps)
    expect(r.failed).toBeGreaterThan(0)
    expect((await prismaTest.vdiPool.findUnique({ where: { id: 'p1' } }))?.lastError).toBe('Quota exceeded: VMs: 6/6 used')
    expect(await prismaTest.vdiDesktop.count({ where: { poolId: 'p1' } })).toBe(0)
  })

  it('keeps a clone that PVE failed as an error desktop with its message', async () => {
    await seed({ minSize: 1, spareCount: 0 })
    const { deps } = fakes({ cloneDesktop: vi.fn(async () => { throw new Error("clone failed: can't lock file - got timeout") }) })
    await runVdiPass(deps)
    // The PVE text may name nodes or guests outside a tenant's vDC: only a code is kept.
    expect(await prismaTest.vdiDesktop.findFirst({ where: { poolId: 'p1' } })).toMatchObject({ state: 'error', error: 'clone_failed', attempts: 1 })
  })

  it('says why when the VMID range is full', async () => {
    await seed()
    const { deps } = fakes({ nextVmid: vi.fn(async () => null) })
    await runVdiPass(deps)
    expect((await prismaTest.vdiPool.findUnique({ where: { id: 'p1' } }))?.lastError).toBe('vmid_range_full')
  })

  it('clears the pool error once the pool provisions again', async () => {
    await seed({ lastError: 'template_missing' })
    const { deps } = fakes()
    await runVdiPass(deps)
    expect((await prismaTest.vdiPool.findUnique({ where: { id: 'p1' } }))?.lastError).toBeNull()
  })

  it('never destroys a VM that is not the desktop any more, and forgets the row', async () => {
    await seed({ deletingAt: OLD, enabled: false })
    const { deps, guests } = fakes()
    guests.set(28601, { node: 'pve1', status: 'running', template: false, name: 'prod-db' })
    await desktop('d1', 28601, 'deleting')
    await runVdiPass(deps)
    expect(deps.destroyDesktop).not.toHaveBeenCalled()
    expect(await prismaTest.vdiDesktop.count()).toBe(0)
  })

  it('destroys a desktop on the node it runs on now', async () => {
    await seed({ minSize: 0, spareCount: 0 })
    const { deps, guests } = fakes()
    guests.set(28601, { node: 'pve3', status: 'running', template: false, name: 'vdi-sales-1' })
    await desktop('d1', 28601, 'deleting')
    await runVdiPass(deps)
    expect(deps.destroyDesktop).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ vmid: 28601, node: 'pve3' }))
  })

  it('leaves deleting desktops alone while the inventory cannot be read', async () => {
    await seed({ minSize: 0, spareCount: 0 })
    const { deps } = fakes({ readGuests: vi.fn(async () => null) })
    await desktop('d1', 28601, 'deleting')
    await runVdiPass(deps)
    expect(deps.destroyDesktop).not.toHaveBeenCalled()
    expect(await prismaTest.vdiDesktop.count()).toBe(1)
  })

  it('keeps a desktop deleted during its own clone deleting, not ready', async () => {
    await seed({ minSize: 1, spareCount: 0 })
    const { deps } = fakes({
      cloneDesktop: vi.fn(async () => { await prismaTest.vdiDesktop.updateMany({ data: { state: 'deleting' } }) }),
    })
    await runVdiPass(deps)
    expect((await prismaTest.vdiDesktop.findFirst())?.state).toBe('deleting')
  })

  /** What the DELETE of the pool route does. */
  const deletePool = async () => {
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { enabled: false, deletingAt: NOW } })
    await prismaTest.vdiDesktop.updateMany({ where: { poolId: 'p1' }, data: { state: 'deleting' } })
  }

  it('drops the clones still queued when the pool is deleted, and destroys the one that was running', async () => {
    await seed({ minSize: 3, spareCount: 0, maxConcurrentPerNode: 1 })
    const { deps, guests } = fakes()
    const clone = deps.cloneDesktop
    deps.cloneDesktop = vi.fn(async (...args: Parameters<typeof clone>) => { await deletePool(); await clone(...args) })
    const r = await runVdiPass(deps)
    expect(deps.cloneDesktop).toHaveBeenCalledTimes(1)
    expect(r).toMatchObject({ cloned: 0, failed: 0 })
    const rows = await prismaTest.vdiDesktop.findMany()
    expect(rows.map(d => d.state)).toEqual(['deleting'])
    expect((await prismaTest.vdiPool.findUnique({ where: { id: 'p1' } }))?.lastError).toBeNull()
    expect(guests.has(rows[0].vmid)).toBe(true)

    await runVdiPass(deps)
    expect(deps.destroyDesktop).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ vmid: rows[0].vmid }))
    expect(await prismaTest.vdiPool.count()).toBe(0)
  })

  it('creates no desktop when the pool is deleted, or gone, while its VMID is picked', async () => {
    for (const end of [deletePool, () => prismaTest.vdiPool.delete({ where: { id: 'p1' } })]) {
      await truncate(['vdi_pools', 'vdi_users', 'vdi_realms'])
      await seed({ minSize: 1, spareCount: 0 })
      const { deps } = fakes({ nextVmid: vi.fn(async () => { await end(); return 28610 }) })
      await runVdiPass(deps)
      expect(deps.cloneDesktop).not.toHaveBeenCalled()
      expect(await prismaTest.vdiDesktop.count()).toBe(0)
    }
  })

  it.each(['provisioning', 'ready', 'error'])('destroys a desktop left %s in a pool being deleted, then removes the pool', async state => {
    await seed({ deletingAt: OLD, enabled: false })
    const { deps, guests } = fakes()
    guests.set(28601, { node: 'pve1', status: 'stopped', template: false, name: 'vdi-sales-1' })
    // Written by a clone that ended after the deletion.
    await desktop('d1', 28601, state, { updatedAt: NOW })
    await runVdiPass(deps)
    expect(deps.destroyDesktop).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ vmid: 28601 }))
    expect(await prismaTest.vdiPool.count()).toBe(0)
  })

  it('marks the desktops of a pool being deleted even while the inventory cannot be read', async () => {
    await seed({ deletingAt: OLD, enabled: false })
    const { deps } = fakes({ readGuests: vi.fn(async () => null) })
    await desktop('d1', 28601, 'ready')
    await runVdiPass(deps)
    expect((await prisma().findUnique({ where: { id: 'd1' } }))?.state).toBe('deleting')
    expect(await prismaTest.vdiPool.count()).toBe(1)
  })

  it('finishes every result even when one of them fails to journal', async () => {
    await seed({ minSize: 3, spareCount: 0 })
    let calls = 0
    const { deps } = fakes({ audit: vi.fn(async () => { if (++calls === 1) throw new Error('audit down'); return 'a' }) })
    await runVdiPass(deps)
    expect(await prismaTest.vdiDesktop.count({ where: { state: 'provisioning', prepStep: 'boot' } })).toBe(3)
  })

  it('does not retry a refused pool for a while, unless its settings change', async () => {
    await seed()
    const cloneDesktop = vi.fn(async () => { throw new VdiRefusal('Quota exceeded: VMs: 6/6 used') })
    const { deps } = fakes({ cloneDesktop })
    await runVdiPass(deps)
    const first = cloneDesktop.mock.calls.length
    await runVdiPass(deps)
    expect(cloneDesktop.mock.calls.length).toBe(first)
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { maxSize: 6 } })
    await runVdiPass(deps)
    expect(cloneDesktop.mock.calls.length).toBeGreaterThan(first)
  })

  it('picks a VMID only for a clone it is about to run', async () => {
    await seed({ minSize: 5, maxConcurrentPerNode: 1 })
    const { deps } = fakes({ cloneDesktop: vi.fn(async () => { throw new VdiRefusal('Quota exceeded: VMs: 6/6 used') }) })
    await runVdiPass(deps)
    expect(deps.nextVmid).toHaveBeenCalledTimes(1)
  })

  it('stops starting PVE writes once it lost the lease', async () => {
    await seed({ minSize: 4, maxConcurrentPerNode: 1 })
    let renewals = 0
    const { deps } = fakes({ acquireLease: vi.fn(async () => ++renewals <= 2) })
    await runVdiPass(deps)
    expect(deps.cloneDesktop).toHaveBeenCalledTimes(1)
    expect(await prismaTest.vdiDesktop.count()).toBe(1)
  })

  it('still removes a deleted pool whose template is gone', async () => {
    await seed({ deletingAt: OLD, enabled: false })
    const { deps, guests } = fakes()
    guests.delete(28600)
    guests.set(28601, { node: 'pve1', status: 'stopped', template: false, name: 'vdi-sales-1' })
    await desktop('d1', 28601, 'deleting')
    await runVdiPass(deps)
    expect(deps.destroyDesktop).toHaveBeenCalledTimes(1)
    expect(await prismaTest.vdiPool.count({ where: { id: 'p1' } })).toBe(0)
  })

  it('destroys deleting desktops through the queue, then removes a deleted pool', async () => {
    await seed({ deletingAt: OLD, enabled: false })
    const { deps, guests } = fakes()
    guests.set(28601, { node: 'pve1', status: 'stopped', template: false, name: 'vdi-sales-1' })
    await desktop('d1', 28601, 'deleting')
    const r = await runVdiPass(deps)
    expect(deps.destroyDesktop).toHaveBeenCalledWith(expect.objectContaining({ id: 'p1' }), expect.objectContaining({ vmid: 28601, node: 'pve1' }))
    expect(r.destroyed).toBe(1)
    expect(await prismaTest.vdiPool.count({ where: { id: 'p1' } })).toBe(0)
  })

  it('closes a session its portal stopped reporting and gives the desktop back to its user', async () => {
    await seed({ minSize: 1, spareCount: 0 })
    const { deps, guests } = fakes()
    guests.set(28601, { node: 'pve1', status: 'running', template: false, name: 'vdi-sales-1' })
    await desktop('d1', 28601, 'in_use', { assignedVdiUserId: 'u1' })
    await prismaTest.vdiSession.create({ data: { id: 's1', desktopId: 'd1', vdiUserId: 'u1', protocol: 'rdp', startedAt: OLD, lastSeenAt: OLD } })
    await prismaTest.vdiSession.create({ data: { id: 's2', desktopId: 'd1', vdiUserId: 'u1', protocol: 'rdp', startedAt: NOW, lastSeenAt: NOW } })
    const r = await runVdiPass(deps)
    expect(r.closedLost).toBe(1)
    expect(deps.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'vdi.session.end', details: expect.objectContaining({ vdiUserId: 'u1' }) }))
    expect(await prismaTest.vdiSession.findUnique({ where: { id: 's1' } })).toMatchObject({ closeReason: 'lost', endedAt: NOW })
    // s2 is still alive: the desktop stays in use.
    expect((await prismaTest.vdiDesktop.findUnique({ where: { id: 'd1' } }))?.state).toBe('in_use')
    await prismaTest.vdiSession.update({ where: { id: 's2' }, data: { lastSeenAt: OLD } })
    await runVdiPass(deps)
    expect(await prismaTest.vdiDesktop.findUnique({ where: { id: 'd1' } })).toMatchObject({ state: 'assigned', lastSessionEndAt: NOW })
  })

  it('ends any session 91 s without heartbeat as lost and frees its desktop, and keeps one of 89 s', async () => {
    await seed({ minSize: 2, spareCount: 0 })
    const { deps, guests } = fakes()
    guests.set(28601, { node: 'pve1', status: 'running', template: false, name: 'vdi-sales-1' })
    guests.set(28602, { node: 'pve1', status: 'running', template: false, name: 'vdi-sales-2' })
    await desktop('d1', 28601, 'in_use', { assignedVdiUserId: 'u1' })
    await desktop('d2', 28602, 'in_use', { assignedVdiUserId: 'u1' })
    const stale = new Date(NOW.getTime() - 91_000)
    const fresh = new Date(NOW.getTime() - 89_000)
    await prismaTest.vdiSession.create({ data: { id: 's-rdp', desktopId: 'd1', vdiUserId: 'u1', protocol: 'rdp', startedAt: OLD, lastSeenAt: stale } })
    await prismaTest.vdiSession.create({ data: { id: 's-novnc', desktopId: 'd2', vdiUserId: 'u1', protocol: 'novnc', startedAt: OLD, lastSeenAt: stale } })
    const r = await runVdiPass(deps)
    expect(r.closedLost).toBe(2)
    expect(await prismaTest.vdiSession.findUnique({ where: { id: 's-rdp' } })).toMatchObject({ closeReason: 'lost', endedAt: NOW })
    expect(await prismaTest.vdiDesktop.findUnique({ where: { id: 'd1' } })).toMatchObject({ state: 'assigned' })
    // One delay, whatever the row says: no other kind of session is waited for longer.
    expect(await prismaTest.vdiSession.findUnique({ where: { id: 's-novnc' } })).toMatchObject({ closeReason: 'lost', endedAt: NOW })
    expect((await prismaTest.vdiDesktop.findUnique({ where: { id: 'd2' } }))?.state).toBe('assigned')
    await prismaTest.vdiSession.create({ data: { id: 's-rdp2', desktopId: 'd1', vdiUserId: 'u1', protocol: 'rdp', startedAt: OLD, lastSeenAt: fresh } })
    await runVdiPass(deps)
    expect(await prismaTest.vdiSession.findUnique({ where: { id: 's-rdp2' } })).toMatchObject({ endedAt: null })
  })

  describe('deleting desktop missing from the inventory cache', () => {
    const vm = { node: 'pve2', status: 'stopped', template: false, name: 'vdi-sales-1' }
    const setup = async (live: { node: string; name: string } | null | Error) => {
      await seed({ minSize: 0, spareCount: 0 })
      await desktop('d1', 28601, 'deleting')
      return fakes({ guestOnPve: vi.fn(async () => { if (live instanceof Error) throw live; return live }) })
    }
    const audited = (deps: Deps, vmGone: boolean) => expect(deps.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'vdi.desktop.delete', details: expect.objectContaining({ vmGone }) }))

    it('destroys a VM Proxmox has but the cache does not, on its own node', async () => {
      const { deps } = await setup({ node: vm.node, name: vm.name })
      await runVdiPass(deps)
      expect(deps.guestOnPve).toHaveBeenCalledWith(expect.objectContaining({ id: 'p1' }), 28601, undefined)
      expect(deps.destroyDesktop).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ vmid: 28601, node: 'pve2' }))
      expect(await prisma().count()).toBe(0)
      audited(deps, false)
    })

    it('forgets the row when Proxmox has no such VM', async () => {
      const { deps } = await setup(null)
      await runVdiPass(deps)
      expect(deps.destroyDesktop).not.toHaveBeenCalled()
      expect(await prisma().count()).toBe(0)
      audited(deps, true)
    })

    it('does not destroy a VM with another name and forgets the row', async () => {
      const { deps } = await setup({ node: 'pve1', name: 'prod-db' })
      await runVdiPass(deps)
      expect(deps.destroyDesktop).not.toHaveBeenCalled()
      expect(await prisma().count()).toBe(0)
    })

    it('keeps the row and retries next pass when Proxmox cannot be asked', async () => {
      const { deps } = await setup(new Error('connect ECONNREFUSED'))
      await runVdiPass(deps)
      expect(deps.destroyDesktop).not.toHaveBeenCalled()
      expect(deps.audit).not.toHaveBeenCalled()
      expect(await prisma().count()).toBe(1)
    })

    it('asks Proxmox even when the cache lists the desktop, and follows it to its node', async () => {
      const { deps, guests } = await setup({ node: 'pve3', name: vm.name })
      guests.set(28601, vm)
      await runVdiPass(deps)
      expect(deps.guestOnPve).toHaveBeenCalledWith(expect.objectContaining({ id: 'p1' }), 28601, 'pve2')
      expect(deps.destroyDesktop).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ vmid: 28601, node: 'pve3' }))
    })

    // The administrator removed the VM of the desktop, then gave its VMID to another one: the cache keeps the old name for minutes.
    it('never destroys the VM that took the VMID while the cache still has the old name, and forgets the row', async () => {
      const { deps, guests } = await setup({ node: 'pve2', name: 'prod-db' })
      guests.set(28601, vm)
      await runVdiPass(deps)
      expect(deps.destroyDesktop).not.toHaveBeenCalled()
      expect(await prisma().count()).toBe(0)
      audited(deps, true)
    })

    it('destroys nothing on the word of the cache alone: without an answer of Proxmox, the next pass tries again', async () => {
      const { deps, guests } = await setup(new Error('connect ECONNREFUSED'))
      guests.set(28601, vm)
      await runVdiPass(deps)
      expect(deps.destroyDesktop).not.toHaveBeenCalled()
      expect((await prisma().findFirst())?.state).toBe('deleting')
      deps.guestOnPve = vi.fn(async () => ({ node: 'pve2', name: vm.name }))
      await runVdiPass(deps)
      expect(deps.destroyDesktop).toHaveBeenCalledTimes(1)
      expect(await prisma().count()).toBe(0)
    })
  })
})

describe('a desktop prepared for RDP before its first user', () => {
  const MIN = 60_000
  const RESTARTED = 45_000
  const clock = { t: NOW }
  const at = (ms: number) => new Date(NOW.getTime() + ms)
  beforeEach(() => { clock.t = NOW })

  /** An RDP pool that wants nothing more than the desktops the test seeds. */
  const rdpPool = (pool: Record<string, unknown> = {}) => seed({ protocols: ['rdp'], desktopNetworks: ['10.42.0.0/24'], minSize: 0, spareCount: 0, ...pool })
  const setup = (over: Partial<Deps> = {}) => fakes({ now: () => clock.t, ...over })
  type Fakes = ReturnType<typeof fakes>
  const passAt = async (f: Fakes, ms: number) => { clock.t = at(ms); return runVdiPass(f.deps) }
  /** One pass a minute from now to `ms`, as when nothing keeps the reconciler from its work. */
  const upTo = async (f: Fakes, ms: number) => {
    for (let t = clock.t.getTime() - NOW.getTime() + MIN; t < ms; t += MIN) await passAt(f, t)
    return passAt(f, ms)
  }

  /** A desktop the reconciler left in `step`, with its VM, and its Windows configured when the step comes after that. */
  const inStep = (f: Fakes, id: string, vmid: number, step: string | null, extra: Record<string, unknown> = {}, status = step === 'boot' ? 'stopped' : 'running') => {
    const name = `vdi-sales-${vmid - 28600}`
    f.guests.set(vmid, { node: 'pve1', status, template: false, name })
    if (step === 'verify' || step === 'stop' || step === 'role') Object.assign(f.inside(vmid), { name: name.toUpperCase(), cert: `sha256:${vmid}` })
    return desktop(id, vmid, 'provisioning', { prepStep: step, prepStepAt: step ? NOW : null, ...extra })
  }
  const row = (id: string) => prisma().findUnique({ where: { id } })
  const states = async () => Object.fromEntries((await prisma().findMany({ orderBy: { id: 'asc' } })).map(d => [d.id, d.error ?? d.prepStep ?? d.state]))
  const lastError = async () => (await prismaTest.vdiPool.findUnique({ where: { id: 'p1' } }))?.lastError
  const pending = (detail?: string) => vi.fn(async () => ({ status: 'pending' as const, detail }))
  const down = () => vi.fn(async () => { throw new Error('connect ECONNREFUSED') })
  const audits = (deps: Deps, action: string) => vi.mocked(deps.audit).mock.calls.map(c => c[0]).filter(e => e.action === action)
  const failures = (deps: Deps) => audits(deps, 'vdi.desktop.provision').filter(e => e.status === 'failure')

  it('takes a new desktop from clone to ready one step per pass', async () => {
    await rdpPool({ minSize: 1 })
    const f = setup()
    const { deps } = f
    expect((await runVdiPass(deps)).cloned).toBe(1)
    const d = await prisma().findFirstOrThrow()
    expect(d).toMatchObject({ state: 'provisioning', prepStep: 'boot', prepStepAt: NOW, rdpCertFingerprint: null })
    expect(deps.startDesktop).not.toHaveBeenCalled()

    await passAt(f, 30_000)
    expect(deps.startDesktop).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'p1' }), expect.objectContaining({ vmid: d.vmid, node: 'pve1', name: d.name }))
    expect(await row(d.id)).toMatchObject({ state: 'provisioning', prepStep: 'configure', prepStepAt: at(30_000) })
    expect(deps.guestState).not.toHaveBeenCalled()

    await passAt(f, MIN)
    expect(deps.configureGuest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'p1' }), expect.objectContaining({ vmid: d.vmid, name: d.name }), expect.anything())
    expect(await row(d.id)).toMatchObject({ state: 'provisioning', prepStep: 'verify', prepStepAt: at(MIN), rdpCertFingerprint: null })

    await passAt(f, 2 * MIN)
    const fingerprint = `sha256:${d.vmid}-1`
    const machineSid = `S-1-5-21-1-1-${d.vmid}`
    expect(await row(d.id)).toMatchObject({ state: 'provisioning', prepStep: 'stop', prepStepAt: at(2 * MIN), rdpCertFingerprint: fingerprint, machineSid })
    expect(deps.shutdownDesktop).toHaveBeenCalledTimes(1)
    expect(audits(deps, 'vdi.desktop.prepare')).toEqual([expect.objectContaining({
      category: 'vdi', tenantId: 'default', resourceId: d.id, resourceName: d.name,
      details: { poolId: 'p1', vmid: d.vmid, fingerprint, machineSid, address: `10.42.0.${d.vmid - 28600}` },
    })])

    await passAt(f, 2.5 * MIN)
    expect(await row(d.id)).toMatchObject({ state: 'ready', prepStep: null, prepStepAt: null, attempts: 0, error: null, rdpCertFingerprint: fingerprint, machineSid })
    expect(deps.stopDesktop).not.toHaveBeenCalled()

    // Then nothing more.
    await passAt(f, 3 * MIN)
    expect(deps.startDesktop).toHaveBeenCalledTimes(1)
    expect((await row(d.id))?.state).toBe('ready')
    expect(await lastError()).toBeNull()
    // Its pool has no domain: nothing is asked about one.
    for (const call of [deps.readDomain, deps.joinDomain, deps.renewMachinePassword]) expect(call).not.toHaveBeenCalled()
    // It is a desktop: no role, and nobody looks into it once it is ready.
    for (const call of [deps.prepareAppsServer, deps.readServer]) expect(call).not.toHaveBeenCalled()
  })

  describe('in a pool of applications', () => {
    const SERVER = { status: 'ready' as const, edition: 'ServerStandard', build: 26100, domainJoined: false, bitlocker: false }
    const appsPool = (pool: Record<string, unknown> = {}) => rdpPool({ type: 'apps', minSize: 1, maxSize: 1, ...pool })
    const servers = (over: Partial<Deps> = {}) => setup({ guestState: vi.fn(async () => SERVER), ...over })
    /** What each server answers in turn, the last one for good: it is the guest that remembers, not ProxCenter. */
    const role = (...states: ('installing' | 'restarting' | 'ready')[]) => {
      let n = 0
      return vi.fn(async () => ({ ok: true as const, state: states[Math.min(n++, states.length - 1)] }))
    }
    const TEN = Array<'installing'>(10).fill('installing')

    it('prepares a server up to its role, and leaves it on', async () => {
      await appsPool({ licenseServer: 'lic.corp.test' })
      const f = servers({ prepareAppsServer: role(...TEN, 'restarting', 'ready') })
      const { deps } = f
      await runVdiPass(deps)
      const { id } = await prisma().findFirstOrThrow()
      const seen: (string | null)[] = []
      for (let i = 1; i <= 15; i++) { await passAt(f, i * MIN); seen.push((await row(id))!.prepStep) }
      expect(seen).toEqual(['configure', 'verify', ...Array(12).fill('role'), null])
      const d = (await row(id))!
      expect(d).toMatchObject({ state: 'ready', prepStep: null, prepStepAt: null, error: null, licenseServer: 'lic.corp.test' })
      expect(d.rdpCertFingerprint).toBe(`sha256:${d.vmid}-1`)
      expect(f.guests.get(d.vmid)?.status).toBe('running')
      for (const call of [deps.shutdownDesktop, deps.stopDesktop, deps.desktopStopped]) expect(call).not.toHaveBeenCalled()
      expect(deps.prepareAppsServer).toHaveBeenCalledTimes(12)
      expect(deps.prepareAppsServer).toHaveBeenCalledWith(expect.objectContaining({ licenseServer: 'lic.corp.test' }), expect.objectContaining({ vmid: d.vmid, node: 'pve1' }))
      expect(audits(deps, 'vdi.desktop.prepare')).toHaveLength(1)
      // The first look is for the pass after.
      expect(deps.readServer).not.toHaveBeenCalled()
      await passAt(f, 16 * MIN)
      expect(deps.readServer).toHaveBeenCalledTimes(1)
      expect(deps.prepareAppsServer).toHaveBeenCalledTimes(12)
    })

    it('says of a clone that failed that it was a server', async () => {
      const clone = async () => {
        const f = servers({ cloneDesktop: vi.fn(async () => { throw new Error('clone failed') }) })
        await runVdiPass(f.deps)
        return failures(f.deps).map(e => [e.errorMessage, e.details && 'server' in e.details ? e.details.server : undefined])
      }
      await appsPool()
      expect(await clone()).toEqual([['clone_failed', true]])
      await prisma().deleteMany({})
      await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { type: 'persistent' } })
      expect(await clone()).toEqual([['clone_failed', undefined]])
    })

    it('goes on from there when ProxCenter restarts in the middle', async () => {
      await appsPool()
      const f = servers({ prepareAppsServer: role(...TEN, 'restarting', 'ready') })
      await inStep(f, 'd1', 28601, 'role', PREPARED)
      for (let i = 1; i <= 12; i++) {
        f.deps.memory = newReconcilerMemory()
        await passAt(f, i * MIN)
      }
      expect(await row('d1')).toMatchObject({ state: 'ready', prepStep: null, ...PREPARED })
      for (const call of [f.deps.startDesktop, f.deps.configureGuest, f.deps.shutdownDesktop, f.deps.stopDesktop]) expect(call).not.toHaveBeenCalled()
    })

    it('leaves Windows the time to restart before it asks again', async () => {
      await appsPool()
      const f = servers({ prepareAppsServer: role('restarting', 'ready') })
      await inStep(f, 'd1', 28601, 'role', PREPARED)
      await runVdiPass(f.deps)
      await passAt(f, RESTARTED - 1)
      expect(f.deps.prepareAppsServer).toHaveBeenCalledTimes(1)
      expect((await row('d1'))?.prepStep).toBe('role')
      await passAt(f, RESTARTED)
      expect(f.deps.prepareAppsServer).toHaveBeenCalledTimes(2)
      expect((await row('d1'))?.state).toBe('ready')
    })

    it('fails on a refusal of Windows, with its detail, and stops the VM', async () => {
      await appsPool()
      const f = servers({ prepareAppsServer: vi.fn(async () => ({ ok: false as const, detail: 'install: exit_Failed 0x80131500' })) })
      await inStep(f, 'd1', 28601, 'role', PREPARED)
      await passAt(f, MIN)
      expect(await row('d1')).toMatchObject({ state: 'error', error: 'rdp_role_failed', prepStep: null })
      expect(f.guests.get(28601)?.status).toBe('stopped')
      expect(failures(f.deps)).toEqual([expect.objectContaining({ errorMessage: 'rdp_role_failed', details: { poolId: 'p1', vmid: 28601, step: 'role', detail: 'install: exit_Failed 0x80131500', server: true } })])
      // One server, not the template: the pool goes on.
      expect(await lastError()).toBeNull()
    })

    it.each([
      ['installs', { ok: true as const, state: 'installing' as const }, { detail: 'installing' }],
      ['is silent', { ok: false as const, detail: AGENT_SILENT }, {}],
    ])('gives up after 45 minutes, not before, while Windows %s', async (_what, answer, details) => {
      await appsPool()
      const f = servers({ prepareAppsServer: vi.fn(async () => answer) })
      await inStep(f, 'd1', 28601, 'role', PREPARED)
      await runVdiPass(f.deps); await upTo(f, 44 * MIN)
      expect(await row('d1')).toMatchObject({ state: 'provisioning', prepStep: 'role', prepStepAt: NOW })
      await passAt(f, 45 * MIN)
      expect(await row('d1')).toMatchObject({ state: 'error', error: 'rdp_role_timeout' })
      expect(f.guests.get(28601)?.status).toBe('stopped')
      expect(failures(f.deps)[0].details).toEqual({ poolId: 'p1', vmid: 28601, step: 'role', ...details, server: true })
    })

    describe('restarts, its role installed', () => {
      const SILENT = { ok: false as const, detail: AGENT_SILENT }
      const says = (state: 'installing' | 'restarting' | 'ready') => ({ ok: true as const, state })
      /** What Windows answers at each moment, from `from` on. */
      const at30 = async (f: Fakes, from: number, to: number) => { for (let t = from; t <= to; t += 30_000) await passAt(f, t) }
      const ends = async (f: Fakes, from: number) => {
        let t = from
        while ((await row('d1'))?.state === 'provisioning' && t < from + 90 * MIN) await passAt(f, t += 30_000)
        return t - from
      }

      it.each([['keeps its memory', false], ['restarts too', true]])('long after its limit, and is waited for: ProxCenter was away meanwhile, and %s', async (_what, forgets) => {
        await appsPool()
        const f = servers({ prepareAppsServer: vi.fn(async () => (clock.t < at(30_000) ? says('restarting') : clock.t < at(3 * MIN) ? SILENT : says('ready'))) })
        await inStep(f, 'd1', 28601, 'role', { ...PREPARED, prepStepAt: OLD })
        await runVdiPass(f.deps)
        if (forgets) f.deps.memory = newReconcilerMemory()
        await at30(f, 30_000, 3 * MIN)
        expect(await row('d1')).toMatchObject({ state: 'ready', error: null })
        expect(f.deps.stopDesktop).not.toHaveBeenCalled()
      })

      it('just before its limit, its answer lost, and is waited for', async () => {
        await appsPool()
        const f = servers({ prepareAppsServer: vi.fn(async () => (clock.t < at(44.5 * MIN) ? says('installing') : clock.t < at(49 * MIN) ? SILENT : says('ready'))) })
        await inStep(f, 'd1', 28601, 'role', PREPARED)
        await runVdiPass(f.deps); await at30(f, 30_000, 49 * MIN)
        expect(await row('d1')).toMatchObject({ state: 'ready', error: null })
        expect(f.deps.stopDesktop).not.toHaveBeenCalled()
      })

      it.each([['is known', false], ['was forgotten', true]])('and never comes back: given up after 15 minutes of silence, when the restart %s', async (_what, forgets) => {
        await appsPool()
        const f = servers({ prepareAppsServer: vi.fn(async () => (clock.t < at(30_000) ? says('restarting') : SILENT)) })
        await inStep(f, 'd1', 28601, 'role', { ...PREPARED, prepStepAt: OLD })
        await runVdiPass(f.deps)
        if (forgets) f.deps.memory = newReconcilerMemory()
        await at30(f, 30_000, 14.5 * MIN)
        expect(await row('d1')).toMatchObject({ state: 'provisioning', prepStep: 'role' })
        expect(await ends(f, 14.5 * MIN)).toBeLessThanOrEqual(MIN)
        expect(await row('d1')).toMatchObject({ state: 'error', error: 'rdp_role_timeout' })
        expect(f.guests.get(28601)?.status).toBe('stopped')
      })

      it('and says so for 12 minutes, while it ends its installation: it is waited for', async () => {
        await appsPool()
        const f = servers({ prepareAppsServer: vi.fn(async () => (clock.t < at(12 * MIN) ? says('restarting') : says('ready'))) })
        await inStep(f, 'd1', 28601, 'role', { ...PREPARED, prepStepAt: OLD })
        await runVdiPass(f.deps); await at30(f, 30_000, 13 * MIN)
        expect(await row('d1')).toMatchObject({ state: 'ready', error: null })
        expect(f.deps.stopDesktop).not.toHaveBeenCalled()
      })

      it('and says so for ever: given up 15 minutes after the first time', async () => {
        await appsPool()
        const f = servers({ prepareAppsServer: role('restarting') })
        await inStep(f, 'd1', 28601, 'role', PREPARED)
        await runVdiPass(f.deps); await at30(f, 30_000, 14.5 * MIN)
        expect((await row('d1'))?.prepStep).toBe('role')
        expect(await ends(f, 14.5 * MIN)).toBeLessThanOrEqual(1.5 * MIN)
        expect(await row('d1')).toMatchObject({ state: 'error', error: 'rdp_role_timeout' })
        expect(f.guests.get(28601)?.status).toBe('stopped')
      })

      it('at last, after 10 minutes of saying so: its silence then has a time of its own', async () => {
        await appsPool()
        const f = servers({ prepareAppsServer: vi.fn(async () => (clock.t < at(10 * MIN) ? says('restarting') : clock.t < at(22 * MIN) ? { ok: false as const, detail: AGENT_SILENT } : says('ready'))) })
        await inStep(f, 'd1', 28601, 'role', PREPARED)
        await runVdiPass(f.deps); await at30(f, 30_000, 22 * MIN)
        expect(await row('d1')).toMatchObject({ state: 'ready', error: null })
        expect(f.deps.stopDesktop).not.toHaveBeenCalled()
      })

      it('then says anything else: it has 5 minutes from the last time it said so', async () => {
        await appsPool()
        const f = servers({ prepareAppsServer: vi.fn(async () => says(clock.t <= at(6 * MIN) ? 'restarting' : 'installing')) })
        await inStep(f, 'd1', 28601, 'role', PREPARED)
        // The last `restarting` is at 6 min.
        await runVdiPass(f.deps); await upTo(f, 10 * MIN)
        expect((await row('d1'))?.prepStep).toBe('role')
        await passAt(f, 11 * MIN)
        expect(await row('d1')).toMatchObject({ state: 'error', error: 'rdp_role_timeout' })
      })
    })

    it('is not taken for lost when its VM is out of sight for a moment, late in the step', async () => {
      await appsPool()
      const f = servers({ prepareAppsServer: role('installing') })
      const ask = f.deps.guestOnPve
      await inStep(f, 'd1', 28601, 'role', PREPARED)
      await runVdiPass(f.deps); await upTo(f, 20 * MIN)
      f.deps.guestOnPve = vi.fn(async () => null)
      await upTo(f, 23 * MIN)
      f.deps.guestOnPve = ask
      await upTo(f, 25 * MIN)
      f.deps.guestOnPve = vi.fn(async () => null)
      await upTo(f, 30 * MIN)
      expect(await row('d1')).toMatchObject({ state: 'provisioning', prepStep: 'role' })
      await upTo(f, 31 * MIN)
      expect(await row('d1')).toMatchObject({ state: 'error', error: 'rdp_role_timeout' })
      expect(failures(f.deps)[0].details).toMatchObject({ detail: 'vm_missing' })
    })

    it('is missing in the end when Proxmox has its VM but the inventory never shows it', async () => {
      await appsPool({ minSize: 0 })
      const f = servers({ prepareAppsServer: role('restarting', 'ready') })
      await inStep(f, 'd1', 28601, 'role', PREPARED)
      f.guests.delete(28601)
      f.deps.guestOnPve = vi.fn(async () => ({ node: 'pve1', name: 'vdi-sales-1' }))
      await runVdiPass(f.deps); await upTo(f, 14 * MIN)
      expect((await row('d1'))?.prepStep).toBe('role')
      await upTo(f, 16 * MIN)
      expect(await row('d1')).toMatchObject({ state: 'error', error: 'vm_missing', prepStep: null })
    })

    it('is asked a few times before it gives up: ProxCenter was down past the limit', async () => {
      await appsPool()
      const f = servers({ prepareAppsServer: role('installing', 'ready') })
      await inStep(f, 'd1', 28601, 'role', { ...PREPARED, prepStepAt: OLD })
      await runVdiPass(f.deps)
      expect((await row('d1'))?.prepStep).toBe('role')
      await passAt(f, 30_000)
      expect((await row('d1'))?.state).toBe('ready')
    })

    it.each([
      ['a Windows 11', { ...SERVER, edition: 'Professional' }, 'Professional 26100'],
      ['a Windows Server 2016', { ...SERVER, build: 14393 }, 'ServerStandard 14393'],
      ['a Windows 11 for several sessions', { ...SERVER, edition: 'ServerRdsh' }, 'ServerRdsh 26100'],
      ['an edition nobody can name', { ...SERVER, edition: 'Pro<script>' }, 'unknown 26100'],
      ['another system', { status: 'not_windows' as const }, undefined],
    ])('refuses %s before anything is written there, and blocks the pool', async (_what, state, detail) => {
      await appsPool({ minSize: 2, maxSize: 3 })
      const f = servers({ guestState: vi.fn(async () => state) })
      await inStep(f, 'd1', 28601, 'configure')
      await passAt(f, MIN)
      expect(await row('d1')).toMatchObject({ state: 'error', error: 'rdp_apps_needs_server' })
      expect(failures(f.deps)[0].details).toEqual({ poolId: 'p1', vmid: 28601, step: 'configure', ...(detail && { detail }), server: true })
      for (const call of [f.deps.guestIdentity, f.deps.configureGuest]) expect(call).not.toHaveBeenCalled()
      expect(await lastError()).toBe('rdp_apps_needs_server')
      await passAt(f, 2 * MIN)
      expect(f.deps.cloneDesktop).not.toHaveBeenCalled()
    })

    it('takes a Windows Server 2019', async () => {
      await appsPool()
      const f = servers({ guestState: vi.fn(async () => ({ ...SERVER, edition: 'ServerDatacenterEval', build: 17763 })) })
      await inStep(f, 'd1', 28601, 'configure')
      await passAt(f, MIN)
      expect((await row('d1'))?.prepStep).toBe('verify')
    })

    it('keeps its place on its node while the role is installed', async () => {
      await appsPool({ minSize: 2, maxSize: 2, maxConcurrentPerNode: 1 })
      const f = servers({ prepareAppsServer: role('installing', 'ready') })
      await inStep(f, 'd1', 28601, 'role', PREPARED)
      await inStep(f, 'd2', 28602, 'boot')
      await passAt(f, MIN)
      expect(await states()).toEqual({ d1: 'role', d2: 'boot' })
      await passAt(f, 2 * MIN)
      expect(await states()).toEqual({ d1: 'ready', d2: 'configure' })
    })

    it('neither destroys nor clones anything when a pool of three servers is lowered to one', async () => {
      await appsPool()
      const f = servers()
      for (const n of [1, 2, 3]) {
        f.guests.set(28600 + n, { node: 'pve1', status: 'running', template: false, name: `vdi-sales-${n}` })
        await desktop(`d${n}`, 28600 + n, 'ready', PREPARED)
      }
      await runVdiPass(f.deps); await passAt(f, MIN)
      expect(await states()).toEqual({ d1: 'ready', d2: 'ready', d3: 'ready' })
      for (const call of [f.deps.cloneDesktop, f.deps.destroyDesktop, f.deps.shutdownDesktop, f.deps.stopDesktop]) expect(call).not.toHaveBeenCalled()
    })

    it('loses to a deletion, and to another ProxCenter', async () => {
      await appsPool({ minSize: 0 })
      const f = servers()
      await inStep(f, 'd1', 28601, 'role', PREPARED)
      let leader = true
      f.deps.acquireLease = vi.fn(async () => leader)
      f.deps.prepareAppsServer = vi.fn(async () => { leader = false; return { ok: true as const, state: 'ready' as const } })
      await passAt(f, MIN)
      expect(await row('d1')).toMatchObject({ state: 'provisioning', prepStep: 'role' })
      leader = true
      f.deps.prepareAppsServer = vi.fn(async () => { await prisma().update({ where: { id: 'd1' }, data: { state: 'deleting' } }); return { ok: true as const, state: 'ready' as const } })
      await passAt(f, 2 * MIN)
      expect((await row('d1'))?.state).toBe('deleting')
    })

    describe('is never ready before its role is in service', () => {
      it.each([[null], ['prod-db']])('in error once its VM was gone (%s), and still so when it is back', async name => {
        await appsPool()
        const f = servers()
        await inStep(f, 'd1', 28601, 'role', PREPARED)
        const ours = { ...f.guests.get(28601)! }
        if (name) f.guests.get(28601)!.name = name
        else f.guests.delete(28601)
        // Proxmox says it: no need for the time of an installation.
        await runVdiPass(f.deps); await upTo(f, 4 * MIN)
        expect((await row('d1'))?.prepStep).toBe('role')
        await passAt(f, 5 * MIN)
        expect(await row('d1')).toMatchObject({ state: 'error', error: 'rdp_role_timeout' })
        for (const call of [f.deps.prepareAppsServer, f.deps.stopDesktop]) expect(call).not.toHaveBeenCalled()
        f.guests.set(28601, ours)
        await upTo(f, 7 * MIN)
        expect(await row('d1')).toMatchObject({ state: 'error', error: 'rdp_role_timeout' })
      })

      it.each([
        ['left without a step', 'provisioning', null, PREPARED],
        ['left without a step nor a certificate', 'provisioning', null, {}],
        ['missing before it was verified', 'error', null, { error: 'vm_missing' }],
        ['ready without having been prepared', 'ready', null, {}],
        ['shut down like a desktop', 'provisioning', 'stop', PREPARED],
      ])('%s: it starts over', async (_what, state, prepStep, extra) => {
        await appsPool()
        const f = servers({ prepareAppsServer: role('installing', 'ready') })
        f.guests.set(28601, { node: 'pve1', status: 'stopped', template: false, name: 'vdi-sales-1' })
        await desktop('d1', 28601, state, { prepStep, prepStepAt: prepStep ? NOW : null, ...extra })
        const update = vi.spyOn(prismaTest.vdiDesktop, 'updateMany')
        const steps: (string | null)[] = []
        for (let i = 1; steps.at(-1) !== null || steps.length === 0; i++) {
          await passAt(f, i * MIN)
          steps.push((await row('d1'))!.prepStep)
          if (i > 10) break
          if (update.mock.calls.some(([a]) => a?.data.state === 'ready')) break
        }
        update.mockRestore()
        expect(steps.filter(s => s !== 'boot')).toEqual(['configure', 'verify', 'role', 'role', null])
        expect(await row('d1')).toMatchObject({ state: 'ready', rdpCertFingerprint: 'sha256:28601-1' })
        expect(f.deps.prepareAppsServer).toHaveBeenCalledTimes(2)
      })

      it('nor in a pool that was made to offer nothing', async () => {
        await appsPool({ protocols: [] })
        const f = servers({ prepareAppsServer: role('installing') })
        await inStep(f, 'd1', 28601, 'boot')
        await inStep(f, 'd2', 28602, 'configure')
        await inStep(f, 'd3', 28603, 'verify')
        await inStep(f, 'd4', 28604, 'role', PREPARED)
        const update = vi.spyOn(prismaTest.vdiDesktop, 'updateMany')
        await runVdiPass(f.deps); await upTo(f, 50 * MIN)
        expect(update.mock.calls.filter(([a]) => a?.data.state === 'ready')).toEqual([])
        update.mockRestore()
      })
    })

    it('is ready again when its VM is back, if it was ready', async () => {
      await appsPool()
      const f = servers()
      await desktop('d1', 28601, 'ready', { ...PREPARED, publishedApps: { 'pxc-000000000001': { digest: 'x', present: true }, written: 7 }, appsWrittenAt: NOW })
      await runVdiPass(f.deps); await passAt(f, 30_000)
      expect(await row('d1')).toMatchObject({ state: 'error', error: 'vm_missing' })
      // What it holds is read again: it may come back from a backup.
      f.deps.readServer = vi.fn(async () => ({ status: 'pending' as const }))
      f.guests.set(28601, { node: 'pve1', status: 'running', template: false, name: 'vdi-sales-1' })
      await passAt(f, MIN)
      expect(await row('d1')).toMatchObject({ state: 'ready', error: null, ...PREPARED, publishedApps: null, appsWrittenAt: null })
      for (const call of [f.deps.startDesktop, f.deps.configureGuest, f.deps.prepareAppsServer]) expect(call).not.toHaveBeenCalled()
    })

    it('is missing when its VM went away as its role came into service, and ready with its VM', async () => {
      await appsPool({ minSize: 0 })
      const f = servers()
      await inStep(f, 'd1', 28601, 'role', PREPARED)
      const ours = f.guests.get(28601)!
      f.deps.prepareAppsServer = vi.fn(async () => { f.guests.delete(28601); return { ok: true as const, state: 'ready' as const } })
      await passAt(f, MIN)
      expect(await row('d1')).toMatchObject({ state: 'error', error: 'vm_missing', prepStep: null })
      f.guests.set(28601, ours)
      await passAt(f, 2 * MIN)
      expect(await row('d1')).toMatchObject({ state: 'ready', error: null })
    })
  })

  describe('a pool made before RDP, which offers nothing', () => {
    /** One desktop nobody has, and one of a user. */
    const old = async (pool: Record<string, unknown> = {}) => {
      await seed({ protocols: [], minSize: 5, maxSize: 9, spareCount: 2, ...pool })
      const f = setup()
      for (const n of [1, 2]) f.guests.set(28600 + n, { node: 'pve1', status: 'stopped', template: false, name: `vdi-sales-${n}` })
      await desktop('free', 28601, 'ready')
      await desktop('mine', 28602, 'assigned', { assignedVdiUserId: 'u1' })
      return f
    }

    it('clones nothing, boots nothing, and leaves its desktops alone', async () => {
      const f = await old()
      const before = await prisma().findMany({ orderBy: { id: 'asc' } })
      for (let i = 0; i < 3; i++) expect(await passAt(f, i * MIN)).toMatchObject({ cloned: 0, failed: 0, destroyed: 0 })
      expect(await prisma().findMany({ orderBy: { id: 'asc' } })).toEqual(before)
      const { nextVmid, cloneDesktop, destroyDesktop, startDesktop, shutdownDesktop, stopDesktop, guestState, configureGuest, guestIdentity, desktopAddress } = f.deps
      for (const call of [nextVmid, cloneDesktop, destroyDesktop, startDesktop, shutdownDesktop, stopDesktop, guestState, configureGuest, guestIdentity, desktopAddress]) expect(call).not.toHaveBeenCalled()
      expect(await lastError()).toBeNull()
    })

    it.each(['template_missing', 'rdp_no_address', 'Quota exceeded: VMs: 6/6 used'])('says no more why it could not grow: %s', async lastErrorBefore => {
      const f = await old({ lastError: lastErrorBefore })
      f.guests.delete(28600)
      await runVdiPass(f.deps)
      expect(await lastError()).toBeNull()
    })

    it('is deleted with its desktops like any other', async () => {
      const f = await old({ deletingAt: OLD, enabled: false })
      expect((await runVdiPass(f.deps)).destroyed).toBe(2)
      expect(vi.mocked(f.deps.destroyDesktop).mock.calls.map(c => c[1].vmid).sort()).toEqual([28601, 28602])
      expect(await prismaTest.vdiPool.count()).toBe(0)
    })
  })

  describe('a ready desktop that was never prepared, in a pool that gained RDP', () => {
    const ready = async (f: Fakes, n: number, extra: Record<string, unknown> = {}) => {
      f.guests.set(28600 + n, { node: 'pve1', status: 'stopped', template: false, name: `vdi-sales-${n}` })
      await desktop(`d${n}`, 28600 + n, 'ready', extra)
    }

    it('is prepared when nobody ever had it', async () => {
      await rdpPool()
      const f = setup()
      await ready(f, 1, { attempts: 2 })
      await runVdiPass(f.deps)
      expect(await row('d1')).toMatchObject({ state: 'provisioning', prepStep: 'configure', attempts: 0 })
    })

    it.each([
      ['it is prepared', PREPARED, false, 'ready'], ['its last session ended', { lastSessionEndAt: OLD }, false, 'ready'],
      ['it had a session', {}, true, 'ready'], ['it is assigned', { state: 'assigned', assignedVdiUserId: 'u1' }, false, 'assigned'],
    ])('is left alone when %s', async (_what, extra, session, state) => {
      await rdpPool()
      const f = setup()
      await ready(f, 1, extra)
      if (session) await prismaTest.vdiSession.create({ data: { id: 's1', desktopId: 'd1', vdiUserId: 'u1', protocol: 'novnc', startedAt: OLD, lastSeenAt: OLD, endedAt: OLD } })
      await runVdiPass(f.deps)
      expect(await row('d1')).toMatchObject({ state, prepStep: null })
      expect(f.deps.startDesktop).not.toHaveBeenCalled()
    })

    it('goes with only as many others as there are free slots: the rest stay available', async () => {
      await rdpPool({ maxConcurrentPerNode: 2, minSize: 6, maxSize: 10 })
      const f = setup()
      for (let n = 1; n <= 5; n++) await ready(f, n)
      // One of the two slots of pve1 is taken by a desktop still waiting for its boot.
      await inStep(f, 'd6', 28606, 'boot')
      await ready(f, 7)
      f.guests.get(28607)!.node = 'pve2'
      await runVdiPass(f.deps)
      expect((await prisma().findMany({ where: { state: 'provisioning' }, orderBy: { id: 'asc' } })).map(d => d.id)).toEqual(['d1', 'd6', 'd7'])
      let least = 7
      for (let i = 1; i <= 25; i++) { await passAt(f, i * MIN); least = Math.min(least, await prisma().count({ where: { state: 'ready' } })) }
      expect(least).toBeGreaterThanOrEqual(4)
      expect(await prisma().count({ where: { state: 'ready', rdpCertFingerprint: { not: null } } })).toBe(7)
    })

    it('stays ready when Windows would refuse its name', async () => {
      await rdpPool()
      const f = setup()
      await ready(f, 1, { name: 'vdi-marketing-17' })
      f.guests.get(28601)!.name = 'vdi-marketing-17'
      f.guests.set(28602, { node: 'pve1', status: 'stopped', template: false, name: 'vdi-marketing-18' })
      await desktop('d2', 28602, 'error', { error: 'vm_missing', name: 'vdi-marketing-18' })
      await runVdiPass(f.deps)
      for (const id of ['d1', 'd2']) expect(await row(id)).toMatchObject({ state: 'ready', prepStep: null, rdpCertFingerprint: null })
      expect(f.deps.startDesktop).not.toHaveBeenCalled()
    })

    it('stays ready in a paused pool, or in one whose template is unfit', async () => {
      await rdpPool({ enabled: false })
      const f = setup()
      await ready(f, 1)
      await runVdiPass(f.deps)
      expect((await row('d1'))?.state).toBe('ready')
      await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { enabled: true } })
      await desktop('e1', 28609, 'error', { error: 'rdp_not_generalized' })
      await runVdiPass(f.deps)
      expect((await row('d1'))?.state).toBe('ready')
    })

    it('belongs to the user who takes it at that moment', async () => {
      await rdpPool()
      const f = setup()
      // The claim of assignDesktop lands after the pass read its rows.
      f.deps.readGuests = vi.fn(async () => {
        await prisma().updateMany({ where: { id: 'd1', state: 'ready', assignedVdiUserId: null }, data: { state: 'assigned', assignedVdiUserId: 'u1' } })
        return f.guests
      })
      await ready(f, 1)
      await runVdiPass(f.deps); await runVdiPass(f.deps)
      expect(await row('d1')).toMatchObject({ state: 'assigned', assignedVdiUserId: 'u1', prepStep: null })
      expect(f.deps.startDesktop).not.toHaveBeenCalled()
    })
  })

  describe('a pass that comes late', () => {
    it('sends a desktop left provisioning by a dead pass, or whose VM came back, to its boot', async () => {
      await rdpPool()
      const f = setup()
      for (const n of [1, 2]) f.guests.set(28600 + n, { node: 'pve1', status: 'stopped', template: false, name: `vdi-sales-${n}` })
      await desktop('d1', 28601, 'provisioning')
      await desktop('d2', 28602, 'error', { error: 'vm_missing' })
      await desktop('d3', 28603, 'provisioning')
      await runVdiPass(f.deps)
      for (const id of ['d1', 'd2']) expect(await row(id), id).toMatchObject({ state: 'provisioning', error: null, prepStep: 'configure' })
      expect(await row('d3')).toMatchObject({ state: 'error', error: 'provision_interrupted' })
    })

    it('gives a user their desktop back whose VM came back, without preparing it', async () => {
      await rdpPool()
      const f = setup()
      f.guests.set(28601, { node: 'pve1', status: 'running', template: false, name: 'vdi-sales-1' })
      await desktop('d1', 28601, 'error', { error: 'vm_missing', assignedVdiUserId: 'u1' })
      await runVdiPass(f.deps)
      expect(await row('d1')).toMatchObject({ state: 'assigned', error: null, prepStep: null })
    })

    // ProxCenter was down for an hour.
    it.each([
      ['boot', {}, 'configure'], ['configure', {}, 'verify'], ['verify', {}, 'stop'],
      ['verify', PREPARED, 'stop'], ['stop', PREPARED, 'stop'],
    ])('goes on from %s %o when Windows answers, never straight to ready', async (step, extra, next) => {
      await rdpPool()
      const f = setup()
      await inStep(f, 'd1', 28601, step, { prepStepAt: OLD, ...extra })
      if (step === 'stop') f.deps.desktopStopped = down()
      f.deps.now = () => (step === 'stop' ? new Date(OLD.getTime() + 14 * MIN) : NOW)
      await prisma().update({ where: { id: 'd1' }, data: { updatedAt: new Date(OLD.getTime() - 20 * MIN) } })
      await runVdiPass(f.deps)
      expect(await row('d1')).toMatchObject({ state: 'provisioning', prepStep: next })
    })

    it.each([
      ['configure', {}, { guestState: pending() }, 'rdp_setup_timeout'],
      ['verify', {}, { guestIdentity: pending() }, 'rdp_verify_failed'],
      ['verify', PREPARED, { shutdownDesktop: down() }, 'rdp_stop_timeout'],
      ['stop', PREPARED, { desktopStopped: vi.fn(async () => false) }, 'rdp_stop_timeout'],
    ])('fails from %s %o when it does not, never straight to ready, and only once it was asked three times', async (step, extra, over, code) => {
      await rdpPool()
      const f = setup(over as Partial<Deps>)
      await inStep(f, 'd1', 28601, step, { prepStepAt: OLD, ...extra })
      for (const t of [0, 30_000]) {
        await passAt(f, t)
        expect(await row('d1')).toMatchObject({ state: 'provisioning', prepStep: step, error: null })
      }
      expect(f.deps.stopDesktop).not.toHaveBeenCalled()
      await passAt(f, MIN)
      expect(await row('d1')).toMatchObject({ state: 'error', error: code, prepStep: null })
      expect(f.guests.get(28601)?.status).toBe('stopped')
    })
  })

  describe('boot', () => {
    it('waits for the work a clone still does on the config of its VM, and leaves its slot to another', async () => {
      await rdpPool({ maxConcurrentPerNode: 1 })
      const f = setup()
      const busy = new Set([28601])
      f.deps.builds.provisioning = vi.fn((connectionId: string, vmid: number) => connectionId === 'c1' && busy.has(vmid))
      await inStep(f, 'd1', 28601, 'boot')
      await inStep(f, 'd2', 28602, 'boot')
      await runVdiPass(f.deps)
      expect(await states()).toEqual({ d1: 'boot', d2: 'configure' })
      expect(f.deps.startDesktop).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ vmid: 28602 }))
      busy.clear()
      await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { maxConcurrentPerNode: 2 } })
      await passAt(f, MIN)
      expect((await row('d1'))?.prepStep).toBe('configure')
    })

    it('starts at most maxConcurrentPerNode desktops at once per node; the running prepared ones do not count', async () => {
      await rdpPool({ maxConcurrentPerNode: 2, minSize: 7, maxSize: 7 })
      const f = setup({ guestState: pending() })
      await inStep(f, 'd1', 28601, 'stop', PREPARED)
      for (const n of [2, 3, 4]) await inStep(f, `d${n}`, 28600 + n, 'boot')
      // On another node: a slot of its own.
      await inStep(f, 'd5', 28605, 'boot')
      f.guests.get(28605)!.node = 'pve2'
      for (const n of [6, 7]) {
        f.guests.set(28600 + n, { node: 'pve1', status: 'running', template: false, name: `vdi-sales-${n}` })
        await desktop(`d${n}`, 28600 + n, 'ready', { rdpCertFingerprint: `sha256:${n}` })
      }
      await runVdiPass(f.deps); await runVdiPass(f.deps)
      expect(await states()).toMatchObject({ d1: 'stop', d2: 'configure', d3: 'boot', d4: 'boot', d5: 'configure' })
      expect(f.deps.startDesktop).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ vmid: 28605, node: 'pve2' }))
      // d1 stops: its slot goes to the next one.
      f.guests.get(28601)!.status = 'stopped'
      await runVdiPass(f.deps)
      expect(await states()).toMatchObject({ d1: 'ready', d2: 'configure', d3: 'configure', d4: 'boot' })
    })

    it('gives up after three failed starts, with the VM stopped, and goes on with the others', async () => {
      await rdpPool({ maxConcurrentPerNode: 1 })
      const f = setup()
      const start = f.deps.startDesktop
      f.deps.startDesktop = vi.fn(async (p, d) => { if (d.vmid === 28601) throw new Error('no space left on pve7'); return start(p, d) })
      await inStep(f, 'd1', 28601, 'boot')
      await inStep(f, 'd2', 28602, 'boot')
      await runVdiPass(f.deps); await runVdiPass(f.deps)
      expect(await row('d1')).toMatchObject({ state: 'provisioning', prepStep: 'boot', attempts: 2, error: null })
      expect(f.deps.stopDesktop).not.toHaveBeenCalled()
      await runVdiPass(f.deps)
      expect(await row('d1')).toMatchObject({ state: 'error', error: 'rdp_boot_failed', prepStep: null, prepStepAt: null })
      expect(f.deps.stopDesktop).toHaveBeenCalledTimes(1)
      // The text of PVE may name what a tenant must not see: only the code is kept.
      expect(failures(f.deps)).toEqual([expect.objectContaining({ errorMessage: 'rdp_boot_failed', resourceId: 'd1', details: { poolId: 'p1', vmid: 28601, step: 'boot' } })])
      // It is the failure of one desktop, not of the pool.
      await runVdiPass(f.deps)
      expect(await states()).toEqual({ d1: 'rdp_boot_failed', d2: 'configure' })
      expect(await lastError()).toBeNull()
    })

    it('goes first for a VM already on, started all the same: the inventory may be late', async () => {
      await rdpPool({ maxConcurrentPerNode: 1 })
      const f = setup({ guestState: pending() })
      await inStep(f, 'd1', 28601, 'boot')
      await inStep(f, 'd2', 28602, 'boot', {}, 'running')
      await runVdiPass(f.deps)
      expect(await states()).toEqual({ d1: 'boot', d2: 'configure' })
      expect(vi.mocked(f.deps.startDesktop).mock.calls.map(c => c[1].vmid)).toEqual([28602])
    })

    it('never takes more slots than there are, even for VMs already on', async () => {
      await rdpPool({ maxConcurrentPerNode: 1, enabled: false })
      const f = setup({ guestState: pending() })
      await inStep(f, 'd1', 28601, 'boot', {}, 'running')
      await inStep(f, 'd2', 28602, 'boot', {}, 'running')
      await runVdiPass(f.deps); await runVdiPass(f.deps)
      expect(await states()).toEqual({ d1: 'configure', d2: 'boot' })
    })

    it.each([['paused', { enabled: false }, null], ['with an unfit template', {}, 'rdp_not_windows']] as const)('starts nothing in a pool %s, and finishes what runs', async (_what, pool, error) => {
      await rdpPool({ maxConcurrentPerNode: 4, ...pool })
      const f = setup()
      if (error) await desktop('e1', 28609, 'error', { error })
      await inStep(f, 'd1', 28601, 'boot')
      await inStep(f, 'd2', 28602, 'configure')
      await inStep(f, 'd3', 28603, 'stop', PREPARED, 'stopped')
      await inStep(f, 'd4', 28604, 'boot', {}, 'running')
      for (let i = 0; i < 6; i++) await passAt(f, i * MIN)
      expect(await states()).toMatchObject({ d1: 'boot', d2: 'ready', d3: 'ready', d4: 'ready' })
      expect(f.deps.startDesktop).not.toHaveBeenCalled()
    })

    it('frees the desktops waiting for it in a pool that no longer offers RDP, and takes them again when it does', async () => {
      await seed({ protocols: [], minSize: 0, spareCount: 0 })
      const f = setup()
      await inStep(f, 'd1', 28601, 'boot', { attempts: 2 })
      await runVdiPass(f.deps)
      expect(await row('d1')).toMatchObject({ state: 'ready', prepStep: null, prepStepAt: null, attempts: 0 })
      expect(f.deps.startDesktop).not.toHaveBeenCalled()
      await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { protocols: ['rdp'] } })
      await runVdiPass(f.deps)
      expect(await row('d1')).toMatchObject({ state: 'provisioning', prepStep: 'configure' })
    })

    it('counts the limit of the next step from when the start is recorded, once the whole queue has ended', async () => {
      await rdpPool({ minSize: 2, maxConcurrentPerNode: 1 })
      const f = setup()
      const clone = f.deps.cloneDesktop
      f.deps.cloneDesktop = vi.fn(async (...a: Parameters<typeof clone>) => { clock.t = at(6 * MIN); await clone(...a) })
      await inStep(f, 'd1', 28601, 'boot')
      await runVdiPass(f.deps)
      expect(await row('d1')).toMatchObject({ prepStep: 'configure', prepStepAt: at(6 * MIN) })
    })
  })

  describe('configure', () => {
    it('waits for the end of the setup of Windows, 15 minutes at most, and says what it heard last', async () => {
      await rdpPool()
      const f = setup({ guestState: pending('volumes: CimException 0x80041010') })
      await inStep(f, 'd1', 28601, 'configure')
      await runVdiPass(f.deps)
      // Silent for once: that does not erase the reason.
      f.deps.guestState = pending()
      await upTo(f, 15 * MIN - 1)
      expect(await row('d1')).toMatchObject({ state: 'provisioning', prepStep: 'configure', prepStepAt: NOW })
      expect(f.deps.configureGuest).not.toHaveBeenCalled()
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      await passAt(f, 15 * MIN)
      expect(await row('d1')).toMatchObject({ state: 'error', error: 'rdp_setup_timeout', prepStep: null })
      expect(f.guests.get(28601)?.status).toBe('stopped')
      expect(log).toHaveBeenCalledWith(expect.stringContaining('rdp_setup_timeout'), 'volumes: CimException 0x80041010')
      expect(failures(f.deps)).toEqual([expect.objectContaining({ details: { poolId: 'p1', vmid: 28601, step: 'configure', detail: 'volumes: CimException 0x80041010' } })])
      log.mockRestore()
    })

    it('fails at once on a refusal of Windows, with its detail, and the pool goes on', async () => {
      await rdpPool()
      const f = setup({ configureGuest: vi.fn(async () => ({ ok: false as const, detail: 'nla_in_force: refused_by_policy 0x80131501' })) })
      await inStep(f, 'd1', 28601, 'configure')
      await runVdiPass(f.deps)
      expect(await row('d1')).toMatchObject({ state: 'error', error: 'rdp_configure_failed' })
      expect(failures(f.deps)).toEqual([expect.objectContaining({ errorMessage: 'rdp_configure_failed', details: expect.objectContaining({ detail: 'nla_in_force: refused_by_policy 0x80131501' }) })])
      expect(f.deps.stopDesktop).toHaveBeenCalledTimes(1)
      expect(await lastError()).toBeNull()
      await inStep(f, 'd2', 28602, 'boot')
      await runVdiPass(f.deps)
      expect((await row('d2'))?.prepStep).toBe('configure')
    })

    describe('when the agent loses the answer', () => {
      /** The first `configureGuest` is not answered; `done`: Windows did it all the same. */
      const silentOnce = (f: Fakes, done: boolean) => {
        const real = f.deps.configureGuest
        let asked = 0
        f.deps.configureGuest = vi.fn(async (p, d, k) => {
          const lost = ++asked === 1
          const answer = lost && !done ? null : await real(p, d, k)
          return lost ? { ok: false as const, detail: AGENT_SILENT } : answer!
        })
      }

      it('goes on to verify when Windows turns out to be configured', async () => {
        await rdpPool()
        const f = setup()
        silentOnce(f, true)
        await inStep(f, 'd1', 28601, 'configure')
        await runVdiPass(f.deps)
        expect(await row('d1')).toMatchObject({ state: 'provisioning', prepStep: 'configure', prepStepAt: NOW, error: null })
        await passAt(f, MIN)
        expect(await row('d1')).toMatchObject({ prepStep: 'verify', prepStepAt: at(MIN) })
        expect(f.deps.configureGuest).toHaveBeenCalledTimes(1)
      })

      it('configures again when it is not', async () => {
        await rdpPool()
        const f = setup()
        silentOnce(f, false)
        await inStep(f, 'd1', 28601, 'configure')
        Object.assign(f.inside(28601), { cert: 'sha256:of-windows' })
        await runVdiPass(f.deps); await runVdiPass(f.deps)
        expect(f.deps.configureGuest).toHaveBeenCalledTimes(2)
        expect((await row('d1'))?.prepStep).toBe('verify')
      })

      it('is not fooled by a template that already had that name and a certificate', async () => {
        await rdpPool()
        const f = setup()
        silentOnce(f, false)
        await inStep(f, 'd1', 28601, 'configure')
        Object.assign(f.inside(28601), { name: 'VDI-SALES-1', cert: 'sha256:of-the-template' })
        await runVdiPass(f.deps); await runVdiPass(f.deps)
        expect(f.deps.configureGuest).toHaveBeenCalledTimes(2)
      })

      it('does not configure while the certificate of before is unknown, for a silent agent', async () => {
        await rdpPool()
        const f = setup({ guestIdentity: pending() })
        await inStep(f, 'd1', 28601, 'configure')
        await runVdiPass(f.deps)
        expect(f.deps.configureGuest).not.toHaveBeenCalled()
      })

      it('configures again after a restart of ProxCenter, which remembers nothing', async () => {
        await rdpPool()
        const f = setup()
        silentOnce(f, true)
        await inStep(f, 'd1', 28601, 'configure')
        await runVdiPass(f.deps)
        f.deps.memory = newReconcilerMemory()
        await runVdiPass(f.deps)
        expect(f.deps.configureGuest).toHaveBeenCalledTimes(2)
        expect((await row('d1'))?.prepStep).toBe('verify')
      })

      it('takes an earlier run still going for a lost answer', async () => {
        await rdpPool()
        const f = setup()
        vi.mocked(f.deps.configureGuest).mockImplementationOnce(async () => ({ ok: false as const, detail: 'lock: busy 0x80131501' }))
        await inStep(f, 'd1', 28601, 'configure')
        await runVdiPass(f.deps)
        expect(await row('d1')).toMatchObject({ state: 'provisioning', prepStep: 'configure', error: null })
        for (const t of [0.5, 1, 1.5]) await passAt(f, t * MIN)
        expect(f.deps.configureGuest).toHaveBeenCalledTimes(2)
        expect((await row('d1'))?.prepStep).toBe('verify')
      })

      it('fails on a lock that cannot be taken for another reason', async () => {
        await rdpPool()
        const f = setup({ configureGuest: vi.fn(async () => ({ ok: false as const, detail: 'lock: UnauthorizedAccessException 0x80070005' })) })
        await inStep(f, 'd1', 28601, 'configure')
        await runVdiPass(f.deps)
        expect((await row('d1'))?.error).toBe('rdp_configure_failed')
      })

      it('gives the listener two more passes to come up before it configures again', async () => {
        await rdpPool()
        const f = setup()
        silentOnce(f, true)
        await inStep(f, 'd1', 28601, 'configure')
        await runVdiPass(f.deps)
        const read = f.deps.guestIdentity
        f.deps.guestIdentity = pending('listening: nothing_on_3389 0x80131501')
        await passAt(f, 30_000); await passAt(f, MIN)
        expect(f.deps.configureGuest).toHaveBeenCalledTimes(1)
        f.deps.guestIdentity = read
        await passAt(f, 1.5 * MIN)
        expect(f.deps.configureGuest).toHaveBeenCalledTimes(1)
        expect((await row('d1'))?.prepStep).toBe('verify')
      })

      it('configures again when the listener does not come up by then', async () => {
        await rdpPool()
        const f = setup()
        silentOnce(f, false)
        await inStep(f, 'd1', 28601, 'configure')
        for (const t of [0, 0.5, 1]) await passAt(f, t * MIN)
        expect(f.deps.configureGuest).toHaveBeenCalledTimes(1)
        await passAt(f, 1.5 * MIN)
        expect(f.deps.configureGuest).toHaveBeenCalledTimes(2)
      })

      it('ends as a setup timeout when it never answers', async () => {
        await rdpPool()
        const f = setup({ configureGuest: vi.fn(async () => ({ ok: false as const, detail: AGENT_SILENT })) })
        await inStep(f, 'd1', 28601, 'configure')
        await upTo(f, 15 * MIN)
        expect(await row('d1')).toMatchObject({ state: 'error', error: 'rdp_setup_timeout' })
        expect(failures(f.deps)[0].details).toMatchObject({ detail: expect.stringMatching(/^agent_silent$|nothing_on_3389/) })
      })
    })
  })

  describe('verify', () => {
    it('believes nothing before Windows had the time to restart, even a perfect identity', async () => {
      await rdpPool()
      const f = setup()
      await inStep(f, 'd1', 28601, 'verify')
      await passAt(f, RESTARTED - 1)
      expect(f.deps.guestIdentity).not.toHaveBeenCalled()
      expect(await row('d1')).toMatchObject({ prepStep: 'verify', rdpCertFingerprint: null })
      await passAt(f, RESTARTED)
      expect(await row('d1')).toMatchObject({ prepStep: 'stop', rdpCertFingerprint: 'sha256:28601' })
    })

    const cases: [string, Partial<Deps>, (f: Fakes) => void, string, Record<string, unknown>][] = [
      ['the old name is still there', {}, f => { f.inside(28601).name = 'WIN-28601' }, 'rdp_verify_failed', { detail: 'old_name' }],
      ['nothing listens', {}, f => { f.inside(28601).cert = '' }, 'rdp_verify_failed', { detail: 'listening: nothing_on_3389 0x80131501' }],
      ['RDP is said not to listen', { guestIdentity: vi.fn(async () => ({ status: 'ok' as const, computerName: 'VDI-SALES-1', machineSid: 'S', certFingerprint: 'sha256:x', rdpListening: false })) }, () => {}, 'rdp_verify_failed', { detail: 'not_listening' }],
      ['the agent is silent', { guestIdentity: pending() }, () => {}, 'rdp_verify_failed', {}],
      ['only the address is missing', { desktopAddress: vi.fn(async () => ({ address: null, refused: ['192.168.1.4'] })) }, () => {}, 'rdp_no_address', { detail: 'no_address', refused: ['192.168.1.4'] }],
    ]
    it.each(cases)('fails after 5 minutes, not before, while %s', async (_what, over, change, code, details) => {
      await rdpPool()
      const f = setup(over)
      await inStep(f, 'd1', 28601, 'verify')
      change(f)
      await upTo(f, 5 * MIN - 1)
      expect(await row('d1')).toMatchObject({ state: 'provisioning', prepStep: 'verify', error: null, rdpCertFingerprint: null, machineSid: null })
      await passAt(f, 5 * MIN)
      expect(await row('d1')).toMatchObject({ state: 'error', error: code, prepStep: null, rdpCertFingerprint: null, machineSid: null })
      expect(f.guests.get(28601)?.status).toBe('stopped')
      expect(failures(f.deps)).toEqual([expect.objectContaining({ errorMessage: code, details: { poolId: 'p1', vmid: 28601, step: 'verify', ...details } })])
      expect(audits(f.deps, 'vdi.desktop.prepare')).toEqual([])
      expect(await lastError()).toBeNull()
    })

    it('still says the address is missing when the agent is silent at the last moment', async () => {
      await rdpPool()
      const f = setup({ desktopAddress: vi.fn(async () => ({ address: null, refused: [] })) })
      await inStep(f, 'd1', 28601, 'verify')
      await upTo(f, 4 * MIN)
      f.deps.guestIdentity = pending()
      await passAt(f, 5 * MIN)
      expect((await row('d1'))?.error).toBe('rdp_no_address')
    })

    it('refuses the second of two clones of a template never generalised, prepared at the same time, and stops the pool until it is deleted', async () => {
      await rdpPool({ maxConcurrentPerNode: 3, minSize: 5, maxSize: 6 })
      const f = setup()
      for (const n of [1, 2]) await inStep(f, `d${n}`, 28600 + n, 'verify')
      for (const n of [1, 2]) f.inside(28600 + n).sid = 'S-1-5-21-7-7-7'
      await inStep(f, 'd3', 28603, 'boot')
      const r = await passAt(f, MIN)
      const [d1, d2] = [await row('d1'), await row('d2')]
      expect(d1).toMatchObject({ state: 'provisioning', prepStep: 'stop', machineSid: 'S-1-5-21-7-7-7' })
      expect(d2).toMatchObject({ state: 'error', error: 'rdp_not_generalized', prepStep: null, machineSid: null, rdpCertFingerprint: null })
      expect(failures(f.deps)).toEqual([expect.objectContaining({ resourceId: 'd2', details: expect.objectContaining({ otherDesktopId: 'd1', machineSid: 'S-1-5-21-7-7-7' }) })])
      expect(f.guests.get(28602)?.status).toBe('stopped')
      // In the very pass that finds it.
      expect(r.cloned).toBe(0)
      expect(f.deps.startDesktop).not.toHaveBeenCalled()
      expect(await lastError()).toBe('rdp_not_generalized')

      await passAt(f, 2 * MIN)
      expect(await states()).toEqual({ d1: 'ready', d2: 'rdp_not_generalized', d3: 'boot' })
      expect(f.deps.cloneDesktop).not.toHaveBeenCalled()
      expect(await lastError()).toBe('rdp_not_generalized')

      // What the Rebuild button of the admin does.
      await prisma().update({ where: { id: 'd2' }, data: { state: 'deleting' } })
      expect((await passAt(f, 3 * MIN)).cloned).toBe(3)
      expect(f.deps.startDesktop).toHaveBeenCalled()
      expect(await lastError()).toBeNull()
    })

    it('refuses it whichever finishes first, also passes apart', async () => {
      await rdpPool()
      const f = setup()
      for (const n of [1, 2]) await inStep(f, `d${n}`, 28600 + n, 'verify')
      for (const n of [1, 2]) f.inside(28600 + n).sid = 'S-1-5-21-7-7-7'
      const { name } = f.inside(28601)
      f.inside(28601).name = 'WIN-28601'
      await passAt(f, MIN)
      f.inside(28601).name = name
      await passAt(f, 2 * MIN)
      expect(await states()).toEqual({ d1: 'rdp_not_generalized', d2: 'ready' })
    })

    it('refuses a certificate another desktop of the pool has, but not one of another pool', async () => {
      await rdpPool()
      const f = setup()
      await prismaTest.vdiPool.create({ data: { id: 'p2', tenantId: 'default', connectionId: 'c1', name: 'other', templateVmid: 28600, templateNode: 'pve1', namePattern: 'x-{n}', minSize: 0, maxSize: 1, spareCount: 0, enabled: false } })
      await desktop('o1', 28650, 'ready', { poolId: 'p2', rdpCertFingerprint: 'sha256:28602', machineSid: 'S-1-5-21-1-1-28602' })
      f.guests.set(28609, { node: 'pve1', status: 'stopped', template: false, name: 'vdi-sales-9' })
      await desktop('d9', 28609, 'ready', { rdpCertFingerprint: 'sha256:28601', machineSid: 'S-other' })
      for (const n of [1, 2]) await inStep(f, `d${n}`, 28600 + n, 'verify')
      await passAt(f, MIN)
      expect(await states()).toMatchObject({ d1: 'rdp_not_generalized', d2: 'stop' })
    })
  })

  describe('a pool where three desktops failed', () => {
    const noAddress = () => vi.fn(async () => ({ address: null, refused: [] }))

    it('burns no more of its free desktops, and goes on once fewer than three are left in error', async () => {
      await rdpPool({ maxConcurrentPerNode: 1, minSize: 6, maxSize: 12 })
      const f = setup({ desktopAddress: noAddress() })
      for (let n = 1; n <= 6; n++) {
        f.guests.set(28600 + n, { node: 'pve1', status: 'stopped', template: false, name: `vdi-sales-${n}` })
        await desktop(`d${n}`, 28600 + n, 'ready')
      }
      f.deps.nextVmid = vi.fn(async () => null)
      await runVdiPass(f.deps); await upTo(f, 40 * MIN)
      expect(await states()).toEqual({ d1: 'rdp_no_address', d2: 'rdp_no_address', d3: 'rdp_no_address', d4: 'ready', d5: 'ready', d6: 'ready' })
      expect(await lastError()).toBe('rdp_no_address')
      const clones = vi.mocked(f.deps.nextVmid).mock.calls.length
      await upTo(f, 50 * MIN)
      expect(f.deps.nextVmid).toHaveBeenCalledTimes(clones)
      await prisma().update({ where: { id: 'd1' }, data: { state: 'deleting' } })
      await passAt(f, 51 * MIN)
      expect((await row('d4'))?.state).toBe('provisioning')
      expect(await lastError()).not.toBe('rdp_no_address')
    })

    it('stops in the very pass that finds the third, says the most recent reason, and finishes what is past its boot', async () => {
      await rdpPool({ maxConcurrentPerNode: 4, minSize: 8, maxSize: 12 })
      const f = setup()
      await desktop('e1', 28611, 'error', { error: 'rdp_boot_failed', updatedAt: at(2) })
      await desktop('e2', 28612, 'error', { error: 'rdp_verify_failed', updatedAt: at(1) })
      await desktop('e3', 28613, 'error', { error: 'clone_failed', updatedAt: at(3) })
      f.deps.configureGuest = vi.fn(async () => ({ ok: false as const, detail: 'firewall: no_rule 0x80131501' }))
      await inStep(f, 'd1', 28601, 'configure')
      await inStep(f, 'd2', 28602, 'verify')
      await inStep(f, 'd3', 28603, 'boot')
      expect((await passAt(f, MIN)).cloned).toBe(0)
      expect(f.deps.startDesktop).not.toHaveBeenCalled()
      expect(await lastError()).toBe('rdp_configure_failed')
      await passAt(f, 2 * MIN)
      expect(await states()).toMatchObject({ d1: 'rdp_configure_failed', d2: 'ready', d3: 'boot' })
      await prisma().update({ where: { id: 'd1' }, data: { state: 'error', error: 'vm_missing' } })
      await desktop('e4', 28614, 'error', { error: 'rdp_no_address', updatedAt: at(0) })
      await passAt(f, 3 * MIN)
      expect(await lastError()).toBe('rdp_boot_failed')
    })

  })

  describe('a pool that stops offering RDP during the preparation gives its desktops back, never in error', () => {
    /** The pool offers nothing: what is in a step was there before. */
    const dropped = () => seed({ protocols: [], minSize: 0, spareCount: 0 })
    const plain = { state: 'ready', prepStep: null, prepStepAt: null, error: null, rdpCertFingerprint: null, machineSid: null }
    const clean = (f: Fakes) => {
      expect(failures(f.deps)).toEqual([])
      expect(f.deps.stopDesktop).not.toHaveBeenCalled()
    }

    it('from configure: once no configuration can be running any more, and without a new one', async () => {
      await dropped()
      const f = setup()
      await inStep(f, 'd1', 28601, 'configure')
      await runVdiPass(f.deps); await upTo(f, 3 * MIN - 1)
      expect(f.deps.shutdownDesktop).not.toHaveBeenCalled()
      await passAt(f, 3 * MIN)
      expect(f.deps.shutdownDesktop).toHaveBeenCalledTimes(1)
      expect((await row('d1'))?.prepStep).toBe('stop')
      await upTo(f, 4 * MIN)
      expect(await row('d1')).toMatchObject(plain)
      expect(f.deps.configureGuest).not.toHaveBeenCalled()
      clean(f)
    })

    it('from configure, counting from a configuration whose answer was lost', async () => {
      await rdpPool()
      const f = setup({ configureGuest: vi.fn(async () => ({ ok: false as const, detail: AGENT_SILENT })) })
      f.deps.guestState = pending()
      await inStep(f, 'd1', 28601, 'configure')
      await runVdiPass(f.deps); await upTo(f, 4 * MIN)
      f.deps.guestState = setup().deps.guestState
      await passAt(f, 5 * MIN)
      expect(f.deps.configureGuest).toHaveBeenCalledTimes(1)
      await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { protocols: [] } })
      await upTo(f, 8 * MIN - 1)
      expect(f.deps.shutdownDesktop).not.toHaveBeenCalled()
      await upTo(f, 9 * MIN)
      expect(await row('d1')).toMatchObject(plain)
      clean(f)
    })

    it.each([
      ['is not Windows', { guestState: vi.fn(async () => ({ status: 'not_windows' as const })) }],
    ])('from configure, when the guest %s: shut down cleanly', async (_what, over) => {
      await dropped()
      const f = setup(over)
      await inStep(f, 'd1', 28601, 'configure')
      await runVdiPass(f.deps); await passAt(f, MIN)
      expect(f.deps.shutdownDesktop).toHaveBeenCalledTimes(1)
      expect(await row('d1')).toMatchObject(plain)
      clean(f)
    })

    it('from configure, when Windows does not end its setup: given back as it is, never cut off', async () => {
      await dropped()
      const f = setup({ guestState: pending() })
      await inStep(f, 'd1', 28601, 'configure')
      await runVdiPass(f.deps); await upTo(f, 15 * MIN - 1)
      expect((await row('d1'))?.prepStep).toBe('configure')
      await passAt(f, 15 * MIN)
      expect(await row('d1')).toMatchObject(plain)
      expect(f.deps.shutdownDesktop).not.toHaveBeenCalled()
      clean(f)
    })

    it('from verify: once Windows is back from its restart', async () => {
      await dropped()
      const f = setup()
      await inStep(f, 'd1', 28601, 'verify')
      const read = f.deps.guestIdentity
      f.deps.guestIdentity = pending()
      await passAt(f, MIN)
      f.inside(28601).name = 'WIN-28601'
      f.deps.guestIdentity = read
      await passAt(f, 2 * MIN)
      expect(f.deps.shutdownDesktop).not.toHaveBeenCalled()
      f.inside(28601).name = 'VDI-SALES-1'
      await upTo(f, 4 * MIN)
      expect(f.deps.shutdownDesktop).toHaveBeenCalledTimes(1)
      expect(await row('d1')).toMatchObject(plain)
      expect(audits(f.deps, 'vdi.desktop.prepare')).toEqual([])
      clean(f)
    })

    it('from verify, when Windows never answers: given back as it is', async () => {
      await dropped()
      const f = setup({ guestIdentity: pending() })
      await inStep(f, 'd1', 28601, 'verify')
      await runVdiPass(f.deps); await upTo(f, 5 * MIN)
      expect(await row('d1')).toMatchObject(plain)
      clean(f)
    })

    it('after its preparation, despite a VM that does not stop, and it stays prepared', async () => {
      await dropped()
      const f = setup({ desktopStopped: vi.fn(async () => false) })
      await inStep(f, 'd1', 28601, 'stop', PREPARED)
      await runVdiPass(f.deps); await upTo(f, 5 * MIN)
      expect(await row('d1')).toMatchObject({ ...plain, ...PREPARED })
      clean(f)
    })

    it.each([['verify', PREPARED], ['configure', {}]])('despite shutdowns that all fail in %s, but only 2 minutes after the last one: it may have been heard', async (step, extra) => {
      await dropped()
      const f = setup({ shutdownDesktop: down() })
      await inStep(f, 'd1', 28601, step, extra)
      await runVdiPass(f.deps); await upTo(f, 15 * MIN)
      const asked = vi.mocked(f.deps.shutdownDesktop).mock.calls.length
      expect(asked).toBeGreaterThan(5)
      await upTo(f, 17 * MIN - 1)
      expect(await row('d1')).toMatchObject({ state: 'provisioning', prepStep: step })
      await passAt(f, 17 * MIN)
      expect(await row('d1')).toMatchObject({ ...plain, ...extra })
      expect(f.deps.shutdownDesktop).toHaveBeenCalledTimes(asked)
      clean(f)
    })

    it('from configure past the limit, but not while a configuration may be running', async () => {
      await rdpPool()
      const f = setup({ configureGuest: vi.fn(async () => ({ ok: false as const, detail: AGENT_SILENT })) })
      const ready = f.deps.guestState
      f.deps.guestState = pending()
      await inStep(f, 'd1', 28601, 'configure')
      await runVdiPass(f.deps); await upTo(f, 13 * MIN)
      f.deps.guestState = ready
      await passAt(f, 14 * MIN)
      expect(f.deps.configureGuest).toHaveBeenCalledTimes(1)
      // About to restart: nobody answers.
      f.deps.guestState = pending()
      await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { protocols: [] } })
      await upTo(f, 17 * MIN - 1)
      expect(await row('d1')).toMatchObject({ state: 'provisioning', prepStep: 'configure' })
      await passAt(f, 17 * MIN)
      expect(await row('d1')).toMatchObject(plain)
      clean(f)
    })

    it('in a bounded time even when every pass comes after a gap', async () => {
      await dropped()
      const f = setup({ guestState: pending() })
      await inStep(f, 'd1', 28601, 'configure')
      let passes = 0
      while ((await row('d1'))?.state === 'provisioning' && passes < 20) await passAt(f, ++passes * 2.5 * MIN)
      expect(await row('d1')).toMatchObject(plain)
      expect(passes).toBeLessThanOrEqual(8)
    })

    it('only when the configuration under way has ended', async () => {
      await rdpPool()
      const f = setup()
      let answer = (_: { ok: true }) => {}
      f.deps.configureGuest = vi.fn(() => new Promise<{ ok: true }>(resolve => { answer = resolve }))
      await inStep(f, 'd1', 28601, 'configure')
      const cut = async (asked: () => boolean) => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        try {
          let done = false
          const pass = runVdiPass(f.deps).then(() => { done = true })
          while (!asked()) await new Promise(r => setImmediate(r))
          while (!done) { await new Promise(r => setImmediate(r)); await vi.advanceTimersByTimeAsync(500) }
          await pass
        } finally { vi.useRealTimers() }
      }
      await cut(() => vi.mocked(f.deps.configureGuest).mock.calls.length === 1)
      await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { protocols: [] } })
      clock.t = at(6 * MIN)
      await cut(() => true)
      expect((await row('d1'))?.prepStep).toBe('configure')
      expect(f.deps.shutdownDesktop).not.toHaveBeenCalled()
      answer({ ok: true })
      await passAt(f, 6.5 * MIN)
      expect((await row('d1'))?.prepStep).toBe('verify')
      f.inside(28601).cert = 'sha256:x'
      f.inside(28601).name = 'VDI-SALES-1'
      await upTo(f, 9 * MIN)
      expect(await row('d1')).toMatchObject(plain)
      clean(f)
    })
  })

  describe('a guest that is not Windows', () => {
    const linux = () => vi.fn(async () => ({ status: 'not_windows' as const }))

    it('fails at once and stops the pool, which starts over once the desktop is deleted', async () => {
      await rdpPool({ minSize: 3 })
      const f = setup({ guestState: linux() })
      await inStep(f, 'd1', 28601, 'configure')
      expect((await runVdiPass(f.deps)).cloned).toBe(0)
      expect(await row('d1')).toMatchObject({ state: 'error', error: 'rdp_not_windows' })
      expect(f.deps.stopDesktop).toHaveBeenCalledTimes(1)
      expect(await lastError()).toBe('rdp_not_windows')
      await prisma().update({ where: { id: 'd1' }, data: { state: 'deleting' } })
      expect((await runVdiPass(f.deps)).cloned).toBe(3)
      expect(await lastError()).toBeNull()
    })

    it('forgets the reason of a paused pool once the desktop is gone', async () => {
      await rdpPool({ enabled: false, lastError: 'rdp_not_generalized' })
      await runVdiPass(setup().deps)
      expect(await lastError()).toBeNull()
    })
  })

  describe('that runs Linux', () => {
    const NOT_THERE = { status: 'pending' as const, detail: 'certificate: not_there 0x00000000' }
    type Machine = { name: string; id: string; cert: string; /** Of `configureLinux`: absent, made in this start, or in an earlier one. */ mark: null | 'now' | 'before'; next: string }

    /**
     * Linux desktops that answer as linuxGuest.ts does. A new name is only in use
     * after a restart, which the test asks for; the certificate is a file, there before it.
     */
    const lab = (over: Partial<Deps> = {}) => {
      const f = setup()
      const machines = new Map<number, Machine>()
      const machine = (vmid: number) => {
        if (!machines.has(vmid)) machines.set(vmid, { name: 'debian', id: 'id-of-the-template', cert: '', mark: null, next: 'debian' })
        return machines.get(vmid)!
      }
      let made = 0
      const configured = (d: { vmid: number; name: string }) => {
        const l = machine(d.vmid)
        // Asked again in the same start: only the restart is.
        if (l.mark !== 'now' || l.next !== d.name) Object.assign(l, { id: `id-${++made}`, cert: `sha256:linux-${made}`, mark: 'now', next: d.name })
      }
      const known = <T>(answer: (vmid: number, d: { vmid: number; name: string }) => T) => vi.fn(async (_p: unknown, d: { vmid: number; name: string }, k: { system?: string }) => { k.system = 'linux'; return answer(d.vmid, d) })
      Object.assign(f.deps, {
        guestState: known(() => ({ status: 'ready' as const, system: 'Debian GNU/Linux 13 (trixie)' })),
        configureGuest: known((_vmid, d) => { configured(d); return { ok: true as const } }),
        guestIdentity: known(vmid => {
          const l = machine(vmid)
          return l.cert ? { status: 'ok' as const, computerName: l.name, machineSid: l.id, certFingerprint: l.cert, rdpListening: l.mark === 'before' } : NOT_THERE
        }),
        ...over,
      })
      const restart = (vmid = 28601) => { const l = machine(vmid); l.name = l.next; if (l.mark) l.mark = 'before' }
      return { ...f, machine, known, configured, restart }
    }
    const incomplete = (missing: string[]) => vi.fn(async (_p: unknown, _d: unknown, k: { system?: string }) => { k.system = 'linux'; return { status: 'missing' as const, missing } })
    const refusing = (system?: 'linux' | 'windows') => vi.fn(async (_p: unknown, _d: unknown, k: { system?: string }) => { k.system = system; return { status: 'pending' as const, detail: 'agent_refused' } })

    it('goes from clone to ready as a Windows one, with its certificate and its machine id', async () => {
      await rdpPool({ minSize: 1 })
      const f = lab()
      await runVdiPass(f.deps)
      const { id, vmid, name } = await prisma().findFirstOrThrow()
      const steps: (string | null | undefined)[] = [(await row(id))?.prepStep]
      for (const t of [0.5, 1, 2, 2.5]) {
        await passAt(f, t * MIN)
        steps.push((await row(id))?.prepStep)
        if (t === 1) f.restart(vmid)
      }
      expect(steps).toEqual(['boot', 'configure', 'verify', 'stop', null])
      expect(await row(id)).toMatchObject({ state: 'ready', error: null, rdpCertFingerprint: 'sha256:linux-1', machineSid: 'id-1' })
      expect(audits(f.deps, 'vdi.desktop.prepare')).toEqual([expect.objectContaining({
        resourceId: id, details: { poolId: 'p1', vmid, fingerprint: 'sha256:linux-1', machineSid: 'id-1', address: `10.42.0.${vmid - 28600}` },
      })])
      expect(f.deps.configureGuest).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ vmid, name }), expect.anything())
    })

    it('asks which system it is once in a step, and again after a restart of ProxCenter', async () => {
      await rdpPool()
      const seen: (string | undefined)[] = []
      const f = lab()
      f.deps.guestState = vi.fn(async (_p, _d, known) => { seen.push(known.system); known.system = 'linux'; return { status: 'pending' as const, detail: 'system_starting' } })
      await inStep(f, 'd1', 28601, 'configure')
      await runVdiPass(f.deps); await passAt(f, MIN)
      f.deps.memory = newReconcilerMemory()
      await passAt(f, 2 * MIN)
      expect(seen).toEqual([undefined, 'linux', undefined])
    })

    it.each([
      ['pieces that are missing', incomplete(['gnome-remote-desktop', 'dconf']), 'gnome-remote-desktop, dconf'],
      ['an agent that may run no command', incomplete(['guest-exec']), 'guest-exec'],
    ])('stops the pool on its first desktop for %s, and names them', async (_what, guestState, detail) => {
      await rdpPool({ minSize: 3 })
      const f = lab({ guestState })
      await inStep(f, 'd1', 28601, 'configure')
      await inStep(f, 'd2', 28602, 'boot')
      expect((await runVdiPass(f.deps)).cloned).toBe(0)
      expect(await states()).toEqual({ d1: 'rdp_linux_incomplete', d2: 'boot' })
      expect(await lastError()).toBe('rdp_linux_incomplete')
      expect(failures(f.deps)).toEqual([expect.objectContaining({ errorMessage: 'rdp_linux_incomplete', details: { poolId: 'p1', vmid: 28601, step: 'configure', detail } })])
      expect(f.deps.stopDesktop).toHaveBeenCalledTimes(1)
      expect(f.deps.configureGuest).not.toHaveBeenCalled()
      expect((await passAt(f, MIN)).cloned).toBe(0)
      expect(f.deps.startDesktop).not.toHaveBeenCalled()
    })

    it.each([[undefined], ['windows' as const], ['linux' as const]])('gives an agent that refuses the time of the step, when the system is %s', async (system) => {
      await rdpPool()
      const f = lab({ guestState: refusing(system) })
      await inStep(f, 'd1', 28601, 'configure')
      await upTo(f, 15 * MIN - 1)
      expect((await row('d1'))?.prepStep).toBe('configure')
      await passAt(f, 15 * MIN)
      expect(await row('d1')).toMatchObject({ state: 'error', error: 'rdp_setup_timeout' })
      expect(failures(f.deps)[0].details).toMatchObject({ detail: 'agent_refused' })
    })

    it.each([
      ['ready', {}], ['still starting', { guestState: vi.fn(async (_p: unknown, _d: unknown, k: { system?: string }) => { k.system = 'linux'; return { status: 'pending' as const, detail: 'system_starting' } }) }],
      ['without GNOME', { guestState: incomplete(['gnome-shell']) }],
    ])('has no place in a pool with a domain: %s', async (_what, over) => {
      await prismaTest.vdiDomain.create({ data: { id: 'dom1', name: 'Corp', dnsName: 'corp.test', netbiosName: 'CORP', controllers: ['dc1.corp.test'], bindUser: 'svc', bindPasswordEnc: 'x', computersOu: 'OU=VDI,DC=corp,DC=test' } })
      await rdpPool({ domainId: 'dom1' })
      const f = lab(over)
      await inStep(f, 'd1', 28601, 'configure')
      await runVdiPass(f.deps)
      expect(await row('d1')).toMatchObject({ state: 'error', error: 'rdp_not_windows' })
      expect(f.deps.configureGuest).not.toHaveBeenCalled()
      expect(await lastError()).toBe('rdp_not_windows')
    })

    it('is not verified before its restart, whose absence is said', async () => {
      await rdpPool()
      const f = lab()
      // The name was right already: nothing but the restart tells the two states apart.
      Object.assign(f.machine(28601), { name: 'vdi-sales-1' })
      await inStep(f, 'd1', 28601, 'configure')
      await runVdiPass(f.deps); await passAt(f, MIN)
      expect(await row('d1')).toMatchObject({ prepStep: 'verify', rdpCertFingerprint: null })
      f.restart()
      await passAt(f, 2 * MIN)
      expect(await row('d1')).toMatchObject({ prepStep: 'stop', rdpCertFingerprint: 'sha256:linux-1' })

      Object.assign(f.machine(28602), { name: 'vdi-sales-2' })
      await inStep(f, 'd2', 28602, 'configure', { prepStepAt: at(3 * MIN) })
      await passAt(f, 3 * MIN); await upTo(f, 8 * MIN)
      expect(await row('d2')).toMatchObject({ state: 'error', error: 'rdp_verify_failed' })
      expect(failures(f.deps)[0].details).toMatchObject({ detail: 'not_restarted' })
    })

    it('refuses two desktops with the same machine id', async () => {
      await rdpPool()
      const f = lab()
      for (const n of [1, 2]) {
        Object.assign(f.machine(28600 + n), { name: `vdi-sales-${n}`, id: 'the-same', cert: `sha256:${n}`, mark: 'before' })
        await inStep(f, `d${n}`, 28600 + n, 'verify')
      }
      await passAt(f, MIN)
      expect(await states()).toEqual({ d1: 'stop', d2: 'rdp_not_generalized' })
      expect(failures(f.deps)[0].details).toMatchObject({ machineSid: 'the-same', otherDesktopId: 'd1' })
    })

    describe('cloned from a desktop that was prepared', () => {
      /** Already restarted since it was configured, when it was another desktop: here, one of the same name. */
      const clone = (f: ReturnType<typeof lab>) => Object.assign(f.machine(28601), { name: 'vdi-sales-1', next: 'vdi-sales-1', id: 'id-of-the-source', cert: 'sha256:of-the-source', mark: 'before' })

      it('is configured before its identity is believed', async () => {
        await rdpPool()
        const f = lab()
        clone(f)
        await inStep(f, 'd1', 28601, 'configure')
        await runVdiPass(f.deps)
        expect(f.deps.configureGuest).toHaveBeenCalledTimes(1)
        f.restart()
        await passAt(f, MIN)
        expect(await row('d1')).toMatchObject({ prepStep: 'stop', rdpCertFingerprint: 'sha256:linux-1', machineSid: 'id-1' })
      })

      it('is configured again when the answer was lost and nothing was done', async () => {
        await rdpPool()
        const f = lab()
        clone(f)
        vi.mocked(f.deps.configureGuest).mockImplementationOnce(async () => ({ ok: false as const, detail: AGENT_SILENT }))
        await inStep(f, 'd1', 28601, 'configure')
        await runVdiPass(f.deps)
        expect((await row('d1'))?.prepStep).toBe('configure')
        await passAt(f, MIN)
        expect(f.deps.configureGuest).toHaveBeenCalledTimes(2)
      })

      it('is configured again when that was cut between its certificate and its end', async () => {
        await rdpPool()
        const f = lab()
        clone(f)
        vi.mocked(f.deps.configureGuest).mockImplementationOnce(async () => { Object.assign(f.machine(28601), { cert: 'sha256:half', mark: null }); return { ok: false as const, detail: AGENT_SILENT } })
        await inStep(f, 'd1', 28601, 'configure')
        await runVdiPass(f.deps); await passAt(f, MIN)
        expect(f.deps.configureGuest).toHaveBeenCalledTimes(2)
        f.restart()
        await passAt(f, 2 * MIN)
        expect(await row('d1')).toMatchObject({ prepStep: 'stop', rdpCertFingerprint: 'sha256:linux-1' })
      })

      it('is asked for its restart again when the answer was lost and it has not restarted', async () => {
        await rdpPool()
        const f = lab()
        clone(f)
        vi.mocked(f.deps.configureGuest).mockImplementationOnce(async (_p, d) => { f.configured(d); return { ok: false as const, detail: AGENT_SILENT } })
        await inStep(f, 'd1', 28601, 'configure')
        await runVdiPass(f.deps); await passAt(f, MIN)
        expect(f.deps.configureGuest).toHaveBeenCalledTimes(2)
        expect(f.machine(28601).cert).toBe('sha256:linux-1')
        expect((await row('d1'))?.prepStep).toBe('verify')
      })
    })

    it('is configured again when a command did not end in time', async () => {
      await rdpPool()
      const f = lab()
      vi.mocked(f.deps.configureGuest).mockImplementationOnce(async () => ({ ok: false as const, detail: 'certificate: TimeoutExpired 0x00000000' }))
      await inStep(f, 'd1', 28601, 'configure')
      await runVdiPass(f.deps)
      expect(await row('d1')).toMatchObject({ state: 'provisioning', prepStep: 'configure', error: null })
      await passAt(f, MIN)
      expect(f.deps.configureGuest).toHaveBeenCalledTimes(2)
      expect((await row('d1'))?.prepStep).toBe('verify')
    })

    it('ends on the limit of the step when a command never ends in time, and says which', async () => {
      await rdpPool()
      const f = lab({ configureGuest: vi.fn(async () => ({ ok: false as const, detail: 'certificate: TimeoutExpired 0x00000000' })) })
      await inStep(f, 'd1', 28601, 'configure')
      await upTo(f, 15 * MIN - 1)
      expect((await row('d1'))?.prepStep).toBe('configure')
      await passAt(f, 15 * MIN)
      expect(await row('d1')).toMatchObject({ state: 'error', error: 'rdp_setup_timeout' })
      expect(failures(f.deps)[0].details).toMatchObject({ detail: 'certificate: TimeoutExpired 0x00000000' })
    })

    it('fails at once on any other refusal of the script', async () => {
      await rdpPool()
      const f = lab({ configureGuest: vi.fn(async () => ({ ok: false as const, detail: 'certificate: exit 0x00000001' })) })
      await inStep(f, 'd1', 28601, 'configure')
      await runVdiPass(f.deps)
      expect(await row('d1')).toMatchObject({ state: 'error', error: 'rdp_configure_failed' })
    })

    it('goes on to verify when the answer was lost and it has restarted since', async () => {
      await rdpPool()
      const f = lab()
      vi.mocked(f.deps.configureGuest).mockImplementationOnce(async (_p, d) => { f.configured(d); f.restart(); return { ok: false as const, detail: AGENT_SILENT } })
      await inStep(f, 'd1', 28601, 'configure')
      await runVdiPass(f.deps); await passAt(f, MIN)
      expect(f.deps.configureGuest).toHaveBeenCalledTimes(1)
      expect((await row('d1'))?.prepStep).toBe('verify')
    })

    describe('when ProxCenter restarts after a configuration whose answer was lost', () => {
      /** The desktop gets the values it keeps, whatever ProxCenter remembers. */
      const ends = async (f: ReturnType<typeof lab>, calls: number) => {
        const { cert, id } = f.machine(28601)
        expect(f.deps.configureGuest).toHaveBeenCalledTimes(calls)
        await passAt(f, 2 * MIN)
        const kept = { rdpCertFingerprint: cert, machineSid: id }
        expect(await row('d1')).toMatchObject({ prepStep: 'stop', ...kept })
        f.deps.memory = newReconcilerMemory()
        await passAt(f, 3 * MIN); await passAt(f, 4 * MIN)
        expect(await row('d1')).toMatchObject({ state: 'ready', prepStep: null, ...kept })
        expect(f.machine(28601)).toMatchObject({ cert, id, mark: 'before' })
        expect(f.deps.configureGuest).toHaveBeenCalledTimes(calls)
        expect(audits(f.deps, 'vdi.desktop.prepare')).toHaveLength(1)
      }
      const lost = async () => {
        await rdpPool()
        const f = lab()
        vi.mocked(f.deps.configureGuest).mockImplementationOnce(async (_p, d) => { f.configured(d); return { ok: false as const, detail: AGENT_SILENT } })
        await inStep(f, 'd1', 28601, 'configure')
        await runVdiPass(f.deps)
        f.deps.memory = newReconcilerMemory()
        return f
      }

      it('before the desktop did: its restart is asked for again, and its identity stays', async () => {
        const f = await lost()
        await passAt(f, MIN)
        expect((await row('d1'))?.prepStep).toBe('verify')
        f.restart()
        expect(f.machine(28601)).toMatchObject({ cert: 'sha256:linux-1', id: 'id-1' })
        await ends(f, 2)
      })

      it('after the desktop did: it is given another identity, and that one is stored', async () => {
        const f = await lost()
        f.restart()
        await passAt(f, MIN)
        expect(await row('d1')).toMatchObject({ prepStep: 'verify', rdpCertFingerprint: null })
        f.restart()
        expect(f.machine(28601)).toMatchObject({ cert: 'sha256:linux-2', id: 'id-2' })
        await ends(f, 2)
      })
    })

    it.each([
      ['has a user', { state: 'assigned', assignedVdiUserId: 'u1' }],
      ['had one', { state: 'ready', lastSessionEndAt: OLD }],
      ['lost its VM while it had one, and has it again', { state: 'error', error: 'vm_missing', assignedVdiUserId: 'u1' }],
      ['lost its VM after it had one, and has it again', { state: 'error', error: 'vm_missing', lastSessionEndAt: OLD }],
    ])('is never configured when it %s', async (_what, { state, ...extra }) => {
      await rdpPool()
      const f = lab()
      f.guests.set(28601, { node: 'pve1', status: 'running', template: false, name: 'vdi-sales-1' })
      await desktop('d1', 28601, state, extra)
      await upTo(f, 5 * MIN)
      for (const call of [f.deps.guestState, f.deps.configureGuest, f.deps.guestIdentity]) expect(call).not.toHaveBeenCalled()
      expect((await row('d1'))?.prepStep).toBeNull()
    })

    it('is given back when its pool stops offering RDP, but not before its restart', async () => {
      await rdpPool()
      const f = lab()
      Object.assign(f.machine(28601), { name: 'vdi-sales-1' })
      await inStep(f, 'd1', 28601, 'configure')
      await runVdiPass(f.deps)
      await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { protocols: [] } })
      await passAt(f, MIN)
      expect(f.deps.shutdownDesktop).not.toHaveBeenCalled()
      f.restart()
      await passAt(f, 2 * MIN); await passAt(f, 3 * MIN)
      expect(f.deps.shutdownDesktop).toHaveBeenCalledTimes(1)
      expect(await row('d1')).toMatchObject({ state: 'ready', prepStep: null, rdpCertFingerprint: null })
    })
  })

  describe('stop', () => {
    it('fails a VM still running 5 minutes after its shutdown, and forces it off', async () => {
      await rdpPool()
      const f = setup({ desktopStopped: vi.fn(async () => false) })
      await inStep(f, 'd1', 28601, 'stop', PREPARED)
      await upTo(f, 5 * MIN - 1)
      expect((await row('d1'))?.prepStep).toBe('stop')
      await passAt(f, 5 * MIN)
      expect(await row('d1')).toMatchObject({ state: 'error', error: 'rdp_stop_timeout', prepStep: null })
      expect(f.deps.stopDesktop).toHaveBeenCalledTimes(1)
    })

    it('never makes a desktop ready without its certificate: its preparation starts over', async () => {
      // Shut down while the pool did not offer RDP, which it does again.
      await rdpPool()
      const f = setup()
      await inStep(f, 'd1', 28601, 'stop', {}, 'stopped')
      await runVdiPass(f.deps)
      expect(await row('d1')).toMatchObject({ state: 'provisioning', prepStep: 'configure' })
      expect(f.deps.startDesktop).toHaveBeenCalledTimes(1)
    })

    it('asks again for a shutdown PVE refused, and gives up after 15 minutes', async () => {
      await rdpPool()
      const f = setup({ shutdownDesktop: vi.fn(async () => { throw new Error('busy') }) })
      await inStep(f, 'd1', 28601, 'verify', PREPARED)
      await runVdiPass(f.deps)
      await upTo(f, 15 * MIN - 1)
      expect(await row('d1')).toMatchObject({ state: 'provisioning', prepStep: 'verify' })
      expect(f.deps.shutdownDesktop).toHaveBeenCalledTimes(16)
      await passAt(f, 15 * MIN)
      expect(f.deps.guestIdentity).not.toHaveBeenCalled()
      expect(await row('d1')).toMatchObject({ state: 'error', error: 'rdp_stop_timeout' })
    })
  })

  it('is in error even when the VM refuses to stop, which is tried once', async () => {
    await rdpPool()
    const f = setup({ guestState: vi.fn(async () => ({ status: 'not_windows' as const })), stopDesktop: vi.fn(async () => { throw new Error('no') }) })
    await inStep(f, 'd1', 28601, 'configure')
    await runVdiPass(f.deps); await runVdiPass(f.deps)
    expect(await row('d1')).toMatchObject({ state: 'error', error: 'rdp_not_windows' })
    expect(f.deps.stopDesktop).toHaveBeenCalledTimes(1)
  })

  describe('a deletion during the steps wins', () => {
    const deleted = async () => { await prisma().updateMany({ data: { state: 'deleting' } }) }
    const ok = { status: 'ok' as const, computerName: 'VDI-SALES-1', machineSid: 'S', certFingerprint: 'sha256:x', rdpListening: true }

    it.each([
      ['a start', 'boot', {}, { startDesktop: vi.fn(deleted) }],
      ['a failed start', 'boot', { attempts: 2 }, { startDesktop: vi.fn(async () => { await deleted(); throw new Error('no') }) }],
      ['the configuration', 'configure', {}, { configureGuest: vi.fn(async () => { await deleted(); return { ok: true as const } }) }],
      ['a failed configuration', 'configure', {}, { configureGuest: vi.fn(async () => { await deleted(); return { ok: false as const, detail: 'x' } }) }],
      ['the read of the identity', 'verify', {}, { guestIdentity: vi.fn(async () => { await deleted(); return ok }) }],
      ['a shutdown', 'verify', PREPARED, { shutdownDesktop: vi.fn(deleted) }],
      ['a stop', 'stop', PREPARED, { desktopStopped: vi.fn(async () => { await deleted(); return true }) }],
    ])('during %s', async (_what, step, extra, over) => {
      await rdpPool()
      const f = setup(over as Partial<Deps>)
      await inStep(f, 'd1', 28601, step, extra)
      await passAt(f, MIN)
      expect(await row('d1')).toMatchObject({ state: 'deleting', error: null })
      expect(f.deps.stopDesktop).not.toHaveBeenCalled()
      await passAt(f, 2 * MIN)
      expect(f.deps.destroyDesktop).toHaveBeenCalledTimes(1)
      expect(await prisma().count()).toBe(0)
    })

    it('neither starts, configures, shuts down nor forces off a VM whose desktop was deleted since the pass began', async () => {
      await rdpPool({ maxConcurrentPerNode: 4 })
      const f = setup()
      await inStep(f, 'd1', 28601, 'boot')
      await inStep(f, 'd2', 28602, 'configure')
      await inStep(f, 'd3', 28603, 'verify', PREPARED)
      await inStep(f, 'd4', 28604, 'boot', { attempts: 3 })
      f.deps.readGuests = vi.fn(async () => { await deleted(); return f.guests })
      await runVdiPass(f.deps)
      for (const call of [f.deps.startDesktop, f.deps.configureGuest, f.deps.shutdownDesktop, f.deps.stopDesktop]) expect(call).not.toHaveBeenCalled()
      expect((await prisma().findMany()).map(d => [d.state, d.error])).toEqual(Array(4).fill(['deleting', null]))
    })
  })

  describe('a lease lost in the middle of a step changes nothing', () => {
    let leader = true
    beforeEach(() => { leader = true })
    const lose = () => { leader = false }
    const ok = { status: 'ok' as const, computerName: 'VDI-SALES-1', machineSid: 'S', certFingerprint: 'sha256:x', rdpListening: true }

    it.each([
      ['configure, before Windows is touched', 'configure', {}, { guestState: vi.fn(async () => { lose(); return { status: 'ready' as const, edition: 'x', build: 1, domainJoined: false, bitlocker: false } }) }],
      ['a failed configure', 'configure', {}, { guestState: vi.fn(async () => { lose(); return { status: 'not_windows' as const } }) }],
      ['verify', 'verify', {}, { guestIdentity: vi.fn(async () => { lose(); return ok }) }],
      ['stop', 'stop', PREPARED, { desktopStopped: vi.fn(async () => { lose(); return true }) }],
    ])('in %s', async (_what, step, extra, over) => {
      await rdpPool()
      const f = setup({ acquireLease: vi.fn(async () => leader), ...(over as Partial<Deps>) })
      await inStep(f, 'd1', 28601, step, extra)
      await inStep(f, 'd2', 28602, 'boot')
      const before = await prisma().findMany({ orderBy: { id: 'asc' } })
      await passAt(f, MIN)
      expect(await prisma().findMany({ orderBy: { id: 'asc' } })).toEqual(before)
      for (const call of [f.deps.startDesktop, f.deps.configureGuest, f.deps.shutdownDesktop, f.deps.stopDesktop]) expect(call).not.toHaveBeenCalled()
      expect(f.deps.audit).not.toHaveBeenCalled()
    })
  })

  it.each([
    ['start', 'boot', {}, {}, 1],
    ['shutdown', 'verify', PREPARED, {}, 1],
    ['forced stop', 'configure', {}, { guestState: vi.fn(async () => ({ status: 'not_windows' as const })) }, 2],
  ])('a lease lost once the %s is queued leaves everything as it was, for the next leader', async (_what, step, extra, over, renewals) => {
    await rdpPool()
    let asked = 0
    const f = setup({ acquireLease: vi.fn(async () => ++asked <= renewals), ...(over as Partial<Deps>) })
    await inStep(f, 'd1', 28601, step, extra)
    const before = await row('d1')
    await passAt(f, MIN)
    expect(f.deps.acquireLease).toHaveBeenCalledTimes(renewals + 1)
    expect(await row('d1')).toEqual(before)
    for (const call of [f.deps.startDesktop, f.deps.shutdownDesktop, f.deps.stopDesktop, f.deps.audit]) expect(call).not.toHaveBeenCalled()
    f.deps.acquireLease = vi.fn(async () => true)
    await passAt(f, 2 * MIN)
    expect((await row('d1'))?.prepStep).not.toBe(step)
  })

  describe('the VM under the VMID', () => {
    const cases: [string, string, Record<string, unknown>][] = [
      ['boot', 'rdp_boot_failed', {}],
      ['configure', 'rdp_setup_timeout', {}],
      ['verify', 'rdp_verify_failed', {}],
      ['verify', 'rdp_stop_timeout', PREPARED],
      ['stop', 'rdp_stop_timeout', PREPARED],
    ]
    for (const name of [null, 'prod-db']) {
      it.each(cases)(`is ${name ? 'another one' : 'gone'}: never touched in %s, ends in %s`, async (step, code, extra) => {
        await rdpPool()
        const f = setup()
        await inStep(f, 'd1', 28601, step, extra)
        if (name) f.guests.get(28601)!.name = name
        else f.guests.delete(28601)
        await runVdiPass(f.deps); await upTo(f, 15 * MIN)
        expect(await row('d1')).toMatchObject({ state: 'error', error: code, prepStep: null })
        for (const call of [f.deps.startDesktop, f.deps.guestState, f.deps.configureGuest, f.deps.guestIdentity, f.deps.shutdownDesktop, f.deps.stopDesktop, f.deps.desktopStopped]) expect(call).not.toHaveBeenCalled()
      })
    }

    describe('in a pool that no longer offers RDP', () => {
      const dropped = () => seed({ protocols: [], minSize: 0, spareCount: 0 })
      const inSteps: [string, Record<string, unknown>][] = [['boot', {}], ['configure', {}], ['verify', {}], ['verify', PREPARED], ['stop', PREPARED]]

      for (const name of [null, 'prod-db']) {
        it.each(inSteps)(`is ${name ? 'another one' : 'gone'}: the desktop left in %s %o is never ready, but missing, until its VM is back`, async (step, extra) => {
          await dropped()
          const f = setup()
          await inStep(f, 'd1', 28601, step, extra)
          const ours = { ...f.guests.get(28601)! }
          if (name) f.guests.get(28601)!.name = name
          else f.guests.delete(28601)
          const update = vi.spyOn(prismaTest.vdiDesktop, 'updateMany')
          await runVdiPass(f.deps); await upTo(f, 18 * MIN)
          expect(update.mock.calls.filter(([a]) => a?.data.state === 'ready')).toEqual([])
          update.mockRestore()
          expect(await row('d1')).toMatchObject({ state: 'error', error: 'vm_missing', prepStep: null, prepStepAt: null })
          for (const call of [f.deps.startDesktop, f.deps.shutdownDesktop, f.deps.stopDesktop]) expect(call).not.toHaveBeenCalled()
          f.guests.set(28601, ours)
          await passAt(f, 19 * MIN)
          expect(await row('d1')).toMatchObject({ state: 'ready', error: null, ...extra })
        })
      }

      it.each(inSteps)('waits in %s %o while the inventory cannot be read, or does not list it yet', async (step, extra) => {
        await dropped()
        const f = setup({ desktopStopped: vi.fn(async () => true) })
        await inStep(f, 'd1', 28601, step, extra)
        const guest = f.guests.get(28601)!
        const { readGuests } = f.deps
        f.deps.readGuests = vi.fn(async () => null)
        await runVdiPass(f.deps)
        expect((await row('d1'))?.state).toBe('provisioning')
        f.deps.readGuests = readGuests
        f.guests.delete(28601)
        f.deps.guestOnPve = vi.fn(async () => ({ node: 'pve1', name: 'vdi-sales-1' }))
        await upTo(f, 14 * MIN)
        expect((await row('d1'))?.state).toBe('provisioning')
        expect(f.deps.startDesktop).not.toHaveBeenCalled()
        f.guests.set(28601, guest)
        await upTo(f, 19 * MIN)
        expect(await row('d1')).toMatchObject({ state: 'ready', error: null })
      })

      it('says nothing when Proxmox does not: the desktop waits', async () => {
        await dropped()
        const f = setup({ guestOnPve: vi.fn(async () => { throw new Error('connect ECONNREFUSED') }) })
        for (const n of [1, 2]) { await inStep(f, `d${n}`, 28600 + n, 'boot'); f.guests.delete(28600 + n) }
        await runVdiPass(f.deps)
        expect(await states()).toEqual({ d1: 'boot', d2: 'boot' })
        // Not asked once per desktop: it would hold the pass back.
        expect(f.deps.guestOnPve).toHaveBeenCalledTimes(1)
        expect(f.deps.startDesktop).not.toHaveBeenCalled()
      })
    })

    describe('is on Proxmox, but never in the inventory', () => {
      const unlisted = async (step: string, extra: Record<string, unknown>) => {
        const f = setup({ desktopStopped: vi.fn(async () => true), guestOnPve: vi.fn(async (_p, vmid: number) => ({ node: 'pve1', name: `vdi-sales-${vmid - 28600}` })) })
        await inStep(f, 'd1', 28601, step, extra, 'stopped')
        const guest = f.guests.get(28601)!
        f.guests.delete(28601)
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
        const said = () => warn.mock.calls.filter(([m]) => String(m).includes('desktop d1') && String(m).includes('vm_missing')).length
        return { f, said, back: () => f.guests.set(28601, guest) }
      }
      const offer = (protocols: string[]) => prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { protocols, desktopNetworks: ['10.42.0.0/24'] } })
      const READY = { state: 'ready', prepStep: null, error: null }
      const AGAIN = { state: 'provisioning', prepStep: 'configure', error: null, rdpCertFingerprint: null }
      const cases: [string, string[], string, Record<string, unknown>, string[], Record<string, unknown>][] = [
        ['prepared, in a pool that offers RDP: prepared', ['rdp'], 'stop', PREPARED, ['rdp'], { ...READY, ...PREPARED }],
        ['prepared, in a pool that dropped it: prepared', [], 'stop', PREPARED, [], { ...READY, ...PREPARED }],
        ['not prepared, in a pool that dropped it: ready without', [], 'stop', {}, [], { ...READY, rdpCertFingerprint: null }],
        ['not prepared, in a pool that dropped it and offers it again: a new preparation', [], 'stop', {}, ['rdp'], AGAIN],
        ['not booted, in a pool that dropped it: ready without', [], 'boot', {}, [], { ...READY, rdpCertFingerprint: null }],
      ]
      it.each(cases)('ends as missing at 15 min, said once, and comes back with its VM. %s', async (_what, protocols, step, extra, later, end) => {
        await rdpPool(); await offer(protocols)
        const { f, said, back } = await unlisted(step, extra)
        await runVdiPass(f.deps); await upTo(f, 15 * MIN - 1)
        expect(await row('d1')).toMatchObject({ state: 'provisioning', prepStep: step })
        expect(said()).toBe(0)
        await passAt(f, 15 * MIN)
        expect(await row('d1')).toMatchObject({ state: 'error', error: 'vm_missing', prepStep: null, prepStepAt: null, ...extra })
        await offer(later)
        await upTo(f, 18 * MIN)
        expect(await row('d1')).toMatchObject({ state: 'error', error: 'vm_missing' })
        expect(said()).toBe(1)
        expect(f.deps.startDesktop).not.toHaveBeenCalled()
        back()
        await passAt(f, 19 * MIN)
        expect(await row('d1')).toMatchObject(end)
      })

      it('gives its slot back: the next desktop is prepared, and the pool is not held', async () => {
        await rdpPool({ maxConcurrentPerNode: 1 })
        const { f } = await unlisted('stop', PREPARED)
        await inStep(f, 'd2', 28602, 'boot')
        await runVdiPass(f.deps); await upTo(f, 15 * MIN - 1)
        expect(await states()).toEqual({ d1: 'stop', d2: 'boot' })
        await passAt(f, 15 * MIN)
        expect(await states()).toEqual({ d1: 'vm_missing', d2: 'configure' })
        expect(await lastError()).toBeNull()
      })

      it('is not judged on the time that went by without a pass', async () => {
        await rdpPool()
        const { f, back } = await unlisted('stop', PREPARED)
        await passAt(f, 60 * MIN); await passAt(f, 61 * MIN)
        expect(await row('d1')).toMatchObject({ state: 'provisioning', prepStep: 'stop' })
        back()
        await passAt(f, 62 * MIN)
        expect(await row('d1')).toMatchObject({ ...READY, ...PREPARED })
      })
    })

    describe('changed hands, and the inventory still has the old name', () => {
      const foreign = async () => ({ node: 'pve1', name: 'prod-db' })
      const touching = (f: Fakes) => [f.deps.startDesktop, f.deps.guestState, f.deps.configureGuest, f.deps.guestIdentity, f.deps.desktopAddress, f.deps.shutdownDesktop, f.deps.stopDesktop, f.deps.desktopStopped, f.deps.destroyDesktop]

      it.each(cases)('is never touched in %s, ends in %s', async (step, code, extra) => {
        await rdpPool()
        const f = setup({ guestOnPve: vi.fn(foreign) })
        await inStep(f, 'd1', 28601, step, extra)
        await runVdiPass(f.deps); await upTo(f, 15 * MIN)
        expect(await row('d1')).toMatchObject({ state: 'error', error: code, prepStep: null })
        for (const call of touching(f)) expect(call).not.toHaveBeenCalled()
      })

      it('during the questions: it is neither configured nor stopped', async () => {
        await rdpPool({ maxConcurrentPerNode: 4 })
        const f = setup()
        const { guestState } = f.deps
        const { guestOnPve } = f.deps
        const taken = new Set<number>()
        f.deps.guestOnPve = vi.fn(async (...a: Parameters<typeof guestOnPve>) => (taken.has(a[1]) ? foreign() : guestOnPve(...a)))
        f.deps.guestState = vi.fn(async (p, d, k) => { taken.add(d.vmid); return d.vmid === 28602 ? { status: 'not_windows' as const } : guestState(p, d, k) })
        await inStep(f, 'd1', 28601, 'configure')
        await inStep(f, 'd2', 28602, 'configure')
        await runVdiPass(f.deps)
        expect(f.deps.configureGuest).not.toHaveBeenCalled()
        expect(f.deps.stopDesktop).not.toHaveBeenCalled()
        expect(await states()).toEqual({ d1: 'configure', d2: 'rdp_not_windows' })
      })

      it.each([
        ['start', 'boot', {}, 'configure'], ['shutdown', 'verify', PREPARED, 'stop'],
      ])('without an answer of Proxmox there is no %s, and the next pass tries again', async (_what, step, extra, next) => {
        await rdpPool()
        const f = setup()
        const { guestOnPve } = f.deps
        f.deps.guestOnPve = down()
        await inStep(f, 'd1', 28601, step, extra)
        await runVdiPass(f.deps)
        for (const call of touching(f)) expect(call).not.toHaveBeenCalled()
        expect(await row('d1')).toMatchObject({ state: 'provisioning', prepStep: step, attempts: 0 })
        f.deps.guestOnPve = guestOnPve
        await passAt(f, 30_000)
        expect((await row('d1'))?.prepStep).toBe(next)
      })

      it('nor a stop: the failure is found again, and the VM stopped, once Proxmox answers', async () => {
        await rdpPool()
        const f = setup()
        const { guestOnPve } = f.deps
        const silent = down()
        f.deps.guestOnPve = guestOnPve
        f.deps.guestState = vi.fn(async () => { f.deps.guestOnPve = silent; return { status: 'not_windows' as const } })
        await inStep(f, 'd1', 28601, 'configure')
        await runVdiPass(f.deps)
        expect(f.deps.stopDesktop).not.toHaveBeenCalled()
        expect(await row('d1')).toMatchObject({ state: 'provisioning', prepStep: 'configure', error: null })
        f.deps.guestOnPve = guestOnPve
        f.deps.guestState = vi.fn(async () => ({ status: 'not_windows' as const }))
        await passAt(f, 30_000)
        expect(f.deps.stopDesktop).toHaveBeenCalledTimes(1)
        expect(await row('d1')).toMatchObject({ state: 'error', error: 'rdp_not_windows' })
      })

      it('is started where Proxmox has it, not where the inventory had it', async () => {
        await rdpPool()
        const f = setup({ guestOnPve: vi.fn(async () => ({ node: 'pve2', name: 'vdi-sales-1' })) })
        await inStep(f, 'd1', 28601, 'boot')
        await runVdiPass(f.deps)
        expect(f.deps.startDesktop).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ vmid: 28601, node: 'pve2' }))
      })
    })

    it('has become another one since it stopped: the desktop is missing, not ready', async () => {
      await rdpPool()
      const f = setup()
      await inStep(f, 'd1', 28601, 'stop', PREPARED, 'stopped')
      f.deps.desktopStopped = vi.fn(async () => { f.guests.get(28601)!.name = 'prod-db'; return true })
      await runVdiPass(f.deps)
      expect(await row('d1')).toMatchObject({ state: 'error', error: 'vm_missing' })
    })

    it('is found on Proxmox while the inventory cache does not list it yet, and followed to its node', async () => {
      await rdpPool()
      const f = setup({ guestOnPve: vi.fn(async () => ({ node: 'pve2', name: 'vdi-sales-1' })) })
      await inStep(f, 'd1', 28601, 'configure')
      f.guests.delete(28601)
      await runVdiPass(f.deps)
      expect(f.deps.configureGuest).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ vmid: 28601, node: 'pve2' }), expect.anything())
    })
  })

  describe('a question that got no answer', () => {
    const cases: [string, string, string, Record<string, unknown>, Partial<Deps>, boolean][] = [
      ['the state of Windows', 'configure', 'rdp_setup_timeout', {}, { guestState: down() }, true],
      ['the identity', 'verify', 'rdp_verify_failed', {}, { guestIdentity: down() }, true],
      ['the status', 'stop', 'rdp_stop_timeout', PREPARED, { desktopStopped: down() }, true],
      ['where the VM is', 'verify', 'rdp_verify_failed', {}, { guestOnPve: down() }, false],
      ['where the VM is, before the shutdown', 'verify', 'rdp_stop_timeout', PREPARED, { guestOnPve: down() }, false],
    ]
    it.each(cases)('about %s fails nothing at 5 minutes, only at 15', async (_what, step, code, extra, over, cached) => {
      await rdpPool()
      const f = setup(over)
      await inStep(f, 'd1', 28601, step, extra)
      if (!cached) f.guests.delete(28601)
      for (const t of [5 * MIN, 15 * MIN - 1]) {
        await upTo(f, t)
        expect(await row('d1')).toMatchObject({ state: 'provisioning', prepStep: step, error: null })
      }
      await passAt(f, 15 * MIN)
      expect(await row('d1')).toMatchObject({ state: 'error', error: code, prepStep: null })
    })

    it('does not count as a failed start', async () => {
      await rdpPool()
      const f = setup({ guestOnPve: down() })
      await inStep(f, 'd1', 28601, 'boot')
      f.guests.delete(28601)
      for (let i = 0; i < 4; i++) await runVdiPass(f.deps)
      expect(await row('d1')).toMatchObject({ state: 'provisioning', prepStep: 'boot', attempts: 0 })
    })

    it('because the inventory cannot be read fails nobody: they are asked first once it can', async () => {
      await rdpPool({ maxConcurrentPerNode: 4 })
      const f = setup({ guestState: pending(), desktopStopped: vi.fn(async () => false), shutdownDesktop: down() })
      const { readGuests } = f.deps
      await inStep(f, 'd1', 28601, 'configure')
      await inStep(f, 'd2', 28602, 'stop', PREPARED)
      await inStep(f, 'd3', 28603, 'verify', PREPARED)
      const steps = { d1: 'configure', d2: 'stop', d3: 'verify' }
      f.deps.readGuests = vi.fn(async () => null)
      await runVdiPass(f.deps); await upTo(f, 30 * MIN)
      expect(f.deps.guestState).not.toHaveBeenCalled()
      expect(await states()).toEqual(steps)
      f.deps.readGuests = readGuests
      await passAt(f, 30.5 * MIN); await passAt(f, 31 * MIN)
      expect(await states()).toEqual(steps)
      await passAt(f, 31.5 * MIN)
      expect(await states()).toEqual({ d1: 'rdp_setup_timeout', d2: 'rdp_stop_timeout', d3: 'rdp_stop_timeout' })
    })
  })

  describe('after a gap', () => {
    const silent = { status: 'pending' as const }

    it('forgives a first answer lost: ProxCenter was down past the limit', async () => {
      await rdpPool()
      const f = setup()
      const read = f.deps.guestIdentity
      f.deps.guestIdentity = vi.fn(read).mockImplementationOnce(async () => silent)
      await inStep(f, 'd1', 28601, 'verify', { prepStepAt: OLD })
      await runVdiPass(f.deps)
      expect(await row('d1')).toMatchObject({ state: 'provisioning', prepStep: 'verify', error: null })
      await passAt(f, 30_000)
      expect(await row('d1')).toMatchObject({ state: 'provisioning', prepStep: 'stop' })
      expect(f.deps.stopDesktop).not.toHaveBeenCalled()
    })

    it('forgives it too when the process never stopped, but its queue was long', async () => {
      await rdpPool()
      let answers = false
      const f = setup()
      const read = f.deps.guestIdentity
      f.deps.guestIdentity = vi.fn(async (p, d, k) => (answers ? read(p, d, k) : silent))
      await inStep(f, 'd1', 28601, 'verify')
      await upTo(f, 4 * MIN)
      await passAt(f, 20 * MIN)
      expect((await row('d1'))?.prepStep).toBe('verify')
      answers = true
      await passAt(f, 20.5 * MIN)
      expect((await row('d1'))?.prepStep).toBe('stop')
    })

    it('forgives a shutdown refused once', async () => {
      await rdpPool()
      const f = setup()
      f.deps.shutdownDesktop = vi.fn(f.deps.shutdownDesktop).mockImplementationOnce(async () => { throw new Error('busy') })
      await inStep(f, 'd1', 28601, 'verify', { prepStepAt: OLD, ...PREPARED })
      await runVdiPass(f.deps)
      expect((await row('d1'))?.prepStep).toBe('verify')
      await passAt(f, 30_000)
      expect((await row('d1'))?.prepStep).toBe('stop')
    })

    it('still ends a desktop that never answers, even when every pass comes after a gap', async () => {
      await rdpPool()
      const f = setup({ guestIdentity: pending() })
      await inStep(f, 'd1', 28601, 'verify')
      let passes = 0
      while ((await row('d1'))?.state === 'provisioning' && passes < 20) await passAt(f, ++passes * 10 * MIN)
      expect(await row('d1')).toMatchObject({ state: 'error', error: 'rdp_verify_failed' })
      expect(passes).toBeLessThanOrEqual(6)
    })
  })

  describe('a guest slower than a pass waits', () => {
    /** A pass on fake timers: once `asked`, it still waits 14.999 s later, and goes on at 15 s. */
    const cutPass = async (f: Fakes, asked: () => boolean) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        let done = false
        const pass = runVdiPass(f.deps).then(r => { done = true; return r })
        while (!asked()) await new Promise(r => setImmediate(r))
        await vi.advanceTimersByTimeAsync(14_999)
        expect(done).toBe(false)
        await vi.advanceTimersByTimeAsync(1)
        while (!done) { await new Promise(r => setImmediate(r)); await vi.advanceTimersByTimeAsync(100) }
        return await pass
      } finally {
        vi.useRealTimers()
      }
    }

    it('is never asked a second question beside the first, whose answer the next pass takes', async () => {
      await rdpPool()
      const f = setup()
      let answer = (_: { ok: true }) => {}
      f.deps.configureGuest = vi.fn(() => new Promise<{ ok: true }>(resolve => { answer = resolve }))
      const calls = () => [f.deps.guestState, f.deps.guestIdentity, f.deps.configureGuest].map(c => vi.mocked(c).mock.calls.length)
      await inStep(f, 'd1', 28601, 'configure')
      await cutPass(f, () => calls()[2] === 1)
      expect(await row('d1')).toMatchObject({ state: 'provisioning', prepStep: 'configure' })
      // Still running: the next pass waits for it, and asks nothing.
      await cutPass(f, () => vi.mocked(f.deps.readGuests).mock.calls.length === 2)
      expect(calls()).toEqual([1, 1, 1])
      answer({ ok: true })
      await passAt(f, MIN)
      expect(calls()).toEqual([1, 1, 1])
      expect(await row('d1')).toMatchObject({ prepStep: 'verify', prepStepAt: at(MIN) })
    })

    it('is not judged while its answer is awaited, even past the limit, but does not wait for ever', async () => {
      await rdpPool()
      const f = setup()
      const answers: ((r: { ok: true }) => void)[] = []
      f.deps.configureGuest = vi.fn(() => new Promise<{ ok: true }>(resolve => { answers.push(resolve) }))
      await inStep(f, 'd1', 28601, 'configure')
      await inStep(f, 'd2', 28602, 'configure')
      const next = async (ms: number) => {
        clock.t = at(ms)
        const seen = vi.mocked(f.deps.readGuests).mock.calls.length
        await cutPass(f, () => vi.mocked(f.deps.readGuests).mock.calls.length > seen && answers.length === 2)
      }
      for (const t of [14.5, 15, 15.5, 16, 16.5, 17]) await next(t * MIN)
      expect(await states()).toEqual({ d1: 'configure', d2: 'configure' })
      expect(f.deps.stopDesktop).not.toHaveBeenCalled()
      const first = vi.mocked(f.deps.configureGuest).mock.calls[0][1].vmid === 28601 ? 0 : 1
      answers[first]({ ok: true })
      await next(17.5 * MIN)
      expect(await states()).toEqual({ d1: 'verify', d2: 'configure' })
      await next(23 * MIN)
      expect(await row('d2')).toMatchObject({ state: 'error', error: 'rdp_setup_timeout' })
    }, 20_000)

    it('holds back neither the others nor the lost sessions, closed before', async () => {
      await rdpPool()
      const f = setup()
      const ready = f.deps.guestState
      f.deps.guestState = vi.fn((p, d, k) => (d.vmid === 28601 ? new Promise<never>(() => {}) : ready(p, d, k)))
      await inStep(f, 'd1', 28601, 'configure')
      await inStep(f, 'd2', 28602, 'configure')
      f.guests.set(28604, { node: 'pve1', status: 'running', template: false, name: 'vdi-sales-4' })
      await desktop('d4', 28604, 'in_use', { assignedVdiUserId: 'u1' })
      await prismaTest.vdiSession.create({ data: { id: 's1', desktopId: 'd4', vdiUserId: 'u1', protocol: 'rdp', startedAt: OLD, lastSeenAt: OLD } })
      const r = await cutPass(f, () => vi.mocked(f.deps.configureGuest).mock.calls.length === 1)
      expect(r.closedLost).toBe(1)
      expect(await states()).toMatchObject({ d1: 'configure', d2: 'verify' })
    })
  })

  describe('the name of a new desktop', () => {
    const names = async () => (await prisma().findMany({ orderBy: { vmid: 'asc' } })).map(d => d.name)

    it('takes the lowest free number, not one of a VM of the cluster nor of another pool', async () => {
      await rdpPool({ minSize: 5, maxSize: 9, maxConcurrentPerNode: 1 })
      const f = setup()
      f.guests.set(28602, { node: 'pve1', status: 'running', template: false, name: 'vdi-sales-2' })
      await desktop('d2', 28602, 'ready', PREPARED)
      f.guests.set(28699, { node: 'pve3', status: 'running', template: false, name: 'VDI-Sales-3' })
      await prismaTest.vdiPool.create({ data: { id: 'p2', tenantId: 'default', connectionId: 'c1', name: 'other', templateVmid: 28600, templateNode: 'pve1', namePattern: 'x-{n}', minSize: 0, maxSize: 1, spareCount: 0, enabled: false } })
      await desktop('o4', 28650, 'ready', { poolId: 'p2', name: 'vdi-sales-4' })
      await runVdiPass(f.deps)
      expect((await names()).filter(n => !['vdi-sales-2', 'vdi-sales-4'].includes(n)).sort()).toEqual(['vdi-sales-1', 'vdi-sales-5', 'vdi-sales-6', 'vdi-sales-7'])
    })

    it("takes none of the domain's other pools, on whatever connection, in the same pass too", async () => {
      const domain = (id: string) => prismaTest.vdiDomain.create({ data: { id, name: id, dnsName: `${id}.example`, netbiosName: 'X', controllers: ['dc1.x.example'], bindUser: 'svc', bindPasswordEnc: 'x', computersOu: 'OU=VDI' } })
      await Promise.all([
        domain('dom1'), domain('dom2'),
        prismaTest.$transaction([
          prismaTest.connection.create({ data: { id: 'c2', name: 'PVE2', type: 'pve', baseUrl: 'https://pve2:8006', apiTokenEnc: 'x' } }),
          prismaTest.providerConnection.create({ data: { connectionId: 'c2' } }),
        ]),
      ])
      await rdpPool({ domainId: 'dom1', minSize: 2, maxSize: 9, maxConcurrentPerNode: 9 })
      const here = await prismaTest.vdiPool.findFirstOrThrow({ where: { id: 'p1' } })
      const elsewhere = (id: string, domainId: string | null) => prismaTest.vdiPool.create({ data: { ...(here as any), id, name: id, connectionId: 'c2', domainId } })
      await elsewhere('p2', 'dom1')
      await elsewhere('p3', 'dom2')
      await desktop('o1', 28650, 'deleting', { poolId: 'p2', name: 'VDI-sales-1' })
      const f = setup()
      await runVdiPass(f.deps)
      const of = async (poolId: string) => (await prisma().findMany({ where: { poolId, state: { not: 'deleting' } } })).map(d => d.name)
      const inDom1 = [...await of('p1'), ...await of('p2')]
      expect(inDom1.sort()).toEqual(['vdi-sales-2', 'vdi-sales-3', 'vdi-sales-4', 'vdi-sales-5'])
      // Another domain, with names of its own: only its cluster counts.
      expect(await of('p3')).toHaveLength(2)
      // Other files read the connections too.
      await prismaTest.vdiPool.deleteMany({ where: { connectionId: 'c2' } })
      await prismaTest.connection.delete({ where: { id: 'c2' } })
      await prismaTest.vdiPool.deleteMany({})
      await prismaTest.vdiDomain.deleteMany({})
    })

    it('is never longer than 15 characters: such a desktop is not cloned', async () => {
      // 99 is the last number that fits.
      await rdpPool({ namePattern: 'vdi-marketing{n}', minSize: 3, maxSize: 20 })
      const f = setup()
      for (let n = 1; n <= 97; n++) if (n !== 5) f.guests.set(30000 + n, { node: 'pve1', status: 'running', template: false, name: `vdi-marketing${n}` })
      await runVdiPass(f.deps)
      expect(await names()).toEqual(['vdi-marketing5', 'vdi-marketing98', 'vdi-marketing99'])
      await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { minSize: 4 } })
      await runVdiPass(f.deps)
      expect(await names()).toHaveLength(3)
      expect(await lastError()).toBe('rdp_name_pattern')
    })

    it('waits for the numbers of the desktops being deleted, without an error', async () => {
      await rdpPool({ namePattern: 'vdi-marketing-{n}', minSize: 1, maxSize: 9 })
      const f = setup({ destroyDesktop: vi.fn(async () => { throw new Error('busy') }) })
      for (let n = 1; n <= 9; n++) {
        f.guests.set(28600 + n, { node: 'pve1', status: 'stopped', template: false, name: `vdi-marketing-${n}` })
        await desktop(`d${n}`, 28600 + n, 'deleting', { name: `vdi-marketing-${n}` })
      }
      await runVdiPass(f.deps)
      expect(f.deps.cloneDesktop).not.toHaveBeenCalled()
      expect(await lastError()).toBeNull()
    })
  })
})
