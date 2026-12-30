import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  resolveNodeVms: vi.fn(), guestsOf: vi.fn(), pveFetch: vi.fn(), getSetting: vi.fn(), infra: vi.fn(), freshness: vi.fn(),
  connFind: vi.fn(), pbsFind: vi.fn(), sessionPbsFind: vi.fn(),
}))
vi.mock('./nodeVms', () => ({ resolveNodeVms: (...a: unknown[]) => m.resolveNodeVms(...a), guestsOf: (...a: unknown[]) => m.guestsOf(...a) }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: (...a: unknown[]) => m.pveFetch(...a) }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: async (id: string) => ({ id }) }))
vi.mock('@/lib/db/settings', () => ({ getSetting: (...a: unknown[]) => m.getSetting(...a) }))
vi.mock('@/lib/tenant/infraScope', () => ({ getTenantInfrastructureScope: (...a: unknown[]) => m.infra(...a) }))
vi.mock('@/lib/backups/freshness', () => ({ buildFleetBackupFreshness: (...a: unknown[]) => m.freshness(...a) }))
vi.mock('@/lib/db/prisma', () => ({ prisma: { connection: { findUnique: (...a: unknown[]) => m.connFind(...a), findMany: (...a: unknown[]) => m.pbsFind(...a) } } }))
vi.mock('@/lib/tenant', () => ({ getSessionPrisma: async () => ({ connection: { findMany: (...a: unknown[]) => m.sessionPbsFind(...a) } }) }))

import { clearNodeBackupsCache, coverageOf, resolveNodeBackups } from './nodeBackups'

const guest = (vmid: number, over: Record<string, unknown> = {}) => ({
  vmid, name: `w-${vmid}`, node: 'pve3', type: 'qemu', connectionId: 'c1', connectionName: 'PVE-PROD', pool: null, tags: [], ...over,
})
const linked = (node: string, vmid: number) => ({ node, link: 'name', connectionId: 'c1', connectionName: 'PVE-PROD', pveNode: 'pve3', vmid, type: 'qemu' })

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  clearNodeBackupsCache()
  m.getSetting.mockResolvedValue(null)
  m.infra.mockResolvedValue({ kind: 'provider' })
  m.connFind.mockResolvedValue({ id: 'c1', name: 'PVE-PROD', tenantId: 't1' })
  m.pbsFind.mockResolvedValue([{ id: 'pbs1' }])
  m.freshness.mockResolvedValue({ guests: [], warnings: [] })
})

describe('coverageOf', () => {
  it('follows the PVE job rules of the Backups page', () => {
    expect(coverageOf(guest(9601) as any, [{ id: 'daily', all: 1 }], 'no-backup')).toEqual({ covered: true, jobIds: ['daily'] })
    expect(coverageOf(guest(9601) as any, [{ id: 'daily', all: 1, exclude: '9601' }], 'no-backup')).toEqual({ covered: false, reason: 'excluded', jobIds: ['daily'] })
    expect(coverageOf(guest(9601) as any, [], 'no-backup')).toEqual({ covered: false, reason: 'no_job', jobIds: [] })
    expect(coverageOf(guest(9601, { pool: 'k8s' }) as any, [{ id: 'p', pool: 'k8s' }], '')).toEqual({ covered: true, jobIds: ['p'] })
  })

  it('tells a VM left out on purpose by the opt-out tag, and jobs it could not read', () => {
    expect(coverageOf(guest(9601, { tags: ['proxcenter', 'No-Backup'] }) as any, [], 'no-backup')).toEqual({ covered: false, reason: 'opted_out', jobIds: [] })
    expect(coverageOf(guest(9601) as any, null, 'no-backup')).toEqual({ covered: false, reason: 'jobs_unreadable', jobIds: [] })
  })
})

