import { describe, it, expect, vi, beforeEach } from 'vitest'

// The API token guard is covered by routeGuard.test.ts and writeContract.test.ts:
// pass-through so this file keeps testing the handler, as for a session caller.
vi.mock('@/lib/api-tokens/routeGuard', () => ({
  withPublicApiGuard: (_entryId: string, handler: any) => handler,
}))

import { callRoute, readJson } from '@/__tests__/setup/route-test'

const checkPermissionMock = vi.fn<(...args: any[]) => Promise<Response | null>>()
const pveFetchMock = vi.fn<(...args: any[]) => Promise<any>>()
const getConnectionByIdMock = vi.fn<(id: string) => Promise<any>>()
const getAllowedJobPoolsMock = vi.fn<(...args: any[]) => Promise<any>>()
const maskingScopeMock = vi.fn<(...args: any[]) => any>()
const invalidateMock = vi.fn<(id: string) => void>()
const perimeterMock = vi.fn<(...args: any[]) => Promise<any>>()

vi.mock('@/lib/proxmox/client', () => ({ pveFetch: pveFetchMock }))
vi.mock('@/lib/backups/vzdumpRunsService', () => ({ invalidateBackupRuns: invalidateMock }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: getConnectionByIdMock }))
vi.mock('@/lib/rbac', () => ({
  // Storage-scope helpers (#921): the id builder is the real shape, the
  // perimeter is unrestricted unless a test overrides it.
  buildStorageResourceId: (id: string, storage: string) => `${id}:${storage}`,
  getRequestStorageGrantPerimeter: (...a: any[]) => perimeterMock(...a),
  filterStoragesByGrant: (items: any[], p: any, of: (i: any) => string) => (p?.restricted ? items.filter((i: any) => p.storages.has(of(i))) : items),
  checkPermission: checkPermissionMock,
  PERMISSIONS: {
    BACKUP_JOB_RUN: 'backup_job.run',
    BACKUP_JOB_VIEW: 'backup_job.view',
    BACKUP_JOB_EDIT: 'backup_job.edit',
    BACKUP_JOB_DELETE: 'backup_job.delete',
  },
}))
let currentTenant = 'default'
vi.mock('@/lib/tenant', () => ({ getCurrentTenantId: async () => currentTenant }))
const backupRefusalMock = vi.fn<(...args: any[]) => Promise<Response | null>>()
vi.mock('@/lib/vdc/backupUsage', () => ({ vdcBackupQuotaRefusal: (...a: any[]) => backupRefusalMock(...a) }))
vi.mock('@/lib/tenant/infraScope', () => ({
  getTenantInfrastructureScope: async () => null,
  maskingScope: maskingScopeMock,
}))
vi.mock('@/lib/vdc/backupJobs', () => ({
  getAllowedJobPools: getAllowedJobPoolsMock,
  isJobOwnedByTenantPools: () => true,
  validateTenantJobBody: () => null,
  validateTenantJobInfra: () => null,
}))

// Cluster: VM 105 lives on pve-r730-01; nodes[0] is the alphabetically-first
// pve-r240 (the node the old code wrongly picked).
const NODES = [
  { node: 'pve-r240', status: 'online' },
  { node: 'pve-r730-01', status: 'online' },
  { node: 'pve-r730-02', status: 'online' },
]
const RESOURCES = [
  { vmid: 105, node: 'pve-r730-01', status: 'running', type: 'qemu' },
  { vmid: 200, node: 'pve-r240', status: 'running', type: 'qemu' },
]

let vzdumpCalls: Array<{ node: string; body: string }>
let job: Record<string, any>

function wirePveFetch() {
  pveFetchMock.mockImplementation(async (_conn: any, path: string, init?: any) => {
    if (path.startsWith('/cluster/backup/')) return job
    if (path === '/nodes') return NODES
    if (path.startsWith('/pools/')) return { members: [{ vmid: 105 }, { vmid: 200 }, { vmid: 300 }] }
    if (path.startsWith('/cluster/resources')) return RESOURCES
    if (path.startsWith('/nodes/') && path.endsWith('/vzdump')) {
      const node = path.split('/')[2]
      vzdumpCalls.push({ node, body: String(init?.body ?? '') })
      return `UPID:${node}:0000`
    }
    throw new Error(`unexpected pveFetch path: ${path}`)
  })
}

async function run(jobId = 'backup-1') {
  const { POST } = await import('./route')
  const res = await callRoute(POST as any, {
    params: { id: 'conn-1', jobId },
    searchParams: { action: 'run' },
    method: 'POST',
  })
  return { status: res.status, body: await readJson<any>(res) }
}

