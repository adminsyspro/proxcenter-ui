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

  // As the vdi_drop_ssh migration leaves the desktops it found in the middle of a step.
  it.each(['running', 'stopped'])('frees a desktop without user whose VM is there (%s), and clones nothing in its place', async status => {
    await seed({ minSize: 1, spareCount: 0 })
    const { deps, guests } = fakes()
    guests.set(28601, { node: 'pve1', status, template: false, name: 'vdi-sales-1' })
    await desktop('d1', 28601, 'error', { error: 'vm_missing', updatedAt: NOW })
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
    expect(rows.map(d => [d.state, d.error])).toEqual([['error', 'vm_missing'], ['ready', null]])
  })

  it('settles the desktops a dead pass left provisioning: free when the VM is there, else in error', async () => {
    await seed({ minSize: 0, spareCount: 0 })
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

  it('ends an rdp session 91 s without heartbeat as lost and frees its desktop, but keeps a novnc one of that age', async () => {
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
    expect(r.closedLost).toBe(1)
    expect(await prismaTest.vdiSession.findUnique({ where: { id: 's-rdp' } })).toMatchObject({ closeReason: 'lost', endedAt: NOW })
    expect(await prismaTest.vdiDesktop.findUnique({ where: { id: 'd1' } })).toMatchObject({ state: 'assigned' })
    expect(await prismaTest.vdiSession.findUnique({ where: { id: 's-novnc' } })).toMatchObject({ endedAt: null })
    expect((await prismaTest.vdiDesktop.findUnique({ where: { id: 'd2' } }))?.state).toBe('in_use')
    // A heartbeat 89 s old keeps the session.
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
