import { beforeEach, describe, expect, it, vi } from 'vitest'

import { callRoute, readJson } from '@/__tests__/setup/route-test'

/*
   ui#1450: pveceph init through PVE (an API token may run it, Sys.Modify),
   then the first monitor, which creates the first manager itself. Once init
   went through, the connection is flagged as running Ceph.
*/

vi.mock('@/lib/ceph/tenantGuard', () => ({ denyIaasTenantCeph: vi.fn(async () => null) }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: vi.fn(async () => ({ id: 'c1' })), isConnectionNotFoundError: () => false }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: vi.fn<(...args: any[]) => Promise<any>>() }))
vi.mock('@/lib/rbac', () => ({ checkPermission: vi.fn(async () => null), PERMISSIONS: { STORAGE_ADMIN: 'storage.admin' } }))
vi.mock('@/lib/ssh/node-endpoint', () => ({ resolveNodeSshEndpoint: vi.fn(async (_c: unknown, n: string) => `ip-${n}`) }))
vi.mock('@/lib/ssh/verify-node-target', () => ({ verifyNodeTarget: vi.fn(async () => ({ ok: true })), sshTargetError: (_n: string, _t: unknown, f?: string) => f ?? 'unreachable' }))
const update = vi.fn(async () => ({}))
// Whose client is picked is covered by lib/connections/ownerPrisma.routes.db.test.ts.
vi.mock('@/lib/connections/ownerPrisma', async () => ({ getConnectionOwnerPrisma: (await import('@/lib/tenant')).getSessionPrisma }))
vi.mock('@/lib/tenant', () => ({ getSessionPrisma: vi.fn(async () => ({ connection: { update } })) }))

import { POST } from './route'
import { pveFetch } from '@/lib/proxmox/client'

const pveMock = pveFetch as any
const UPID = 'UPID:pve1:1:2:3:cephcreatemon:mon.pve1:root@pam!pxc:'
const body = { node: 'pve1', network: '10.42.0.0/24', size: 3, minSize: 2 }
const NOT_INITIALIZED = new Error("pveceph configuration not initialized - missing '/etc/pve/ceph.conf'")
const writes = () => pveMock.mock.calls.filter((c: any[]) => c[2]?.method).map((c: any[]) => [c[1], c[2].method, c[2].body?.toString()])

beforeEach(() => {
  vi.clearAllMocks()
  pveMock.mockImplementation(async (_c: any, path: string, opts?: any) => {
    if (path === '/nodes') return [{ node: 'pve1' }, { node: 'pve2' }]
    if (path === '/nodes/pve1/ceph/status') throw NOT_INITIALIZED
    if (path === '/nodes/pve1/ceph/init') return null
    if (path === '/nodes/pve1/ceph/mon/pve1' && opts?.method === 'POST') return UPID
    throw new Error(`unexpected ${path}`)
  })
})