beforeEach(() => {
  currentTenant = 'default'
  backupRefusalMock.mockReset().mockResolvedValue(null)
  vzdumpCalls = []
  pveFetchMock.mockReset()
  checkPermissionMock.mockReset().mockResolvedValue(null)
  getConnectionByIdMock.mockReset().mockResolvedValue({ id: 'conn-1', apiToken: 't' })
  getAllowedJobPoolsMock.mockReset().mockResolvedValue(null) // provider (full view)
  maskingScopeMock.mockReset().mockReturnValue(null)
  invalidateMock.mockReset()
  job = { id: 'backup-1', storage: 'PBS', vmid: '105', mode: 'snapshot', compress: 'zstd' }
  wirePveFetch()
})

describe('POST /api/v1/connections/[id]/backup-jobs/[jobId]?action=run', () => {
  it('#537: dispatches vzdump to the node hosting the selected VM, not nodes[0]', async () => {
    const { status, body } = await run()

    expect(status).toBe(200)
    expect(vzdumpCalls).toHaveLength(1)
    expect(vzdumpCalls[0].node).toBe('pve-r730-01') // NOT pve-r240
    expect(vzdumpCalls[0].body).toContain('vmid=105')
    expect(vzdumpCalls[0].body).toContain('storage=PBS')
    expect(body.data.tasks).toHaveLength(1)
    expect(body.message).toContain('1 node')
  })

  it('replays the job retention/options on the run', async () => {
    job['prune-backups'] = 'keep-last=3'
    const { body } = await run()
    expect(vzdumpCalls[0].body).toContain('prune-backups=keep-last')
    expect(body.data.tasks[0].node).toBe('pve-r730-01')
  })

  it('returns 400 when the selected guest is not on any online node', async () => {
    job.vmid = '999' // unknown vmid
    const { status, body } = await run()
    expect(status).toBe(400)
    expect(vzdumpCalls).toHaveLength(0)
    expect(body.error).toMatch(/not on an online node/i)
  })

  it('honours a pinned node without a resource lookup', async () => {
    job = { id: 'backup-1', storage: 'PBS', vmid: '105', node: 'pve-r240' }
    const { status } = await run()
    expect(status).toBe(200)
    expect(vzdumpCalls[0].node).toBe('pve-r240')
    // pinned path must not query /cluster/resources
    expect(pveFetchMock.mock.calls.some((c) => String(c[1]).startsWith('/cluster/resources'))).toBe(false)
  })

  it('rejects the run when RBAC denies it', async () => {
    checkPermissionMock.mockResolvedValue(
      new Response(JSON.stringify({ error: 'denied' }), { status: 403 }),
    )
    const { status } = await run()
    expect(status).toBe(403)
    expect(vzdumpCalls).toHaveLength(0)
  })

  // #1003 final review
  it('sends each exclude-path as its own form key', async () => {
    job['exclude-path'] = ['/tmp/?*', '/var/cache']
    await run()
    expect(new URLSearchParams(vzdumpCalls[0].body).getAll('exclude-path')).toEqual(['/tmp/?*', '/var/cache'])
  })

  it('invalidates the cached run history of the connection once a run started', async () => {
    await run()
    expect(invalidateMock).toHaveBeenCalledWith('conn-1')
  })

  it('leaves the run history cache alone when nothing started', async () => {
    job.vmid = '999'
    await run()
    expect(invalidateMock).not.toHaveBeenCalled()
  })
})

