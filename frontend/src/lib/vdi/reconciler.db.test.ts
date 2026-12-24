/**
 * roadmap#285: one pass of the VDI reconciler. Rows are real (test schema),
 * PVE and the inventory cache are fakes: the pass must read state from the
 * inventory only, clone through the capped queue, stop on a refusal instead
 * of retrying it every pass, and close the sessions ws-proxy stopped reporting.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, truncate } from '@/__tests__/setup/prisma-test'

vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest }))

const { runVdiPass, VdiRefusal, newReconcilerMemory } = await import('./reconciler')
type Deps = Parameters<typeof runVdiPass>[0]

const NOW = new Date('2026-12-03T10:00:00Z')
const OLD = new Date('2026-12-03T09:00:00Z')

function fakes(over: Partial<Deps> = {}) {
  const live = { n: 0, peak: 0 }
  const guests = new Map<number, { node: string; status: string; template: boolean; name?: string }>([[28600, { node: 'pve1', status: 'stopped', template: true, name: 'tpl' }]])
  let next = 28610
  const power = (vmid: number, status: string) => { const g = guests.get(vmid); if (g) g.status = status }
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
    // A guest whose agent answers at once, with a key of its own, and that stops when asked.
    startDesktop: vi.fn(async (_p, d) => power(d.vmid, 'running')),
    readHostKey: vi.fn(async (_p, d) => ({ status: 'ok' as const, fingerprint: `SHA256:key-${d.vmid}` })),
    shutdownDesktop: vi.fn(async (_p, d) => power(d.vmid, 'stopped')),
    stopDesktop: vi.fn(async (_p, d) => power(d.vmid, 'stopped')),
    desktopStopped: vi.fn(async (_p, d) => guests.get(d.vmid)?.status === 'stopped'),
    audit: vi.fn(async () => 'a'),
    now: () => NOW,
    queue: { retries: 0, backoffMs: [0] },
    memory: newReconcilerMemory(),
    ...over,
  }
  return { deps, live, guests }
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

beforeEach(async () => {
  await truncate(['vdi_sessions', 'vdi_entitlements', 'vdi_desktops', 'vdi_pools', 'vdi_users', 'vdi_realms'])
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

  it('tops the pool up to max(min, assigned + spare) with linked clones named after the pattern', async () => {
    await seed()
    const { deps, guests } = fakes()
    guests.set(28601, { node: 'pve1', status: 'running', template: false, name: 'vdi-sales-1' })
    await desktop('d1', 28601, 'assigned', { assignedVdiUserId: 'u1' })
    const r = await runVdiPass(deps)
    expect(r.cloned).toBe(2)
    const rows = await prismaTest.vdiDesktop.findMany({ where: { poolId: 'p1' }, orderBy: { vmid: 'asc' } })
    expect(rows.map(d => [d.state, d.name])).toEqual([['assigned', 'vdi-sales-1'], ['ready', 'vdi-sales-2'], ['ready', 'vdi-sales-3']])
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
    await seed({ deletingAt: OLD, enabled: false, protocols: ['ssh'], desktopNetworks: ['10.42.0.0/24'] })
    const { deps, guests } = fakes()
    guests.set(28601, { node: 'pve1', status: 'stopped', template: false, name: 'vdi-sales-1' })
    // Written by a clone that ended after the deletion.
    await desktop('d1', 28601, state, { updatedAt: NOW, ...(state === 'provisioning' ? { hostKeyStep: 'boot', hostKeyStepAt: NOW } : {}) })
    await runVdiPass(deps)
    expect(deps.destroyDesktop).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ vmid: 28601 }))
    expect(deps.startDesktop).not.toHaveBeenCalled()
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
    expect(await prismaTest.vdiDesktop.count({ where: { state: 'ready' } })).toBe(3)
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

  it('closes a session ws-proxy stopped reporting and gives the desktop back to its user', async () => {
    await seed({ minSize: 1, spareCount: 0 })
    const { deps, guests } = fakes()
    guests.set(28601, { node: 'pve1', status: 'running', template: false, name: 'vdi-sales-1' })
    await desktop('d1', 28601, 'in_use', { assignedVdiUserId: 'u1' })
    await prismaTest.vdiSession.create({ data: { id: 's1', desktopId: 'd1', vdiUserId: 'u1', protocol: 'novnc', startedAt: OLD, lastSeenAt: OLD } })
    await prismaTest.vdiSession.create({ data: { id: 's2', desktopId: 'd1', vdiUserId: 'u1', protocol: 'spice', startedAt: NOW, lastSeenAt: NOW } })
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

  it('ends an ssh session 91 s without heartbeat as lost and frees its desktop, but keeps a novnc one of that age', async () => {
    await seed({ minSize: 2, spareCount: 0 })
    const { deps, guests } = fakes()
    guests.set(28601, { node: 'pve1', status: 'running', template: false, name: 'vdi-sales-1' })
    guests.set(28602, { node: 'pve1', status: 'running', template: false, name: 'vdi-sales-2' })
    await desktop('d1', 28601, 'in_use', { assignedVdiUserId: 'u1' })
    await desktop('d2', 28602, 'in_use', { assignedVdiUserId: 'u1' })
    const stale = new Date(NOW.getTime() - 91_000)
    const fresh = new Date(NOW.getTime() - 89_000)
    await prismaTest.vdiSession.create({ data: { id: 's-ssh', desktopId: 'd1', vdiUserId: 'u1', protocol: 'ssh', startedAt: OLD, lastSeenAt: stale } })
    await prismaTest.vdiSession.create({ data: { id: 's-novnc', desktopId: 'd2', vdiUserId: 'u1', protocol: 'novnc', startedAt: OLD, lastSeenAt: stale } })
    const r = await runVdiPass(deps)
    expect(r.closedLost).toBe(1)
    expect(await prismaTest.vdiSession.findUnique({ where: { id: 's-ssh' } })).toMatchObject({ closeReason: 'lost', endedAt: NOW })
    expect(await prismaTest.vdiDesktop.findUnique({ where: { id: 'd1' } })).toMatchObject({ state: 'assigned' })
    expect(await prismaTest.vdiSession.findUnique({ where: { id: 's-novnc' } })).toMatchObject({ endedAt: null })
    expect((await prismaTest.vdiDesktop.findUnique({ where: { id: 'd2' } }))?.state).toBe('in_use')
    // An rdp session follows the same rule, and a heartbeat 89 s old keeps an ssh one.
    await prismaTest.vdiSession.update({ where: { id: 's-novnc' }, data: { protocol: 'rdp' } })
    await prismaTest.vdiSession.create({ data: { id: 's-ssh2', desktopId: 'd1', vdiUserId: 'u1', protocol: 'ssh', startedAt: OLD, lastSeenAt: fresh } })
    await runVdiPass(deps)
    expect(await prismaTest.vdiSession.findUnique({ where: { id: 's-novnc' } })).toMatchObject({ closeReason: 'lost' })
    expect(await prismaTest.vdiSession.findUnique({ where: { id: 's-ssh2' } })).toMatchObject({ endedAt: null })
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
      expect(deps.guestOnPve).toHaveBeenCalledWith(expect.objectContaining({ id: 'p1' }), 28601)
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

    it('does not ask Proxmox when the cache already lists the desktop', async () => {
      const { deps, guests } = await setup(null)
      guests.set(28601, vm)
      await runVdiPass(deps)
      expect(deps.guestOnPve).not.toHaveBeenCalled()
      expect(deps.destroyDesktop).toHaveBeenCalledTimes(1)
    })
  })
})

describe('SSH host key read before the first user', () => {
  const MIN = 60_000
  const clock = { t: NOW }
  const at = (ms: number) => new Date(NOW.getTime() + ms)
  beforeEach(() => { clock.t = NOW })

  /** An SSH pool that wants nothing more than the desktops the test seeds. */
  const sshPool = (pool: Record<string, unknown> = {}) => seed({ protocols: ['novnc', 'ssh'], desktopNetworks: ['10.42.0.0/24'], minSize: 0, spareCount: 0, ...pool })
  const setup = (over: Partial<Deps> = {}) => fakes({ now: () => clock.t, ...over })
  type Fakes = ReturnType<typeof fakes>
  /** A desktop the reconciler left in `step`, with its VM. */
  const inStep = (f: Fakes, id: string, vmid: number, step: string | null, extra: Record<string, unknown> = {}, status = step === 'boot' ? 'stopped' : 'running') => {
    f.guests.set(vmid, { node: 'pve1', status, template: false, name: `vdi-sales-${vmid - 28600}` })
    return desktop(id, vmid, 'provisioning', { hostKeyStep: step, hostKeyStepAt: step ? NOW : null, ...extra })
  }
  const row = (id: string) => prisma().findUnique({ where: { id } })
  const lastError = async () => (await prismaTest.vdiPool.findUnique({ where: { id: 'p1' } }))?.lastError
  const pending = () => vi.fn(async () => ({ status: 'pending' as const }))
  const audits = (deps: Deps, action: string) => vi.mocked(deps.audit).mock.calls.map(c => c[0]).filter(e => e.action === action)

  it('takes a new desktop from clone to ready one step per pass, and only with its key', async () => {
    await sshPool({ minSize: 1 })
    const { deps, guests } = setup()
    expect((await runVdiPass(deps)).cloned).toBe(1)
    const d = (await prisma().findFirstOrThrow())
    expect(d).toMatchObject({ state: 'provisioning', hostKeyStep: 'boot', hostKeyStepAt: NOW, sshHostKey: null })
    expect(deps.startDesktop).not.toHaveBeenCalled()

    clock.t = at(30_000)
    await runVdiPass(deps)
    expect(deps.startDesktop).toHaveBeenCalledWith(expect.objectContaining({ id: 'p1' }), expect.objectContaining({ vmid: d.vmid, node: 'pve1', name: d.name }))
    expect(await row(d.id)).toMatchObject({ state: 'provisioning', hostKeyStep: 'read', hostKeyStepAt: at(30_000), sshHostKey: null })
    expect(deps.readHostKey).not.toHaveBeenCalled()

    clock.t = at(MIN)
    await runVdiPass(deps)
    expect(await row(d.id)).toMatchObject({ state: 'provisioning', hostKeyStep: 'stop', hostKeyStepAt: at(MIN), sshHostKey: `SHA256:key-${d.vmid}`, sshHostKeySource: 'provisioning' })
    expect(deps.shutdownDesktop).toHaveBeenCalledTimes(1)
    const pins = audits(deps, 'vdi.desktop.host_key_pin')
    expect(pins).toHaveLength(1)
    expect(pins[0]).toMatchObject({ category: 'vdi', tenantId: 'default', resourceId: d.id, resourceName: d.name, details: { poolId: 'p1', fingerprint: `SHA256:key-${d.vmid}`, source: 'provisioning' } })

    clock.t = at(90_000)
    await runVdiPass(deps)
    expect(await row(d.id)).toMatchObject({ state: 'ready', hostKeyStep: null, hostKeyStepAt: null, attempts: 0, error: null, sshHostKey: `SHA256:key-${d.vmid}` })
    expect(guests.get(d.vmid)?.status).toBe('stopped')
    expect(deps.stopDesktop).not.toHaveBeenCalled()

    // Then nothing more: it is ready, and its key is known.
    await runVdiPass(deps)
    expect(deps.startDesktop).toHaveBeenCalledTimes(1)
    expect((await row(d.id))?.state).toBe('ready')
  })

  it('never boots a desktop of a pool without SSH', async () => {
    await seed({ minSize: 1, spareCount: 0 })
    const { deps } = setup()
    await runVdiPass(deps); await runVdiPass(deps)
    expect(await prisma().findFirst()).toMatchObject({ state: 'ready', hostKeyStep: null, sshHostKey: null })
    expect(deps.startDesktop).not.toHaveBeenCalled()
  })

  describe('a ready desktop without a key, in a pool that gained SSH', () => {
    const ready = async (f: Fakes, extra: Record<string, unknown> = {}) => {
      f.guests.set(28601, { node: 'pve1', status: 'stopped', template: false, name: 'vdi-sales-1' })
      await desktop('d1', 28601, 'ready', extra)
    }

    it('goes back to the key read when nobody ever had it', async () => {
      await sshPool()
      const f = setup()
      await ready(f, { attempts: 2 })
      await runVdiPass(f.deps)
      expect(await row('d1')).toMatchObject({ state: 'provisioning', sshHostKey: null, attempts: 0 })
      expect((await row('d1'))?.hostKeyStep).not.toBeNull()
    })

    it('stays ready when it has a key, had a session, or its last session ended', async () => {
      await sshPool()
      for (const [extra, session] of [[{ sshHostKey: 'SHA256:x' }, false], [{ lastSessionEndAt: OLD }, false], [{}, true]] as const) {
        await prisma().deleteMany()
        const f = setup()
        await ready(f, extra)
        if (session) await prismaTest.vdiSession.create({ data: { id: 's1', desktopId: 'd1', vdiUserId: 'u1', protocol: 'novnc', startedAt: OLD, lastSeenAt: OLD, endedAt: OLD } })
        await runVdiPass(f.deps)
        expect(await row('d1')).toMatchObject({ state: 'ready', hostKeyStep: null })
        expect(f.deps.startDesktop).not.toHaveBeenCalled()
      }
    })

    const several = async (f: Fakes, n: number) => {
      for (let i = 1; i <= n; i++) {
        f.guests.set(28600 + i, { node: 'pve1', status: 'stopped', template: false, name: `vdi-sales-${i}` })
        await desktop(`d${i}`, 28600 + i, 'ready')
      }
    }
    const count = (state: string) => prisma().count({ where: { state } })

    it('goes with only as many others as there are free slots: the rest stay available', async () => {
      await sshPool({ maxConcurrentPerNode: 2, minSize: 6, maxSize: 10 })
      const f = setup()
      await several(f, 5)
      // One of the two slots of pve1 is taken by a desktop still waiting for its boot.
      await inStep(f, 'd6', 28606, 'boot')
      f.guests.set(28607, { node: 'pve2', status: 'stopped', template: false, name: 'vdi-sales-7' })
      await desktop('d7', 28607, 'ready')
      await runVdiPass(f.deps)
      expect((await prisma().findMany({ where: { state: 'provisioning' }, orderBy: { id: 'asc' } })).map(d => d.id)).toEqual(['d1', 'd6', 'd7'])
      // Every one of them gets there, a few at a time.
      let least = await count('ready')
      for (let i = 0; i < 20; i++) { await runVdiPass(f.deps); least = Math.min(least, await count('ready')) }
      expect(least).toBeGreaterThanOrEqual(4)
      expect(await prisma().count({ where: { state: 'ready', sshHostKey: { not: null } } })).toBe(7)
    })

    it('loses no more than the slots to a template that gives no key', async () => {
      await sshPool({ maxConcurrentPerNode: 2, minSize: 5 })
      const f = setup({ readHostKey: vi.fn(async () => ({ status: 'failed' as const, code: 'host_key_no_cloud_init' })) })
      await several(f, 5)
      for (let i = 0; i < 6; i++) await runVdiPass(f.deps)
      expect(await count('error')).toBe(2)
      expect(await count('ready')).toBe(3)
      expect(f.deps.cloneDesktop).not.toHaveBeenCalled()
    })

    it('stays ready in a paused pool, or in one with a host key error', async () => {
      await sshPool({ enabled: false })
      const f = setup()
      await several(f, 2)
      await runVdiPass(f.deps)
      expect(await count('ready')).toBe(2)
      await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { enabled: true } })
      await desktop('e1', 28609, 'error', { error: 'host_key_missing' })
      await runVdiPass(f.deps)
      expect(await count('ready')).toBe(2)
    })

    it('belongs to the user who takes it at that moment', async () => {
      await sshPool()
      const f = setup()
      // The claim of assignDesktop lands after the pass read its rows.
      f.deps.readGuests = vi.fn(async () => {
        await prisma().updateMany({ where: { id: 'd1', state: 'ready', assignedVdiUserId: null }, data: { state: 'assigned', assignedVdiUserId: 'u1' } })
        return f.guests
      })
      await ready(f)
      await runVdiPass(f.deps); await runVdiPass(f.deps)
      expect(await row('d1')).toMatchObject({ state: 'assigned', assignedVdiUserId: 'u1', hostKeyStep: null })
      expect(f.deps.startDesktop).not.toHaveBeenCalled()
    })
  })

  it('reads the key of a desktop left provisioning by a dead pass, or whose VM came back', async () => {
    await sshPool()
    const f = setup()
    f.guests.set(28601, { node: 'pve1', status: 'stopped', template: false, name: 'vdi-sales-1' })
    f.guests.set(28602, { node: 'pve1', status: 'stopped', template: false, name: 'vdi-sales-2' })
    await desktop('d1', 28601, 'provisioning')
    await desktop('d2', 28602, 'error', { error: 'vm_missing' })
    await desktop('d3', 28603, 'provisioning')
    await runVdiPass(f.deps)
    for (const id of ['d1', 'd2']) expect(await row(id), id).toMatchObject({ state: 'provisioning', error: null, hostKeyStep: expect.any(String) })
    expect(await row('d3')).toMatchObject({ state: 'error', error: 'provision_interrupted' })
  })

  it('gives a user their desktop back whose VM came back, without a key read', async () => {
    await sshPool()
    const f = setup()
    f.guests.set(28601, { node: 'pve1', status: 'running', template: false, name: 'vdi-sales-1' })
    await desktop('d1', 28601, 'error', { error: 'vm_missing', assignedVdiUserId: 'u1' })
    await runVdiPass(f.deps)
    expect(await row('d1')).toMatchObject({ state: 'assigned', error: null, hostKeyStep: null })
  })

  it('never takes a desktop in a step for one left by a dead pass', async () => {
    await sshPool({ maxConcurrentPerNode: 1 })
    const f = setup({ readHostKey: pending() })
    await inStep(f, 'd1', 28601, 'read')
    // Waiting for an hour already (its row was last written then).
    await inStep(f, 'd2', 28602, 'boot', { hostKeyStepAt: OLD })
    await runVdiPass(f.deps)
    expect(await row('d2')).toMatchObject({ state: 'provisioning', hostKeyStep: 'boot', error: null })
  })

  it('boots at most maxConcurrentPerNode desktops at once per node, the others wait', async () => {
    await sshPool({ maxConcurrentPerNode: 2, minSize: 5 })
    const f = setup({ readHostKey: pending() })
    await inStep(f, 'd1', 28601, 'stop', { sshHostKey: 'SHA256:x' })
    for (const n of [2, 3, 4]) await inStep(f, `d${n}`, 28600 + n, 'boot')
    // On another node: a slot of its own.
    await inStep(f, 'd5', 28605, 'boot')
    f.guests.get(28605)!.node = 'pve2'
    await runVdiPass(f.deps); await runVdiPass(f.deps)
    const steps = async () => Object.fromEntries((await prisma().findMany({ orderBy: { id: 'asc' } })).map(d => [d.id, d.hostKeyStep]))
    expect(await steps()).toEqual({ d1: 'stop', d2: 'read', d3: 'boot', d4: 'boot', d5: 'read' })
    expect(f.deps.startDesktop).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ vmid: 28605, node: 'pve2' }))
    // d1 stops: its slot goes to the next one.
    f.guests.get(28601)!.status = 'stopped'
    await runVdiPass(f.deps)
    expect(await steps()).toEqual({ d1: null, d2: 'read', d3: 'read', d4: 'boot', d5: 'read' })
  })

  it('gives up after three failed starts, with the VM stopped', async () => {
    await sshPool()
    const f = setup({ startDesktop: vi.fn(async () => { throw new Error('no space left on pve7') }) })
    await inStep(f, 'd1', 28601, 'boot')
    await runVdiPass(f.deps); await runVdiPass(f.deps)
    expect(await row('d1')).toMatchObject({ state: 'provisioning', hostKeyStep: 'boot', attempts: 2, error: null })
    expect(f.deps.stopDesktop).not.toHaveBeenCalled()
    await runVdiPass(f.deps)
    expect(await row('d1')).toMatchObject({ state: 'error', error: 'host_key_boot_failed', hostKeyStep: null, hostKeyStepAt: null })
    expect(f.deps.startDesktop).toHaveBeenCalledTimes(3)
    expect(f.deps.stopDesktop).toHaveBeenCalledTimes(1)
    expect(await lastError()).toBe('host_key_boot_failed')
    // The text of PVE may name what a tenant must not see: only the code is kept.
    expect(audits(f.deps, 'vdi.desktop.provision')).toEqual([expect.objectContaining({ status: 'failure', errorMessage: 'host_key_boot_failed', resourceId: 'd1' })])
  })

  it('fails a guest that gives no key within 5 minutes of its boot', async () => {
    await sshPool()
    const f = setup({ readHostKey: pending() })
    await inStep(f, 'd1', 28601, 'read')
    clock.t = at(5 * MIN - 1)
    await runVdiPass(f.deps)
    expect(await row('d1')).toMatchObject({ state: 'provisioning', hostKeyStep: 'read' })
    clock.t = at(5 * MIN)
    await runVdiPass(f.deps)
    expect(await row('d1')).toMatchObject({ state: 'error', error: 'host_key_timeout', hostKeyStep: null, sshHostKey: null })
    expect(f.guests.get(28601)?.status).toBe('stopped')
  })

  it('takes a key read late rather than a timeout, when no pass ran meanwhile', async () => {
    await sshPool()
    const f = setup()
    await inStep(f, 'd1', 28601, 'read')
    clock.t = at(20 * MIN)
    await runVdiPass(f.deps)
    expect(await row('d1')).toMatchObject({ state: 'provisioning', hostKeyStep: 'stop', sshHostKey: 'SHA256:key-28601' })
  })

  it.each(['host_key_cloud_init', 'host_key_no_cloud_init', 'host_key_missing'])('stops the VM and keeps the reason when the read fails: %s', async code => {
    await sshPool()
    const f = setup({ readHostKey: vi.fn(async () => ({ status: 'failed' as const, code })) })
    await inStep(f, 'd1', 28601, 'read')
    await runVdiPass(f.deps)
    expect(await row('d1')).toMatchObject({ state: 'error', error: code, hostKeyStep: null, sshHostKey: null, sshHostKeySource: null })
    expect(f.deps.stopDesktop).toHaveBeenCalledTimes(1)
    expect(audits(f.deps, 'vdi.desktop.provision')).toEqual([expect.objectContaining({ status: 'failure', errorMessage: code })])
    expect(audits(f.deps, 'vdi.desktop.host_key_pin')).toEqual([])
  })

  it('is in error even when the VM refuses to stop', async () => {
    await sshPool()
    const f = setup({ readHostKey: vi.fn(async () => ({ status: 'failed' as const, code: 'host_key_missing' })), stopDesktop: vi.fn(async () => { throw new Error('no') }) })
    await inStep(f, 'd1', 28601, 'read')
    await runVdiPass(f.deps)
    expect(await row('d1')).toMatchObject({ state: 'error', error: 'host_key_missing' })
  })

  it('refuses a key another desktop of the pool has, also when both are read in one pass', async () => {
    await sshPool()
    const same = vi.fn(async () => ({ status: 'ok' as const, fingerprint: 'SHA256:same' }))
    const f = setup({ readHostKey: same })
    await inStep(f, 'd1', 28601, 'read')
    await inStep(f, 'd2', 28602, 'read')
    await runVdiPass(f.deps)
    const rows = await prisma().findMany({ orderBy: { id: 'asc' } })
    expect(rows.filter(d => d.sshHostKey === 'SHA256:same')).toHaveLength(1)
    expect(rows.filter(d => d.error === 'host_key_shared')).toEqual([expect.objectContaining({ state: 'error', sshHostKey: null, sshHostKeySource: null })])
    expect(f.deps.stopDesktop).toHaveBeenCalledTimes(1)
  })

  it('fails a VM still running 5 minutes after its shutdown, and forces it off', async () => {
    await sshPool()
    const f = setup({ desktopStopped: vi.fn(async () => false) })
    await inStep(f, 'd1', 28601, 'stop', { sshHostKey: 'SHA256:x', sshHostKeySource: 'provisioning' })
    clock.t = at(5 * MIN - 1)
    await runVdiPass(f.deps)
    expect(await row('d1')).toMatchObject({ state: 'provisioning', hostKeyStep: 'stop' })
    clock.t = at(5 * MIN)
    await runVdiPass(f.deps)
    expect(await row('d1')).toMatchObject({ state: 'error', error: 'host_key_stop_timeout', hostKeyStep: null })
    expect(f.deps.stopDesktop).toHaveBeenCalledTimes(1)
  })

  it('never makes a desktop ready without a key', async () => {
    await sshPool()
    const f = setup()
    await inStep(f, 'd1', 28601, 'stop', {}, 'stopped')
    await runVdiPass(f.deps)
    expect((await row('d1'))?.state).toBe('provisioning')
    clock.t = at(5 * MIN)
    await runVdiPass(f.deps)
    expect(await row('d1')).toMatchObject({ state: 'error', error: 'host_key_stop_timeout' })
  })

  describe('after a restart of ProxCenter', () => {
    it('goes on from each stored step', async () => {
      await sshPool({ maxConcurrentPerNode: 4 })
      const f = setup()
      // Killed after the start, after the boot, after the key was stored but before the shutdown, after the shutdown.
      await inStep(f, 'd1', 28601, 'boot', {}, 'running')
      await inStep(f, 'd2', 28602, 'read')
      await inStep(f, 'd3', 28603, 'read', { sshHostKey: 'SHA256:x', sshHostKeySource: 'provisioning' })
      await inStep(f, 'd4', 28604, 'stop', { sshHostKey: 'SHA256:y', sshHostKeySource: 'provisioning' }, 'stopped')
      await runVdiPass(f.deps)
      expect(await row('d1')).toMatchObject({ state: 'provisioning', hostKeyStep: 'read' })
      expect(await row('d2')).toMatchObject({ state: 'provisioning', hostKeyStep: 'stop', sshHostKey: 'SHA256:key-28602' })
      expect(await row('d3')).toMatchObject({ state: 'provisioning', hostKeyStep: 'stop', sshHostKey: 'SHA256:x' })
      expect(await row('d4')).toMatchObject({ state: 'ready', hostKeyStep: null, sshHostKey: 'SHA256:y' })
      expect(f.deps.readHostKey).toHaveBeenCalledTimes(1)
      expect(vi.mocked(f.deps.shutdownDesktop).mock.calls.map(c => c[1].vmid).sort()).toEqual([28602, 28603])
      for (let i = 0; i < 3; i++) await runVdiPass(f.deps)
      expect((await prisma().findMany()).map(d => d.state)).toEqual(['ready', 'ready', 'ready', 'ready'])
      for (const n of [1, 2, 3, 4]) expect(f.guests.get(28600 + n)?.status).toBe('stopped')
    })

    it('leaves a step alone when the lease is lost before its write, and finishes it later', async () => {
      await sshPool()
      let leader = true
      const f = setup({ acquireLease: vi.fn(async () => leader), readHostKey: vi.fn(async () => { leader = false; return { status: 'failed' as const, code: 'host_key_missing' } }) })
      await inStep(f, 'd1', 28601, 'read')
      await runVdiPass(f.deps)
      expect(f.deps.stopDesktop).not.toHaveBeenCalled()
      expect(await row('d1')).toMatchObject({ state: 'provisioning', hostKeyStep: 'read' })
      leader = true
      f.deps.readHostKey = vi.fn(async () => ({ status: 'failed' as const, code: 'host_key_missing' }))
      await runVdiPass(f.deps)
      expect(await row('d1')).toMatchObject({ state: 'error', error: 'host_key_missing' })
    })

    it('asks again for a shutdown PVE refused, and gives up after 15 minutes', async () => {
      await sshPool()
      const f = setup({ shutdownDesktop: vi.fn(async () => { throw new Error('busy') }) })
      await inStep(f, 'd1', 28601, 'read')
      await runVdiPass(f.deps)
      expect(await row('d1')).toMatchObject({ state: 'provisioning', hostKeyStep: 'read', sshHostKey: 'SHA256:key-28601' })
      clock.t = at(15 * MIN - 1)
      await runVdiPass(f.deps)
      expect(await row('d1')).toMatchObject({ state: 'provisioning', hostKeyStep: 'read' })
      clock.t = at(15 * MIN)
      await runVdiPass(f.deps)
      expect(f.deps.shutdownDesktop).toHaveBeenCalledTimes(3)
      expect(await row('d1')).toMatchObject({ state: 'error', error: 'host_key_stop_timeout' })
      expect(f.guests.get(28601)?.status).toBe('stopped')
    })
  })

  describe('a deletion during the steps wins', () => {
    const deleted = async () => { await prisma().updateMany({ data: { state: 'deleting' } }) }

    it.each([
      ['a start', 'boot', { startDesktop: vi.fn(deleted) }],
      ['a read', 'read', { readHostKey: vi.fn(async () => { await deleted(); return { status: 'ok' as const, fingerprint: 'SHA256:x' } }) }],
      ['a failed read', 'read', { readHostKey: vi.fn(async () => { await deleted(); return { status: 'failed' as const, code: 'host_key_missing' } }) }],
      ['a shutdown', 'read', { shutdownDesktop: vi.fn(deleted) }],
      ['a stop', 'stop', { desktopStopped: vi.fn(async () => { await deleted(); return true }) }],
    ])('during %s', async (_what, step, over) => {
      await sshPool()
      const f = setup(over as Partial<Deps>)
      await inStep(f, 'd1', 28601, step, step === 'stop' ? { sshHostKey: 'SHA256:y' } : {})
      await runVdiPass(f.deps)
      expect(await row('d1')).toMatchObject({ state: 'deleting', error: null })
      await runVdiPass(f.deps)
      expect(f.deps.destroyDesktop).toHaveBeenCalledTimes(1)
      expect(await prisma().count()).toBe(0)
    })

    it('does not start a VM whose desktop was deleted since the pass began', async () => {
      await sshPool()
      const f = setup({ desktopStopped: vi.fn(async () => { await deleted(); return false }) })
      await inStep(f, 'd1', 28601, 'stop', { sshHostKey: 'SHA256:y' })
      await inStep(f, 'd2', 28602, 'boot')
      await runVdiPass(f.deps)
      expect(f.deps.startDesktop).not.toHaveBeenCalled()
    })

    it('leaves the VM to the destroy: neither shut down nor forced off once the desktop is deleted', async () => {
      await sshPool()
      // Deleted while Proxmox is asked where the VMs are, right before the writes.
      const f = setup({ guestOnPve: vi.fn(async (_p, vmid: number) => { await deleted(); return { node: 'pve1', name: `vdi-sales-${vmid - 28600}` } }) })
      await inStep(f, 'd1', 28601, 'read', { sshHostKey: 'SHA256:y' })
      await inStep(f, 'd2', 28602, 'boot', { attempts: 3 })
      f.guests.delete(28601); f.guests.delete(28602)
      await runVdiPass(f.deps)
      expect(f.deps.guestOnPve).toHaveBeenCalledTimes(2)
      expect(f.deps.shutdownDesktop).not.toHaveBeenCalled()
      expect(f.deps.stopDesktop).not.toHaveBeenCalled()
      expect((await prisma().findMany()).map(d => [d.state, d.error])).toEqual([['deleting', null], ['deleting', null]])
    })
  })

  describe('the VM under the VMID', () => {
    const untouched = (deps: Deps) => {
      for (const call of [deps.startDesktop, deps.readHostKey, deps.shutdownDesktop, deps.stopDesktop, deps.desktopStopped]) expect(call).not.toHaveBeenCalled()
    }
    const cases: [string, string, Record<string, unknown>][] = [
      ['boot', 'host_key_boot_failed', {}],
      ['read', 'host_key_timeout', {}],
      ['read', 'host_key_stop_timeout', { sshHostKey: 'SHA256:y' }],
      ['stop', 'host_key_stop_timeout', { sshHostKey: 'SHA256:y' }],
    ]

    for (const name of [null, 'prod-db']) {
      it.each(cases)(`is ${name ? 'another one' : 'gone'}: never touched in %s, ends in %s`, async (step, code, extra) => {
        await sshPool()
        const f = setup()
        await inStep(f, 'd1', 28601, step, extra)
        if (name) f.guests.get(28601)!.name = name
        else f.guests.delete(28601)
        for (let i = 0; i < 4; i++) {
          clock.t = at(i * 2 * MIN)
          await runVdiPass(f.deps)
        }
        expect(await row('d1')).toMatchObject({ state: 'error', error: code, hostKeyStep: null })
        untouched(f.deps)
      })
    }

    it('is found on Proxmox while the inventory cache does not list it yet', async () => {
      await sshPool()
      const f = setup({ guestOnPve: vi.fn(async () => ({ node: 'pve2', name: 'vdi-sales-1' })) })
      await inStep(f, 'd1', 28601, 'boot')
      f.guests.delete(28601)
      await runVdiPass(f.deps)
      expect(f.deps.startDesktop).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ vmid: 28601, node: 'pve2' }))
    })

    it('is followed to the node it runs on now', async () => {
      await sshPool()
      const f = setup()
      await inStep(f, 'd1', 28601, 'read')
      f.guests.get(28601)!.node = 'pve3'
      await runVdiPass(f.deps); await runVdiPass(f.deps)
      for (const call of [f.deps.readHostKey, f.deps.shutdownDesktop, f.deps.desktopStopped]) {
        expect(call).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ vmid: 28601, node: 'pve3' }))
      }
    })
  })

  describe('while a desktop of the pool is in a host key error', () => {
    it('clones nothing and says why, then starts over once it is rebuilt', async () => {
      await sshPool({ minSize: 3, maxSize: 5 })
      const f = setup()
      f.guests.set(28601, { node: 'pve1', status: 'stopped', template: false, name: 'vdi-sales-1' })
      await desktop('d1', 28601, 'error', { error: 'host_key_missing' })
      expect((await runVdiPass(f.deps)).cloned).toBe(0)
      expect(await lastError()).toBe('host_key_missing')
      // What the Rebuild button of the admin does.
      await prisma().updateMany({ where: { id: 'd1', state: 'error' }, data: { state: 'deleting' } })
      expect((await runVdiPass(f.deps)).cloned).toBe(3)
      expect(await lastError()).toBeNull()
      expect(await row('d1')).toBeNull()
      expect((await prisma().findMany()).map(d => [d.state, d.hostKeyStep])).toEqual([['provisioning', 'boot'], ['provisioning', 'boot'], ['provisioning', 'boot']])
    })

    it('stops cloning in the very pass that finds the error', async () => {
      await sshPool({ minSize: 3, maxSize: 5 })
      const f = setup({ readHostKey: vi.fn(async () => ({ status: 'failed' as const, code: 'host_key_no_cloud_init' })) })
      await inStep(f, 'd1', 28601, 'read')
      expect((await runVdiPass(f.deps)).cloned).toBe(0)
      expect(await lastError()).toBe('host_key_no_cloud_init')
    })

    it('forgets the reason of a paused pool once the desktop is gone', async () => {
      await sshPool({ enabled: false, lastError: 'host_key_missing' })
      const f = setup()
      await runVdiPass(f.deps)
      expect(await lastError()).toBeNull()
    })
  })

  it('finishes a desktop whose pool stopped offering SSH', async () => {
    await seed({ minSize: 0, spareCount: 0 })
    const f = setup()
    await inStep(f, 'd1', 28601, 'read')
    await runVdiPass(f.deps); await runVdiPass(f.deps)
    expect(await row('d1')).toMatchObject({ state: 'ready', sshHostKey: 'SHA256:key-28601' })
    expect(f.guests.get(28601)?.status).toBe('stopped')
  })

  describe('after a first host key error', () => {
    const steps = async () => Object.fromEntries((await prisma().findMany({ orderBy: { id: 'asc' } })).map(d => [d.id, d.error ?? d.hostKeyStep ?? d.state]))

    it('starts nothing more, finishes what runs, and goes on once the desktop is rebuilt', async () => {
      await sshPool({ maxConcurrentPerNode: 3, minSize: 5 })
      // The failure of d1 is found in the same pass that would have started d4 and d5.
      const f = setup({ readHostKey: vi.fn(async (_p, d) => (d.vmid === 28601 ? { status: 'failed' as const, code: 'host_key_missing' } : { status: 'ok' as const, fingerprint: `SHA256:key-${d.vmid}` })) })
      await inStep(f, 'd1', 28601, 'read')
      await inStep(f, 'd2', 28602, 'read')
      await inStep(f, 'd3', 28603, 'stop', { sshHostKey: 'SHA256:x' }, 'stopped')
      await inStep(f, 'd4', 28604, 'boot')
      await inStep(f, 'd5', 28605, 'boot')
      for (let i = 0; i < 4; i++) await runVdiPass(f.deps)
      expect(await steps()).toEqual({ d1: 'host_key_missing', d2: 'ready', d3: 'ready', d4: 'boot', d5: 'boot' })
      expect(f.deps.startDesktop).not.toHaveBeenCalled()
      await prisma().updateMany({ where: { id: 'd1' }, data: { state: 'deleting' } })
      await runVdiPass(f.deps)
      expect(await steps()).toMatchObject({ d4: 'read', d5: 'read' })
    })

    it('starts nothing more when it is the starts that fail', async () => {
      await sshPool({ maxConcurrentPerNode: 1 })
      const f = setup({ startDesktop: vi.fn(async () => { throw new Error('no space left') }) })
      for (const n of [1, 2, 3, 4]) await inStep(f, `d${n}`, 28600 + n, 'boot')
      for (let i = 0; i < 8; i++) await runVdiPass(f.deps)
      expect(await steps()).toEqual({ d1: 'host_key_boot_failed', d2: 'boot', d3: 'boot', d4: 'boot' })
      expect(f.deps.startDesktop).toHaveBeenCalledTimes(3)
    })

    it('does not hold back a pool that no longer offers SSH', async () => {
      await seed({ minSize: 2, spareCount: 0, lastError: 'host_key_missing' })
      const f = setup()
      await desktop('d1', 28601, 'error', { error: 'host_key_missing' })
      expect((await runVdiPass(f.deps)).cloned).toBe(2)
      expect(await lastError()).toBeNull()
    })
  })

  describe('a pool that no longer offers SSH', () => {
    it.each([
      ['active', {}, null],
      ['with a host key error', {}, 'host_key_no_cloud_init'],
      ['paused', { enabled: false }, null],
      ['paused, with a host key error', { enabled: false }, 'host_key_no_cloud_init'],
    ] as const)('frees its desktops that wait for their boot: %s', async (_what, pool, error) => {
      await seed({ minSize: 0, spareCount: 0, ...pool })
      const f = setup()
      if (error) await desktop('e1', 28609, 'error', { error })
      await inStep(f, 'd1', 28601, 'boot', { attempts: 2 })
      await inStep(f, 'd2', 28602, 'boot')
      await runVdiPass(f.deps)
      for (const id of ['d1', 'd2']) expect(await row(id)).toMatchObject({ state: 'ready', hostKeyStep: null, hostKeyStepAt: null, attempts: 0, error: null, sshHostKey: null })
      expect(f.deps.startDesktop).not.toHaveBeenCalled()
    })

    it('takes them again when it offers SSH once more', async () => {
      await seed({ minSize: 0, spareCount: 0 })
      const f = setup()
      await inStep(f, 'd1', 28601, 'boot')
      await runVdiPass(f.deps)
      await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { protocols: ['ssh'] } })
      await runVdiPass(f.deps)
      expect(await row('d1')).toMatchObject({ state: 'provisioning', hostKeyStep: 'read' })
    })

    it('leaves one deleted at that moment to its deletion', async () => {
      await seed({ minSize: 0, spareCount: 0 })
      const f = setup()
      await inStep(f, 'd1', 28601, 'boot')
      f.deps.readGuests = vi.fn(async () => { await prisma().updateMany({ data: { state: 'deleting' } }); return f.guests })
      await runVdiPass(f.deps)
      expect((await row('d1'))?.state).toBe('deleting')
    })
  })

  describe('a desktop that waits for its boot with its VM already on', () => {
    it.each([['blocked by a host key error', {}, 'host_key_missing'], ['paused', { enabled: false }, null]] as const)('goes to the read without a new start, in a pool %s', async (_what, pool, error) => {
      await sshPool(pool)
      const f = setup()
      if (error) await desktop('e1', 28609, 'error', { error })
      await inStep(f, 'd1', 28601, 'boot', {}, 'running')
      await inStep(f, 'd2', 28602, 'boot')
      clock.t = at(MIN)
      await runVdiPass(f.deps)
      expect(await row('d1')).toMatchObject({ state: 'provisioning', hostKeyStep: 'read', hostKeyStepAt: at(MIN) })
      expect(await row('d2')).toMatchObject({ state: 'provisioning', hostKeyStep: 'boot' })
      expect(f.deps.startDesktop).not.toHaveBeenCalled()
      await runVdiPass(f.deps); await runVdiPass(f.deps)
      expect(await row('d1')).toMatchObject({ state: 'ready', sshHostKey: 'SHA256:key-28601' })
      expect(f.guests.get(28601)?.status).toBe('stopped')
    })

    it('takes a slot before the others', async () => {
      await sshPool({ maxConcurrentPerNode: 1 })
      const f = setup()
      await inStep(f, 'd1', 28601, 'boot')
      await inStep(f, 'd2', 28602, 'boot', {}, 'running')
      await runVdiPass(f.deps)
      expect(await row('d2')).toMatchObject({ hostKeyStep: 'read' })
      expect(await row('d1')).toMatchObject({ hostKeyStep: 'boot' })
      // Its start says whether it is really on.
      expect(vi.mocked(f.deps.startDesktop).mock.calls.map(c => c[1].vmid)).toEqual([28602])
    })

    it('is started all the same when a start is due: the inventory may be late, and the VM off', async () => {
      await sshPool()
      const on = new Set<number>()
      const f = setup({
        startDesktop: vi.fn(async (_p, d) => { on.add(d.vmid) }),
        readHostKey: vi.fn(async (_p, d) => (on.has(d.vmid) ? { status: 'ok' as const, fingerprint: `SHA256:key-${d.vmid}` } : { status: 'pending' as const })),
      })
      await inStep(f, 'd1', 28601, 'boot', {}, 'running')
      await runVdiPass(f.deps)
      expect(f.deps.startDesktop).toHaveBeenCalledTimes(1)
      expect(await row('d1')).toMatchObject({ hostKeyStep: 'read' })
      await runVdiPass(f.deps)
      expect(await row('d1')).toMatchObject({ sshHostKey: 'SHA256:key-28601' })
    })

    it('goes to the read without a start when no slot is free', async () => {
      await sshPool({ maxConcurrentPerNode: 1 })
      const f = setup({ readHostKey: pending() })
      await inStep(f, 'd1', 28601, 'read')
      await inStep(f, 'd2', 28602, 'boot', {}, 'running')
      await runVdiPass(f.deps)
      expect(await row('d2')).toMatchObject({ hostKeyStep: 'read' })
      expect(f.deps.startDesktop).not.toHaveBeenCalled()
    })

    it('is not believed on when the VM is another one', async () => {
      await sshPool({ enabled: false })
      const f = setup()
      await inStep(f, 'd1', 28601, 'boot', {}, 'running')
      f.guests.get(28601)!.name = 'prod-db'
      await runVdiPass(f.deps)
      expect(await row('d1')).toMatchObject({ hostKeyStep: 'boot' })
    })
  })

  it('starts nothing in a paused pool, and finishes what runs', async () => {
    await sshPool({ enabled: false, maxConcurrentPerNode: 4 })
    const f = setup()
    await inStep(f, 'd1', 28601, 'boot')
    await inStep(f, 'd2', 28602, 'read')
    await inStep(f, 'd3', 28603, 'stop', { sshHostKey: 'SHA256:x' }, 'stopped')
    await runVdiPass(f.deps); await runVdiPass(f.deps)
    expect(await row('d1')).toMatchObject({ state: 'provisioning', hostKeyStep: 'boot' })
    for (const id of ['d2', 'd3']) expect(await row(id)).toMatchObject({ state: 'ready', sshHostKey: expect.any(String) })
    expect(f.deps.startDesktop).not.toHaveBeenCalled()
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { enabled: true } })
    await runVdiPass(f.deps)
    expect(await row('d1')).toMatchObject({ hostKeyStep: 'read' })
  })

  describe('a question that got no answer', () => {
    const down = () => vi.fn(async () => { throw new Error('connect ECONNREFUSED') })
    const cases: [string, string, string, Record<string, unknown>, Partial<Deps>, boolean][] = [
      ['the key', 'read', 'host_key_timeout', {}, { readHostKey: down() }, true],
      ['the status', 'stop', 'host_key_stop_timeout', { sshHostKey: 'SHA256:x' }, { desktopStopped: down() }, true],
      ['where the VM is', 'read', 'host_key_timeout', {}, { guestOnPve: down() }, false],
      ['where the VM is, before the shutdown', 'read', 'host_key_stop_timeout', { sshHostKey: 'SHA256:x' }, { guestOnPve: down() }, false],
    ]

    it.each(cases)('about %s fails nothing at 5 minutes, only at 15', async (_what, step, code, extra, over, cached) => {
      await sshPool()
      const f = setup(over)
      await inStep(f, 'd1', 28601, step, extra)
      if (!cached) f.guests.delete(28601)
      for (const t of [5 * MIN, 15 * MIN - 1]) {
        clock.t = at(t)
        await runVdiPass(f.deps)
        expect(await row('d1')).toMatchObject({ state: 'provisioning', hostKeyStep: step, error: null })
      }
      clock.t = at(15 * MIN)
      await runVdiPass(f.deps)
      expect(await row('d1')).toMatchObject({ state: 'error', error: code, hostKeyStep: null })
    })

    it('does not count as a failed start', async () => {
      await sshPool()
      const f = setup({ guestOnPve: down() })
      await inStep(f, 'd1', 28601, 'boot')
      f.guests.delete(28601)
      for (let i = 0; i < 4; i++) await runVdiPass(f.deps)
      expect(await row('d1')).toMatchObject({ state: 'provisioning', hostKeyStep: 'boot', attempts: 0 })
      expect(f.deps.startDesktop).not.toHaveBeenCalled()
    })

    it('because the inventory cannot be read ends at 15 minutes too', async () => {
      await sshPool()
      const f = setup()
      await inStep(f, 'd1', 28601, 'read')
      await inStep(f, 'd2', 28602, 'stop', { sshHostKey: 'SHA256:x' })
      await inStep(f, 'd3', 28603, 'read', { sshHostKey: 'SHA256:y' })
      await inStep(f, 'd4', 28604, 'boot')
      f.deps.readGuests = vi.fn(async () => null)
      clock.t = at(15 * MIN)
      await runVdiPass(f.deps)
      expect(f.deps.readHostKey).not.toHaveBeenCalled()
      expect((await prisma().findMany({ orderBy: { id: 'asc' } })).map(d => d.error ?? d.hostKeyStep)).toEqual(['host_key_timeout', 'host_key_stop_timeout', 'host_key_stop_timeout', 'boot'])
      // Proxmox itself could still say where they are.
      for (const v of [28601, 28602, 28603]) expect(f.guests.get(v)?.status).toBe('stopped')
    })
  })

  it('counts the 5 minutes from when the start is recorded, once the whole queue has ended', async () => {
    await sshPool({ minSize: 2, maxConcurrentPerNode: 1 })
    const f = setup()
    const clone = f.deps.cloneDesktop
    f.deps.cloneDesktop = vi.fn(async (...a: Parameters<typeof clone>) => { clock.t = at(6 * MIN); await clone(...a) })
    await inStep(f, 'd1', 28601, 'boot')
    await runVdiPass(f.deps)
    expect(f.deps.cloneDesktop).toHaveBeenCalledTimes(1)
    expect(await row('d1')).toMatchObject({ hostKeyStep: 'read', hostKeyStepAt: at(6 * MIN) })
  })

  it('touches no step while the inventory cannot be read', async () => {
    await sshPool()
    const f = setup()
    await inStep(f, 'd1', 28601, 'read')
    f.deps.readGuests = vi.fn(async () => null)
    clock.t = at(10 * MIN)
    await runVdiPass(f.deps)
    expect(f.deps.readHostKey).not.toHaveBeenCalled()
    expect(await row('d1')).toMatchObject({ state: 'provisioning', hostKeyStep: 'read' })
  })

  it('cuts guests that never answer at 15 s, all together, after the lost sessions are closed', async () => {
    await sshPool()
    const never = () => new Promise<never>(() => {})
    const f = setup({ readHostKey: vi.fn(never), desktopStopped: vi.fn(never) })
    await inStep(f, 'd1', 28601, 'read')
    await inStep(f, 'd2', 28602, 'read')
    await inStep(f, 'd3', 28603, 'stop', { sshHostKey: 'SHA256:x' })
    f.guests.set(28604, { node: 'pve1', status: 'running', template: false, name: 'vdi-sales-4' })
    await desktop('d4', 28604, 'in_use', { assignedVdiUserId: 'u1' })
    await prismaTest.vdiSession.create({ data: { id: 's1', desktopId: 'd4', vdiUserId: 'u1', protocol: 'ssh', startedAt: OLD, lastSeenAt: OLD } })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      let done = false
      const pass = runVdiPass(f.deps).then(r => { done = true; return r })
      while (vi.mocked(f.deps.readHostKey).mock.calls.length + vi.mocked(f.deps.desktopStopped).mock.calls.length < 3) await new Promise(r => setImmediate(r))
      // The three reads are waiting, and the lost session is already closed.
      expect(await prismaTest.vdiSession.findUnique({ where: { id: 's1' } })).toMatchObject({ closeReason: 'lost' })
      await vi.advanceTimersByTimeAsync(14_999)
      expect(done).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      vi.useRealTimers()
      expect((await pass).closedLost).toBe(1)
    } finally {
      vi.useRealTimers()
    }
    for (const [id, step] of [['d1', 'read'], ['d2', 'read'], ['d3', 'stop']]) expect(await row(id)).toMatchObject({ state: 'provisioning', hostKeyStep: step })
  })
})
