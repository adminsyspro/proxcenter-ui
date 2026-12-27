import { describe, it, expect, vi, beforeEach } from 'vitest'

// The API token guard is covered by routeGuard.test.ts and writeContract.test.ts:
// pass-through so this file keeps testing the handler, as for a session caller.
// The vDC guest guard (lib/vdc/guestGuard.ts) has its own tests: pass-through
// here, as for a provider session.
vi.mock('@/lib/vdc/guestGuard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/vdc/guestGuard')>()),
  guardSessionGuest: async () => null,
}))
vi.mock('@/lib/api-tokens/routeGuard', () => ({
  withPublicApiGuard: (_entryId: string, handler: any) => handler,
}))

import { callRoute, readJson } from '@/__tests__/setup/route-test'

vi.mock('@/lib/connections/getConnection', () => ({
  getConnectionById: vi.fn<(id: string) => Promise<any>>(),
}))

vi.mock('@/lib/proxmox/client', () => ({
  pveFetch: vi.fn<(...args: any[]) => Promise<any>>(),
}))

// Permission granted by default: this file covers the route's behaviour, the
// guard itself (denial, ordering) is covered in guestRoutesGuard.test.ts.
vi.mock('@/lib/rbac', () => ({
  checkPermission: vi.fn(async () => null),
  buildVmResourceId: (connId: string, node: string, type: string, vmid: string) =>
    `${connId}:${node}:${type}:${vmid}`,
  PERMISSIONS: { VM_VIEW: 'vm.view', VM_CONFIG: 'vm.config' },
}))

// What tenantHostNames answers: null (provider) unless a test says otherwise.
const { hostNamesMock } = vi.hoisted(() => ({ hostNamesMock: vi.fn<() => Promise<string[] | null>>(async () => null) }))
vi.mock('@/lib/vdc/hostNames', async io => ({
  ...await io<typeof import('@/lib/vdc/hostNames')>(),
  tenantHostNames: () => hostNamesMock(),
}))

// Its own tests are in lib/tasks/guestEnds.test.ts; null: not a vDC tenant.
const { guestEndsMock } = vi.hoisted(() => ({ guestEndsMock: vi.fn<() => Promise<ReadonlyMap<number, number> | null>>(async () => null) }))
vi.mock('@/lib/tasks/guestEnds', async io => ({
  ...await io<typeof import('@/lib/tasks/guestEnds')>(),
  tenantGuestEnds: () => guestEndsMock(),
}))

import { GET } from './route'
import { getConnectionById } from '@/lib/connections/getConnection'
import { pveFetch } from '@/lib/proxmox/client'

const getConnectionByIdMock = getConnectionById as any
const pveFetchMock = pveFetch as any

const VM_KEY = 'conn-1:qemu:pve-node-01:101'
const LXC_VM_KEY = 'conn-1:lxc:pve-node-01:200'

beforeEach(() => {
  vi.clearAllMocks()
  hostNamesMock.mockResolvedValue(null)
  getConnectionByIdMock.mockResolvedValue({ id: 'conn-1' })
})

