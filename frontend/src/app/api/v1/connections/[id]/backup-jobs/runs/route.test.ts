import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'

import { callRoute, readJson } from '@/__tests__/setup/route-test'
import { parseVzdumpCommandLine } from '@/lib/backups/vzdumpCommandLine'

const checkPermissionMock = vi.fn<(...args: any[]) => Promise<Response | null>>()
const loadRawMock = vi.fn<(...args: any[]) => Promise<any>>()
const allowedPoolsMock = vi.fn<(...args: any[]) => Promise<Set<string> | null>>()
const poolByVmidMock = vi.fn<(...args: any[]) => Promise<Map<number, string>>>()

vi.mock('@/lib/rbac', () => ({ checkPermission: checkPermissionMock, PERMISSIONS: { BACKUP_JOB_VIEW: 'backup_job.view' } }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: async (id: string) => ({ id }) }))
vi.mock('@/lib/tenant', () => ({ getCurrentTenantId: async () => 'tenant-x' }))
// The hosts of the caller's vDC clusters: read only for a vDC tenant.
vi.mock('@/lib/vdc/hostNames', async (orig) => ({
  ...(await orig<typeof import('@/lib/vdc/hostNames')>()),
  tenantHostNames: async () => ['pve1', 'pve2', 'pve3'],
}))
vi.mock('@/lib/vdc/backupJobs', () => ({
  getAllowedJobPools: allowedPoolsMock,
  // Real semantics needed here: vzdumpRunsTenant's filterBackupRunsForTenant
  // (kept real via the vzdumpRunsTenant mock below) imports this.
  isJobOwnedByTenantPools: (job: { pool?: string | null }, pools: Set<string>) => !!job.pool && pools.has(job.pool),
}))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: vi.fn() }))
vi.mock('@/lib/backups/vzdumpRunsService', async (orig) => ({
  ...(await orig<typeof import('@/lib/backups/vzdumpRunsService')>()),
  loadBackupRunsRaw: loadRawMock,
  clampDays: (v: unknown) => (v ? Number(v) : 30),
}))
vi.mock('@/lib/backups/vzdumpRunsTenant', async (orig) => ({
  ...(await orig<typeof import('@/lib/backups/vzdumpRunsTenant')>()),
  loadPoolByVmid: poolByVmidMock,
}))

const RAW = {
  jobs: [{ id: 'mine', type: 'vzdump', pool: 'vdc-a', storage: 'pbs' }, { id: 'other', type: 'vzdump', all: 1, storage: 'pbs' }],
  facts: [],
  unreachableNodes: ['pve3'],
  truncatedNodes: ['pve1'],
  since: 0,
  days: 30,
}

async function get(searchParams?: Record<string, string>) {
  const { GET } = await import('./route')
  const res = await callRoute(GET as any, { params: { id: 'conn-1' }, method: 'GET', searchParams })
  return { status: res.status, body: await readJson<any>(res) }
}

beforeEach(() => {
  checkPermissionMock.mockReset().mockResolvedValue(null)
  loadRawMock.mockReset().mockResolvedValue(RAW)
  allowedPoolsMock.mockReset().mockResolvedValue(null)
  poolByVmidMock.mockReset().mockResolvedValue(new Map())
})

describe('GET /api/v1/connections/[id]/backup-jobs/runs', () => {
  it('checks BACKUP_JOB_VIEW on the connection and returns its denial', async () => {
    checkPermissionMock.mockResolvedValue(NextResponse.json({ error: 'Forbidden' }, { status: 403 }))
    const { status } = await get()
    expect(status).toBe(403)
    expect(checkPermissionMock).toHaveBeenCalledWith('backup_job.view', 'connection', 'conn-1')
    expect(loadRawMock).not.toHaveBeenCalled()
  })

  it('returns the full result to the provider, passing days and noCache', async () => {
    const { status, body } = await get({ days: '7', noCache: '1' })
    expect(status).toBe(200)
    expect(body.data.jobs.map((j: any) => j.jobId)).toEqual(['mine', 'other'])
    expect(body.data.unreachableNodes).toEqual(['pve3'])
    expect(body.data.truncatedNodes).toEqual(['pve1'])
    expect(loadRawMock).toHaveBeenCalledWith({ id: 'conn-1' }, 'conn-1', { days: 7, noCache: true })
  })

  it('filters for a vDC tenant', async () => {
    allowedPoolsMock.mockResolvedValue(new Set(['vdc-a']))
    const { body } = await get()
    expect(body.data.jobs.map((j: any) => j.jobId)).toEqual(['mine'])
    expect(body.data.unreachableNodes).toEqual([])
    expect(body.data.truncatedNodes).toEqual([])
  })

  it('answers 500 with the error message when PVE fails', async () => {
    loadRawMock.mockRejectedValue(new Error('PVE down'))
    const { status, body } = await get()
    expect(status).toBe(500)
    expect(body.error).toBe('PVE down')
  })

  // #1003 residual R4: only the provider / MSP may force an uncached scan.
  it('ignores noCache for a vDC tenant', async () => {
    allowedPoolsMock.mockResolvedValue(new Set(['vdc-a']))
    await get({ noCache: '1' })
    expect(loadRawMock).toHaveBeenCalledWith({ id: 'conn-1' }, 'conn-1', { days: 30, noCache: false })
  })
})

describe('GET /api/v1/connections/[id]/backup-jobs/runs: a vDC tenant reads no host name in a run', () => {
  it('in the exit status of its tasks; node and UPID stay, the drawer sends them back', async () => {
    const upid = 'UPID:pve1:0001:0002:6AB525DA:vzdump:105:root@pam:'
    allowedPoolsMock.mockResolvedValue(new Set(['vdc-a']))
    poolByVmidMock.mockResolvedValue(new Map([[105, 'vdc-a']]))
    loadRawMock.mockResolvedValue({
      ...RAW,
      facts: [{ task: { upid, node: 'pve1', starttime: 1, endtime: 2, status: "can't lock on pve1" }, invocation: parseVzdumpCommandLine('INFO: starting new backup job: vzdump 105 --node pve1 --storage local --mode stop'), log: null }],
    })

    const { body } = await get()
    const tasks = [...body.data.jobs.flatMap((j: any) => j.runs), ...body.data.manual.runs].flatMap((r: any) => r.tasks)

    expect(tasks).toHaveLength(1)
    expect(tasks[0]).toMatchObject({ node: 'pve1', upid, status: "can't lock on (host)" })
  })
})