describe('POST /api/v1/connections/[id]/ceph/init', () => {
  it('initializes, creates the first monitor and flags the connection', async () => {
    const res = await callRoute(POST, { params: { id: 'c1' }, method: 'POST', body })
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ data: { upid: UPID, node: 'pve1', hasCeph: true } })
    expect(writes()).toEqual([
      ['/nodes/pve1/ceph/init', 'POST', 'network=10.42.0.0%2F24&size=3&min_size=2'],
      ['/nodes/pve1/ceph/mon/pve1', 'POST', ''],
    ])
    expect(update).toHaveBeenCalledWith({ where: { id: 'c1' }, data: { hasCeph: true } })
  })

  it('leaves the connection alone when init fails', async () => {
    pveMock.mockImplementation(async (_c: any, path: string) => {
      if (path === '/nodes') return [{ node: 'pve1' }]
      if (path === '/nodes/pve1/ceph/status') throw NOT_INITIALIZED
      throw new Error('Ceph Nautilus required - please run pveceph install')
    })
    const res = await callRoute(POST, { params: { id: 'c1' }, method: 'POST', body })
    expect(res.status).toBe(500)
    expect(await readJson(res)).toEqual({ error: 'Ceph Nautilus required - please run pveceph install' })
    expect(update).not.toHaveBeenCalled()
  })

  describe('on a cluster whose Ceph was initialized', () => {
    const cephAnswers = (status: unknown, conf?: string) => {
      const before = pveMock.getMockImplementation()
      pveMock.mockImplementation(async (c: any, path: string, opts?: any) => {
        if (path === '/nodes/pve1/ceph/status') {
          if (status instanceof Error) throw status
          return status
        }
        if (path === '/nodes/pve1/ceph/cfg/raw' && conf !== undefined) return conf
        return before(c, path, opts)
      })
    }
    const NO_ANSWER = new Error('PVE 500 /nodes/pve1/ceph/status: rados_connect failed - No such file or directory')

    it.each([
      ['Ceph runs', { health: { status: 'HEALTH_OK' } }, undefined],
      ['its monitors do not answer', NO_ANSWER, '[global]\n\tfsid = x\n\tmon_host = 10.42.0.151\n'],
      ['nothing can be read', NO_ANSWER, undefined],
    ])('writes nothing when %s', async (_name, status, conf) => {
      cephAnswers(status, conf)
      const res = await callRoute(POST, { params: { id: 'c1' }, method: 'POST', body })
      expect(res.status).toBeGreaterThanOrEqual(409)
      expect(writes()).toEqual([])
      expect(update).not.toHaveBeenCalled()
      if (conf || !(status instanceof Error)) expect(await readJson(res)).toMatchObject({ code: 'CEPH_DEPLOYED' })
    })

    it('runs again when the first monitor was never created', async () => {
      cephAnswers(NO_ANSWER, '[global]\n\tfsid = x\n\tpublic_network = 10.42.0.0/24\n')
      const res = await callRoute(POST, { params: { id: 'c1' }, method: 'POST', body })
      expect(res.status).toBe(200)
      expect(writes()).toHaveLength(2)
    })
  })

  it('refuses a bad network before any call, and a node of another cluster', async () => {
    let res = await callRoute(POST, { params: { id: 'c1' }, method: 'POST', body: { ...body, network: '10.42.0.0/33' } })
    expect(res.status).toBe(400)
    expect(pveMock).not.toHaveBeenCalled()
    res = await callRoute(POST, { params: { id: 'c1' }, method: 'POST', body: { ...body, node: 'pve9' } })
    expect(res.status).toBe(404)
  })

  it('waits for PVE to forget the monitors of a Ceph purged earlier, then creates the first one', async () => {
    // Right after init, PVE still lists the services pvestatd last shared (every 10 s): the old monitors of a purged cluster.
    vi.useFakeTimers()
    let monTries = 0
    pveMock.mockImplementation(async (_c: any, path: string) => {
      if (path === '/nodes') return [{ node: 'pve1' }]
      if (path === '/nodes/pve1/ceph/status') throw NOT_INITIALIZED
      if (path === '/nodes/pve1/ceph/init') return null
      monTries += 1
      if (monTries < 3) throw new Error('PVE 500 /nodes/pve1/ceph/mon/pve1: {"data":null,"message":"Could not connect to ceph cluster despite configured monitors\\n"}')
      return UPID
    })
    const pending = callRoute(POST, { params: { id: 'c1' }, method: 'POST', body })
    await vi.advanceTimersByTimeAsync(12_000)
    const res = await pending
    vi.useRealTimers()
    expect(res.status).toBe(200)
    expect(monTries).toBe(3)
    expect(await readJson(res)).toEqual({ data: { upid: UPID, node: 'pve1', hasCeph: true } })
  })

  it('gives up after 15 s and says so, the cluster flagged since init went through', async () => {
    vi.useFakeTimers()
    pveMock.mockImplementation(async (_c: any, path: string) => {
      if (path === '/nodes') return [{ node: 'pve1' }]
      if (path === '/nodes/pve1/ceph/status') throw NOT_INITIALIZED
      if (path === '/nodes/pve1/ceph/init') return null
      throw new Error('Could not connect to ceph cluster despite configured monitors')
    })
    const pending = callRoute(POST, { params: { id: 'c1' }, method: 'POST', body })
    await vi.advanceTimersByTimeAsync(20_000)
    const res = await pending
    vi.useRealTimers()
    expect(res.status).toBe(500)
    expect(pveMock.mock.calls.filter((c: any[]) => c[1] === '/nodes/pve1/ceph/mon/pve1')).toHaveLength(4)
    expect(update).toHaveBeenCalled()
  })

  it('does not retry another monitor error', async () => {
    pveMock.mockImplementation(async (_c: any, path: string) => {
      if (path === '/nodes') return [{ node: 'pve1' }]
      if (path === '/nodes/pve1/ceph/status') throw NOT_INITIALIZED
      if (path === '/nodes/pve1/ceph/init') return null
      throw new Error('monitor address 10.42.0.151 already in use')
    })
    const res = await callRoute(POST, { params: { id: 'c1' }, method: 'POST', body })
    expect(res.status).toBe(500)
    expect(pveMock.mock.calls.filter((c: any[]) => c[1] === '/nodes/pve1/ceph/mon/pve1')).toHaveLength(1)
  })
})