describe('GET /api/v1/guests/[vmid]/tasks', () => {
  it('leaves out the tasks of a deleted guest whose VMID this one was given', async () => {
    guestEndsMock.mockResolvedValueOnce(new Map([[101, 1500]]))
    pveFetchMock.mockResolvedValue([
      { upid: 'former', type: 'vzdump', status: 'OK', starttime: 1000, endtime: 1060, user: 'root@pam', node: 'pve-node-01' },
      { upid: 'own', type: 'qmstart', status: 'OK', starttime: 2000, endtime: 2010, user: 'root@pam', node: 'pve-node-01' },
    ])
    const res = await GET(new Request('http://test.local/_'), { params: Promise.resolve({ vmid: VM_KEY }) })
    expect((await readJson<any>(res)).data.tasks.map((t: any) => t.upid)).toEqual(['own'])
  })

  it('returns formatted tasks sorted by starttime descending', async () => {
    pveFetchMock.mockResolvedValue([
      { upid: 'upid1', type: 'vzdump', status: 'OK', starttime: 1000, endtime: 1060, user: 'root@pam', node: 'pve-node-01' },
      { upid: 'upid2', type: 'qmstart', status: 'OK', starttime: 2000, endtime: 2010, user: 'root@pam', node: 'pve-node-01' },
    ])
    const res = await GET(new Request('http://test.local/_'), { params: Promise.resolve({ vmid: VM_KEY }) })
    expect(res.status).toBe(200)
    const body = await readJson<any>(res)
    expect(body.data.count).toBe(2)
    // sorted descending by starttime
    expect(body.data.tasks[0].upid).toBe('upid2')
    expect(body.data.tasks[1].upid).toBe('upid1')
    expect(pveFetchMock).toHaveBeenCalledWith(
      { id: 'conn-1' },
      '/nodes/pve-node-01/tasks?vmid=101&limit=50',
    )
  })

  it('maps OK status to success', async () => {
    pveFetchMock.mockResolvedValue([
      { upid: 'u1', type: 'qmstart', status: 'OK', starttime: 1000, endtime: 1065, user: 'root@pam', node: 'pve-node-01' },
    ])
    const res = await GET(new Request('http://test.local/_'), { params: Promise.resolve({ vmid: VM_KEY }) })
    const body = await readJson<any>(res)
    expect(body.data.tasks[0].status).toBe('success')
  })

  it('maps WARNINGS status to warning', async () => {
    pveFetchMock.mockResolvedValue([
      { upid: 'u1', type: 'qmstart', status: 'WARNINGS: something', starttime: 1000, endtime: 1070, user: 'root@pam', node: 'pve-node-01' },
    ])
    const res = await GET(new Request('http://test.local/_'), { params: Promise.resolve({ vmid: VM_KEY }) })
    const body = await readJson<any>(res)
    expect(body.data.tasks[0].status).toBe('warning')
  })

  it('maps unknown status to error', async () => {
    pveFetchMock.mockResolvedValue([
      { upid: 'u1', type: 'qmstart', status: 'FAILED: exit code 1', starttime: 1000, endtime: 1010, user: 'root@pam', node: 'pve-node-01' },
    ])
    const res = await GET(new Request('http://test.local/_'), { params: Promise.resolve({ vmid: VM_KEY }) })
    const body = await readJson<any>(res)
    expect(body.data.tasks[0].status).toBe('error')
  })

  it('maps missing status to running', async () => {
    pveFetchMock.mockResolvedValue([
      { upid: 'u1', type: 'qmstart', starttime: 1000, user: 'root@pam', node: 'pve-node-01' },
    ])
    const res = await GET(new Request('http://test.local/_'), { params: Promise.resolve({ vmid: VM_KEY }) })
    const body = await readJson<any>(res)
    expect(body.data.tasks[0].status).toBe('running')
    expect(body.data.tasks[0].endtime).toBeNull()
    expect(body.data.tasks[0].duration).toBeNull()
  })

  it('formats duration under 60s as Xs', async () => {
    pveFetchMock.mockResolvedValue([
      { upid: 'u1', type: 'qmstart', status: 'OK', starttime: 1000, endtime: 1045, user: 'root@pam', node: 'pve-node-01' },
    ])
    const res = await GET(new Request('http://test.local/_'), { params: Promise.resolve({ vmid: VM_KEY }) })
    const body = await readJson<any>(res)
    expect(body.data.tasks[0].duration).toBe(45)
    expect(body.data.tasks[0].durationFormatted).toBe('45s')
  })

  it('formats duration between 60s and 3600s as Xm Ys', async () => {
    pveFetchMock.mockResolvedValue([
      { upid: 'u1', type: 'qmstart', status: 'OK', starttime: 1000, endtime: 1000 + 125, user: 'root@pam', node: 'pve-node-01' },
    ])
    const res = await GET(new Request('http://test.local/_'), { params: Promise.resolve({ vmid: VM_KEY }) })
    const body = await readJson<any>(res)
    expect(body.data.tasks[0].durationFormatted).toBe('2m 5s')
  })

  it('formats duration >= 3600s as Xh Ym', async () => {
    pveFetchMock.mockResolvedValue([
      { upid: 'u1', type: 'qmstart', status: 'OK', starttime: 1000, endtime: 1000 + 3900, user: 'root@pam', node: 'pve-node-01' },
    ])
    const res = await GET(new Request('http://test.local/_'), { params: Promise.resolve({ vmid: VM_KEY }) })
    const body = await readJson<any>(res)
    expect(body.data.tasks[0].durationFormatted).toBe('1h 5m')
  })

  it('returns empty tasks list when pveFetch returns null', async () => {
    pveFetchMock.mockResolvedValue(null)
    const res = await GET(new Request('http://test.local/_'), { params: Promise.resolve({ vmid: VM_KEY }) })
    expect(res.status).toBe(200)
    const body = await readJson<any>(res)
    expect(body.data.tasks).toEqual([])
    expect(body.data.count).toBe(0)
  })

  it('refuses a node name that is not a hostname before any PVE call', async () => {
    const res = await GET(new Request('http://test.local/_'), { params: Promise.resolve({ vmid: 'conn-1:qemu:pve node/01:101' }) })
    expect(res.status).toBe(400)
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  it('works for LXC guests', async () => {
    pveFetchMock.mockResolvedValue([
      { upid: 'u1', type: 'vzstart', status: 'OK', starttime: 1000, endtime: 1005, user: 'root@pam', node: 'pve-node-01' },
    ])
    const res = await GET(new Request('http://test.local/_'), { params: Promise.resolve({ vmid: LXC_VM_KEY }) })
    expect(res.status).toBe(200)
    const body = await readJson<any>(res)
    expect(body.data.tasks[0].type).toBe('vzstart')
  })

  it('404 when the connection cannot be resolved', async () => {
    getConnectionByIdMock.mockRejectedValue(new Error('nope'))
    const res = await GET(new Request('http://test.local/_'), { params: Promise.resolve({ vmid: VM_KEY }) })
    expect(res.status).toBe(404)
    const body = await readJson<any>(res)
    expect(body.error).toMatch(/not found/i)
  })

  it('400 on a malformed vmKey', async () => {
    const res = await GET(new Request('http://test.local/_'), { params: Promise.resolve({ vmid: 'bad-key' }) })
    expect(res.status).toBe(400)
    const body = await readJson<any>(res)
    expect(body.error).toMatch(/vmKey|Invalid/i)
  })

  it('500 when pveFetch throws', async () => {
    pveFetchMock.mockRejectedValue(new Error('PVE unreachable'))
    const res = await GET(new Request('http://test.local/_'), { params: Promise.resolve({ vmid: VM_KEY }) })
    expect(res.status).toBe(500)
    const body = await readJson<any>(res)
    expect(body.error).toBe('PVE unreachable')
  })
})

describe('GET /api/v1/guests/[vmid]/tasks: a vDC tenant reads no host name', () => {
  const failed = [{ upid: 'UPID:pve-node-01:1:2:3:qmstart:101:root@pam:', type: 'qmstart', status: "storage 'tank' is not available on node 'pve-node-01'", starttime: 1000, endtime: 1004, user: 'root@pam', node: 'pve-node-01' }]

  it('in the status text of a task; its identifiers stay whole', async () => {
    pveFetchMock.mockResolvedValue(failed)
    hostNamesMock.mockResolvedValue(['pve-node-01'])

    const body = await readJson<any>(await GET(new Request('http://test.local/_'), { params: Promise.resolve({ vmid: VM_KEY }) }))

    expect(body.data.tasks[0]).toMatchObject({
      upid: failed[0].upid,
      node: 'pve-node-01',
      status: 'error',
      statusText: "storage 'tank' is not available on node '(host)'",
    })
  })

  it('the provider reads it as Proxmox wrote it', async () => {
    pveFetchMock.mockResolvedValue(failed)

    const body = await readJson<any>(await GET(new Request('http://test.local/_'), { params: Promise.resolve({ vmid: VM_KEY }) }))

    expect(body.data.tasks[0].statusText).toBe(failed[0].status)
  })
})