describe('storage scope on one job (#921)', () => {
  beforeEach(() => { perimeterMock.mockReset().mockResolvedValue(null) })

  it('a caller granted the right on the job storage only gets through the connection denial', async () => {
    checkPermissionMock.mockResolvedValue(Response.json({ error: 'denied' }, { status: 403 }))
    perimeterMock.mockResolvedValue({ restricted: true, storages: new Set(['PBS']) })
    job = { id: 'backup-1', storage: 'PBS', vmid: '105', enabled: 1 }
    const { status } = await run()
    expect(status).toBe(200)
    expect(vzdumpCalls).toHaveLength(1)
  })

  it('and is refused on a job writing to a storage outside the grant', async () => {
    checkPermissionMock.mockResolvedValue(Response.json({ error: 'denied' }, { status: 403 }))
    perimeterMock.mockResolvedValue({ restricted: true, storages: new Set(['PBS']) })
    job = { id: 'backup-1', storage: 'local', vmid: '105', enabled: 1 }
    const { status, body } = await run()
    expect(status).toBe(403)
    expect(body.error).toBe('Permission denied: backup_job.run')
    expect(vzdumpCalls).toHaveLength(0)
  })

  it('keeps the denial when no storage of the connection is granted', async () => {
    checkPermissionMock.mockResolvedValue(Response.json({ error: 'denied' }, { status: 403 }))
    perimeterMock.mockResolvedValue({ restricted: true, storages: new Set() })
    expect((await run()).status).toBe(403)
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  it('PUT refuses a target that is not text before judging it', async () => {
    const { PUT } = await import('./route')
    for (const body of [{ storage: ['PBS-other'] }, { node: { a: 1 } }, { fleecing: true, fleecingStorage: ['x'] }, { pool: ['p'] }]) {
      const res = await callRoute(PUT as any, { params: { id: 'conn-1', jobId: 'backup-1' }, method: 'PUT', body })
      expect(res.status, JSON.stringify(body)).toBe(400)
    }
    expect(pveFetchMock.mock.calls.some((c) => c[2]?.method === 'PUT')).toBe(false)
  })

  it('PUT judges a new destination and a fleecing storage on those storages', async () => {
    job = { id: 'backup-1', storage: 'PBS', vmid: '105', enabled: 1 }
    pveFetchMock.mockImplementation(async (_c: any, path: string, init?: any) => {
      if (init?.method === 'PUT') return null
      if (path.startsWith('/cluster/backup/')) return job
      if (path === '/storage') return [{ storage: 'PBS2', type: 'pbs' }, { storage: 'PBS', type: 'pbs' }]
      throw new Error('unexpected ' + path)
    })
    const { PUT } = await import('./route')
    const res = await callRoute(PUT as any, { params: { id: 'conn-1', jobId: 'backup-1' }, method: 'PUT', body: { storage: 'PBS2', fleecing: true, fleecingStorage: 'local' } })
    expect(res.status).toBe(200)
    expect(checkPermissionMock).toHaveBeenCalledWith('backup_job.edit', 'storage', 'conn-1:PBS2')
    expect(checkPermissionMock).toHaveBeenCalledWith('backup_job.edit', 'storage', 'conn-1:local')
  })
})

describe('run now: vDC backup quota (maxBackups)', () => {
  beforeEach(() => {
    currentTenant = 'tenant-a'
    maskingScopeMock.mockReturnValue({ poolsByConnection: new Map([['conn-1', new Set(['vdc-pool'])]]) })
    job = { id: 'backup-1', storage: 'PBS', vmid: '105,200', mode: 'snapshot', compress: 'zstd' }
  })

  it('counts the guests of the run and starts nothing past the quota', async () => {
    const { NextResponse } = await import('next/server')
    backupRefusalMock.mockResolvedValue(NextResponse.json({ error: 'Quota exceeded', violations: ['Backups: 9/10 used, +2 requested exceeds quota'] }, { status: 409 }))

    const { status, body } = await run()

    expect(status).toBe(409)
    expect(body.violations).toEqual(['Backups: 9/10 used, +2 requested exceeds quota'])
    expect(backupRefusalMock).toHaveBeenCalledWith('tenant-a', 'conn-1', { id: 'conn-1', apiToken: 't' }, 2, 'PBS')
    expect(vzdumpCalls).toEqual([])
  })

  it('counts the same guests with or without an exclude list: a pool run never carries it', async () => {
    job = { id: 'backup-1', storage: 'PBS', pool: 'vdc-pool', mode: 'snapshot' }
    await run()
    const plain = backupRefusalMock.mock.calls.at(-1)?.[3]

    job = { ...job, exclude: '105, 200' }
    await run()

    expect(plain).toBeGreaterThan(1)
    expect(backupRefusalMock.mock.calls.at(-1)?.[3]).toBe(plain)
    expect(JSON.stringify(vzdumpCalls)).not.toContain('exclude')
  })

  it.each([['guests', { vmid: '105,200' }], ['a pool', { vmid: undefined, pool: 'vdc-pool' }]])(
    'waits with 409 for a guest whose CPU settings are being put back: %s', async (_what, selection) => {
      const { keepGuestCpu, resetCpuHolds } = await import('@/lib/vdc/cpuKeep')
      void keepGuestCpu({ cpulimit: '1' }, { conn: {} as any, connectionId: 'conn-1', vmid: 105, taskNode: 'n', configPath: '/c' }, () => new Promise(() => {}))
      job = { ...job, ...selection }
      const held = await run()
      resetCpuHolds()
      expect(held.status).toBe(409)
      expect(held.body.code).toBe('CPU_BUSY')
      expect(vzdumpCalls).toEqual([])
      expect((await run()).status).toBe(200)
    })

  it('runs when the quota lets it through', async () => {
    const { status } = await run()

    expect(status).toBe(200)
    expect(vzdumpCalls).toHaveLength(2)
  })

  it('counts the pool members of a pool job pinned to a node', async () => {
    job = { id: 'backup-1', storage: 'PBS', pool: 'vdc-pool', node: 'pve-r240', mode: 'snapshot' }

    await run()

    expect(backupRefusalMock).toHaveBeenCalledWith('tenant-a', 'conn-1', { id: 'conn-1', apiToken: 't' }, 3, 'PBS')
  })

  it('does not meter a provider run', async () => {
    currentTenant = 'default'
    maskingScopeMock.mockReturnValue(null)

    await run()

    expect(backupRefusalMock).not.toHaveBeenCalled()
  })
})