describe('resolveNodeBackups', () => {
  it('gives each node its VM, the job covering it and its latest PBS point, read once per connection', async () => {
    m.resolveNodeVms.mockResolvedValue({ nodes: [linked('cp-1', 9601), linked('w-1', 9602), { node: 'w-2', link: 'none', reason: 'no_match' }] })
    m.guestsOf.mockResolvedValue([guest(9601, { status: 'running' }), guest(9602)])
    m.pveFetch.mockResolvedValue([{ id: 'daily', all: 1, exclude: '9602' }])
    m.freshness.mockResolvedValue({ guests: [{ connId: 'c1', vmid: '9601', latestBackupIso: '2026-12-10T02:14:00.000Z', pbsConnectionName: 'PBS', verified: true }], warnings: [] })
    const r = await resolveNodeBackups('t1', 'k1', ['cp-1', 'w-1', 'w-2'])
    expect(r.pending).toBe(false)
    expect(r.excludeTag).toBe('no-backup')
    expect(r.nodes).toEqual([
      { node: 'cp-1', vm: { connectionId: 'c1', connectionName: 'PVE-PROD', pveNode: 'pve3', vmid: 9601, name: 'w-9601', type: 'qemu', status: 'running' }, coverage: { covered: true, jobIds: ['daily'] }, latest: { at: '2026-12-10T02:14:00.000Z', pbs: 'PBS', verified: true } },
      { node: 'w-1', vm: { connectionId: 'c1', connectionName: 'PVE-PROD', pveNode: 'pve3', vmid: 9602, name: 'w-9602', type: 'qemu', status: null }, coverage: { covered: false, reason: 'excluded', jobIds: ['daily'] }, latest: null },
      { node: 'w-2', vm: null, unmatched: 'no_match', coverage: null, latest: null },
    ])
    expect(m.pveFetch).toHaveBeenCalledTimes(1)
    expect(m.pveFetch.mock.calls[0][1]).toBe('/cluster/backup')
    // The PBS cache is never waited for, and only the visible PBS count.
    expect(m.freshness.mock.calls[0][0]).toMatchObject({ tenantId: 't1', nonBlocking: true, visibleConnectionIds: new Set(['pbs1']) })
    expect(m.freshness.mock.calls[0][0].guests).toEqual([
      { connId: 'c1', connectionName: 'PVE-PROD', vmid: '9601', type: 'qemu' },
      { connId: 'c1', connectionName: 'PVE-PROD', vmid: '9602', type: 'qemu' },
    ])
  })

  it('keeps the jobs five minutes', async () => {
    m.resolveNodeVms.mockResolvedValue({ nodes: [linked('cp-1', 9601)] })
    m.guestsOf.mockResolvedValue([guest(9601)])
    m.pveFetch.mockResolvedValue([])
    await resolveNodeBackups('t1', 'k1', ['cp-1'])
    await resolveNodeBackups('t1', 'k1', ['cp-1'])
    expect(m.pveFetch).toHaveBeenCalledTimes(1)
  })

  it('says when the PBS cache is still being read', async () => {
    m.resolveNodeVms.mockResolvedValue({ nodes: [linked('cp-1', 9601)] })
    m.guestsOf.mockResolvedValue([guest(9601)])
    m.pveFetch.mockResolvedValue([])
    m.freshness.mockResolvedValue({ guests: [], warnings: [], pending: true })
    expect((await resolveNodeBackups('t1', 'k1', ['cp-1'])).pending).toBe(true)
  })

  it('hides job ids from a vDC tenant, and reads only the PBS bound to its vDCs', async () => {
    m.infra.mockResolvedValue({ kind: 'iaas', vdcScope: { pbsConnectionIds: new Set(['pbs-vdc']) } })
    m.resolveNodeVms.mockResolvedValue({ nodes: [linked('cp-1', 9601)] })
    m.guestsOf.mockResolvedValue([guest(9601)])
    m.pveFetch.mockResolvedValue([{ id: 'daily', all: 1 }])
    const r = await resolveNodeBackups('t1', 'k1', ['cp-1'])
    expect(r.nodes[0].coverage).toEqual({ covered: true, jobIds: [] })
    expect(m.pbsFind.mock.calls[0][0].where).toEqual({ type: 'pbs', id: { in: ['pbs-vdc'] } })
  })

  it('asks nothing of PBS when no node has a VM', async () => {
    m.resolveNodeVms.mockResolvedValue({ nodes: [{ node: 'cp-1', link: 'none', reason: 'no_visibility' }] })
    const r = await resolveNodeBackups('t1', 'k1', ['cp-1'])
    expect(r.nodes).toEqual([{ node: 'cp-1', vm: null, unmatched: 'no_visibility', coverage: null, latest: null }])
    expect(m.freshness).not.toHaveBeenCalled()
    expect(m.pveFetch).not.toHaveBeenCalled()
  })
})
