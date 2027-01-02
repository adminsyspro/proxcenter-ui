import { describe, it, expect, vi, beforeEach } from 'vitest'

// The API token guard is covered by routeGuard.test.ts and writeContract.test.ts:
// pass-through so this file keeps testing the handler, as for a session caller.
vi.mock('@/lib/api-tokens/routeGuard', () => ({
  withPublicApiGuard: (_entryId: string, handler: any) => handler,
}))

import { readJson } from '@/__tests__/setup/route-test'
import { prismaTest, truncate } from '@/__tests__/setup/prisma-test'

vi.mock('@/lib/rbac', () => ({
  checkPermission: vi.fn<(...a: any[]) => Promise<any>>(),
  PERMISSIONS: { CONNECTION_VIEW: 'connection.view', NODE_MANAGE: 'node.manage', VM_VIEW: 'vm.view', NODE_VIEW: 'node.view' },
  buildVmResourceId: (c: string, n: string, t: string, v: string) => `${c}:${n}:${t}:${v}`,
  buildNodeResourceId: (c: string, n: string) => `${c}:${n}`,
}))

vi.mock('@/lib/connections/getConnection', () => ({
  getConnectionById: vi.fn<(id: string) => Promise<any>>(),
}))

vi.mock('@/lib/proxmox/client', () => ({
  pveFetch: vi.fn<(...args: any[]) => Promise<any>>(),
}))

vi.mock('@/lib/ssh/exec', () => ({
  executeSSH: vi.fn<(...args: any[]) => Promise<any>>(),
}))

vi.mock('@/lib/ssh/node-ip', () => ({
  getNodeIp: vi.fn<(...args: any[]) => Promise<any>>(),
}))
// Routes resolve the node through resolveNodeSshEndpoint; keep the address
// coming from the getNodeIp mock above and the connection port (22).
vi.mock('@/lib/ssh/node-endpoint', async () => {
  const nodeIp = await import('@/lib/ssh/node-ip')
  return {
    ...(await import('@/lib/ssh/node-endpoint-core')),
    resolveNodeSshEndpoint: async (conn: any, node: string) =>
      ({ host: await nodeIp.getNodeIp(conn, node), port: 22, source: 'proxmox' }),
  }
})

const { getTenantInfrastructureScopeMock } = vi.hoisted(() => ({
  getTenantInfrastructureScopeMock: vi.fn<(...args: any[]) => Promise<any>>(),
}))
vi.mock('@/lib/tenant/infraScope', async io => ({
  ...await io<typeof import('@/lib/tenant/infraScope')>(),
  getTenantInfrastructureScope: getTenantInfrastructureScopeMock,
}))

// A session caller is a provider user unless a test says otherwise: the route
// confines a vDC tenant session to its guests like a token (#69).
const PROVIDER_SESSION = { kind: 'session', userId: 'u1', tenantId: 'default', connectionIds: null }
const { principalMock } = vi.hoisted(() => ({ principalMock: { session: null as any } }))
vi.mock('@/lib/auth/principal', async io => ({
  ...await io<typeof import('@/lib/auth/principal')>(),
  getPrincipal: async () => ({ ok: true, principal: principalMock.session }),
}))

const { findStoredTaskMock } = vi.hoisted(() => ({ findStoredTaskMock: vi.fn<(...a: any[]) => Promise<any>>() }))
vi.mock('@/lib/tasks/history', () => ({ findStoredTask: (...a: any[]) => findStoredTaskMock(...a) }))

// What tenantHostNames answers: null (provider) unless a test says otherwise.
const { hostNamesMock } = vi.hoisted(() => ({ hostNamesMock: vi.fn<() => Promise<string[] | null>>() }))
vi.mock('@/lib/vdc/hostNames', async io => ({
  ...await io<typeof import('@/lib/vdc/hostNames')>(),
  tenantHostNames: () => hostNamesMock(),
}))

import { GET } from './route'
import { checkPermission } from '@/lib/rbac'
import { getConnectionById } from '@/lib/connections/getConnection'
import { pveFetch } from '@/lib/proxmox/client'
import { prisma } from '@/lib/db/prisma'
import { executeSSH } from '@/lib/ssh/exec'
import { getNodeIp } from '@/lib/ssh/node-ip'
import { formatBytes as formatSize } from '@/utils/format'
import { asRoot } from '@/lib/ssh/sudo'

const checkPermissionMock = checkPermission as any
const getConnectionByIdMock = getConnectionById as any
const pveFetchMock = pveFetch as any
const executeSSHMock = executeSSH as any
const getNodeIpMock = getNodeIp as any

const CONN = { id: 'conn-1', name: 'Src' }
const NODE = 'pve1'
const UPID = 'UPID:pve1:0000ABCD:00001234:6A000000:qmigrate:100:root@pam:'

// Config returned for the source VM; overridden per-test to simulate a lock.
let configResult: any

function ctx(query = '') {
  return {
    req: new Request(`http://test.local/x${query}`),
    params: Promise.resolve({ connectionId: 'conn-1', node: NODE, upid: UPID }),
  }
}

// True if any pveFetch call was a source-VM destroy (DELETE / ?purge=1). This
// is exactly the call that issue #556 fired twice — it must never come from the
// task-status route now that the server-side watcher owns deletion.
function sawSourceVmDelete() {
  return pveFetchMock.mock.calls.some(
    (c: any[]) =>
      c?.[2]?.method === 'DELETE' ||
      (typeof c?.[1] === 'string' && c[1].includes('purge=')),
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  principalMock.session = PROVIDER_SESSION
  hostNamesMock.mockResolvedValue(null)
  getTenantInfrastructureScopeMock.mockResolvedValue({ kind: 'provider' })
  checkPermissionMock.mockResolvedValue(null)
  getConnectionByIdMock.mockResolvedValue(CONN)
  getNodeIpMock.mockResolvedValue('10.0.0.2')
  executeSSHMock.mockResolvedValue({ success: true })
  configResult = { name: 'vm100' } // unlocked by default
  pveFetchMock.mockImplementation((_conn: any, path: string) => {
    if (typeof path === 'string') {
      if (path.includes('/status')) {
        return Promise.resolve({
          status: 'stopped',
          exitstatus: 'OK',
          type: 'qmigrate',
          id: '100',
          starttime: 1000,
          endtime: 1050,
        })
      }
      if (path.includes('/log')) return Promise.resolve([])
      if (path.includes('/config')) return Promise.resolve(configResult)
    }
    return Promise.resolve(undefined)
  })
})

describe('GET /api/v1/tasks/[connectionId]/[node]/[upid] — source-VM cleanup (#556)', () => {
  it('never issues a source-VM delete after a successful cross-cluster migration', async () => {
    const { req, params } = ctx()
    const res = await GET(req, { params })

    expect(res.status).toBe(200)
    const body = await readJson<any>(res)
    expect(body.message).toBe('Completed successfully')
    expect(sawSourceVmDelete()).toBe(false)
  })

  it('ignores a legacy ?deleteSource=true query and still issues no delete', async () => {
    // The client no longer sends this param; guard against reintroducing the
    // double-destroy if some caller adds it back.
    const { req, params } = ctx('?deleteSource=true')
    const res = await GET(req, { params })

    expect(res.status).toBe(200)
    expect(sawSourceVmDelete()).toBe(false)
  })

  it('unlocks a locked source VM via SSH but never deletes it', async () => {
    configResult = { name: 'vm100', lock: 'migrate' }
    const { req, params } = ctx()
    const res = await GET(req, { params })

    expect(res.status).toBe(200)
    expect(executeSSHMock).toHaveBeenCalledWith('conn-1', expect.objectContaining({ host: '10.0.0.2' }), asRoot('qm unlock 100'), undefined, { op: 'guest.unlock' })
    expect(sawSourceVmDelete()).toBe(false)
  })

  it('unlocks a locked source container with pct after a vzmigrate task, reading its lxc config', async () => {
    configResult = { hostname: 'ct100', lock: 'migrate' }
    const base = pveFetchMock.getMockImplementation()
    pveFetchMock.mockImplementation((conn: any, path: string) =>
      typeof path === 'string' && path.includes('/status')
        ? Promise.resolve({ status: 'stopped', exitstatus: 'OK', type: 'vzmigrate', id: '100', starttime: 1000, endtime: 1050 })
        : base(conn, path))
    const { req, params } = ctx()
    const res = await GET(req, { params })

    expect(res.status).toBe(200)
    expect(pveFetchMock).toHaveBeenCalledWith(CONN, '/nodes/pve1/lxc/100/config')
    expect(executeSSHMock).toHaveBeenCalledWith('conn-1', expect.objectContaining({ host: '10.0.0.2' }), asRoot('pct unlock 100'), undefined, { op: 'guest.unlock' })
    expect(sawSourceVmDelete()).toBe(false)
  })

  it('does not delete when the migration finished with problems but completed', async () => {
    pveFetchMock.mockImplementation((_conn: any, path: string) => {
      if (typeof path === 'string') {
        if (path.includes('/status')) {
          return Promise.resolve({
            status: 'stopped',
            exitstatus: 'migration problems',
            type: 'qmigrate',
            id: '100',
            starttime: 1000,
            endtime: 1050,
          })
        }
        if (path.includes('/log')) return Promise.resolve([{ n: 1, t: 'migration status: completed' }])
        if (path.includes('/config')) return Promise.resolve({ name: 'vm100' })
      }
      return Promise.resolve(undefined)
    })

    const { req, params } = ctx()
    const res = await GET(req, { params })

    expect(res.status).toBe(200)
    const body = await readJson<any>(res)
    expect(body.message).toMatch(/Migration completed \(with cleanup warnings\)/)
    expect(sawSourceVmDelete()).toBe(false)
  })

  it('handles an intra-cluster migration where PVE already removed the source config', async () => {
    // Reading the source config 500s with "Configuration file ... does not
    // exist" — detected and handled silently (no unlock, no delete).
    pveFetchMock.mockImplementation((_conn: any, path: string) => {
      if (typeof path === 'string') {
        if (path.includes('/status')) {
          return Promise.resolve({ status: 'stopped', exitstatus: 'OK', type: 'qmigrate', id: '100', starttime: 1000, endtime: 1050 })
        }
        if (path.includes('/log')) return Promise.resolve([])
        if (path.includes('/config')) {
          return Promise.reject(new Error("Configuration file 'nodes/pve1/qemu-server/100.conf' does not exist"))
        }
      }
      return Promise.resolve(undefined)
    })

    const { req, params } = ctx()
    const res = await GET(req, { params })

    expect(res.status).toBe(200)
    expect(executeSSHMock).not.toHaveBeenCalled()
    expect(sawSourceVmDelete()).toBe(false)
  })

  it('skips cleanup when the task id is not a valid vmid', async () => {
    pveFetchMock.mockImplementation((_conn: any, path: string) => {
      if (typeof path === 'string') {
        if (path.includes('/status')) {
          return Promise.resolve({ status: 'stopped', exitstatus: 'OK', type: 'qmigrate', id: 'not-a-vmid', starttime: 1000, endtime: 1050 })
        }
        if (path.includes('/log')) return Promise.resolve([])
        if (path.includes('/config')) return Promise.resolve({ name: 'vm' })
      }
      return Promise.resolve(undefined)
    })

    const { req, params } = ctx()
    const res = await GET(req, { params })

    expect(res.status).toBe(200)
    expect(executeSSHMock).not.toHaveBeenCalled()
    expect(sawSourceVmDelete()).toBe(false)
  })

  it('tolerates a source-VM config read error without deleting', async () => {
    pveFetchMock.mockImplementation((_conn: any, path: string) => {
      if (typeof path === 'string') {
        if (path.includes('/status')) {
          return Promise.resolve({ status: 'stopped', exitstatus: 'OK', type: 'qmigrate', id: '100', starttime: 1000, endtime: 1050 })
        }
        if (path.includes('/log')) return Promise.resolve([])
        if (path.includes('/config')) return Promise.reject(new Error('PVE 500 internal error'))
      }
      return Promise.resolve(undefined)
    })

    const { req, params } = ctx()
    const res = await GET(req, { params })

    expect(res.status).toBe(200)
    expect(sawSourceVmDelete()).toBe(false)
  })

  it('attempts to unlock a locked source VM even when SSH unlock fails, and never deletes', async () => {
    configResult = { name: 'vm100', lock: 'migrate' }
    executeSSHMock.mockResolvedValue({ success: false, error: 'ssh denied' })

    const { req, params } = ctx()
    const res = await GET(req, { params })

    expect(res.status).toBe(200)
    expect(executeSSHMock).toHaveBeenCalledWith('conn-1', expect.objectContaining({ host: '10.0.0.2' }), asRoot('qm unlock 100'), undefined, { op: 'guest.unlock' })
    expect(sawSourceVmDelete()).toBe(false)
  })
})

describe('GET /api/v1/tasks/[connectionId]/[node]/[upid] — progress of a running task', () => {
  const GiB = 1024 ** 3

  function runningTask(type: string, lines: string[]) {
    pveFetchMock.mockImplementation((_conn: any, path: string) => {
      if (typeof path === 'string') {
        if (path.includes('/status')) {
          return Promise.resolve({ status: 'running', type, id: '100', starttime: 1000 })
        }
        if (path.includes('/log')) return Promise.resolve(lines.map((t, i) => ({ n: i + 1, t })))
      }
      return Promise.resolve(undefined)
    })
  }

  async function progressOf(type: string, lines: string[]) {
    runningTask(type, lines)
    const { req, params } = ctx()
    const res = await GET(req, { params })
    expect(res.status).toBe(200)
    return readJson<any>(res)
  }

  describe('migration logs', () => {
    it('parses an online NBD disk transfer line into progress, speed and ETA', async () => {
      const body = await progressOf('qmigrate', [
        "2026-01-23 15:42:29 starting migration of VM 100 to node 'pve2' (10.0.0.3)",
        '2026-01-23 15:42:30 starting storage migration',
        'drive-scsi0: transferred 2.0 GiB of 8.0 GiB (25.00%) in 10s',
      ])

      // 25 % of the bytes, scaled to 95 % to leave room for finalisation
      expect(body.progress).toBe(23.8)
      // 2 GiB in 10 s
      expect(body.speed).toBe('204.8 MiB/s')
      // 6 GiB left at 204.8 MiB/s
      expect(body.eta).toBe('30s')
      expect(body.message).toBe(`Transfer: ${formatSize(2 * GiB)} / ${formatSize(8 * GiB)}`)
    })

    it('parses the live RAM phase from a "migration active" line', async () => {
      const body = await progressOf('qmigrate', [
        '2026-01-23 15:43:00 starting online/live migration on unix:/run/qemu-server/100.migrate',
        '2026-01-23 15:43:01 migration active, transferred 512.0 MiB of 4.0 GiB VM-state, 100.0 MiB/s',
      ])

      expect(body.progress).toBe(11.9)
      expect(body.speed).toBe('100.0 MiB/s')
      expect(body.eta).toBe('36s')
      expect(body.message).toBe(`Transfer: ${formatSize(512 * 1024 ** 2)} / ${formatSize(4 * GiB)}`)
    })

    it('tracks an offline zfs send through its estimate and per-second progress lines', async () => {
      const body = await progressOf('qmigrate', [
        '2026-01-23 16:00:00 starting remote migration of VM 100',
        'full send of rpool/data/vm-100-disk-0@__migration__ estimated size is 10.0G',
        '12:00:01 2.5G rpool/data/vm-100-disk-0@__migration__',
      ])

      expect(body.progress).toBe(23.8)
      expect(body.speed).toBe('')
      expect(body.eta).toBe('')
      expect(body.message).toBe(`Transfer: ${formatSize(2.5 * GiB)} / ${formatSize(10 * GiB)}`)
    })

    it('reports 100 % once PVE logs the successful end', async () => {
      const body = await progressOf('qmigrate', [
        'drive-scsi0: transferred 8.0 GiB of 8.0 GiB (100.00%) in 40s',
        '2026-01-23 15:44:00 migration finished successfully (duration 00:01:31)',
      ])

      expect(body.progress).toBe(100)
      expect(body.message).toBe('Migration completed successfully')
    })
  })

  describe('live migration of a guest with several local disks', () => {
    // Lab 28/12: Proxmox copies one disk after the other, in no particular order.
    const ANNOUNCED = [
      "Allocating volume for drive 'scsi0' on remote storage 'ZFS-Pool'..",
      "Allocating volume for drive 'scsi4' on remote storage 'ZFS-Pool'..",
      "Allocating volume for drive 'efidisk0' on remote storage 'ZFS-Pool'..",
      'starting storage migration',
      'mirror-efidisk0: transferred 528.0 KiB of 528.0 KiB (100.00%) in 1s, ready',
    ]
    const COPYING = 'mirror-scsi4: transferred 2.0 GiB of 3.0 GiB (66.67%) in 1m 20s'
    const CONFIG = {
      memory: '512',
      efidisk0: 'ZFS-Pool:vm-100-disk-0,efitype=4m,size=1M',
      scsi0: 'ZFS-Pool:vm-100-disk-1,size=1G',
      scsi4: 'ZFS-Pool:vm-100-disk-2,size=3G',
    }

    // The config is remembered per task: each test follows its own.
    let n = 0
    async function follow(lines: string[], config: () => Promise<unknown>, polls = 1) {
      runningTask('qmigrate', lines)
      const answer = pveFetchMock.getMockImplementation()
      pveFetchMock.mockImplementation((conn: any, path: string) => path.endsWith('/config') ? config() : answer(conn, path))
      const upid = `UPID:pve1:0000ABCD:00001234:6B00000${n++}:qmigrate:100:root@pam:`
      let body: any
      for (let i = 0; i < polls; i++) {
        const res = await GET(new Request('http://test.local/x'), { params: Promise.resolve({ connectionId: 'conn-1', node: NODE, upid }) })
        body = await readJson<any>(res)
      }
      return { body, configReads: pveFetchMock.mock.calls.filter((c: any[]) => String(c[1]).endsWith('/config')).length }
    }

    it('shows the speed of the disk being copied, past the first minute, not the one of a finished EFI disk', async () => {
      const { body } = await follow([...ANNOUNCED, COPYING], async () => CONFIG)

      // 2 GiB in 80 s
      expect(body.speed).toBe('25.6 MiB/s')
      // 1 GiB of scsi4, scsi0 (1 GiB) and the memory (512 MiB) are left
      expect(body.eta).toBe('1m 40s')
    })

    it('counts the disks still to come and the memory from the start, so the bar never goes back', async () => {
      const { body } = await follow([...ANNOUNCED, COPYING], async () => CONFIG)
      expect(body.message).toBe(`Transfer: ${formatSize(2 * GiB + 528 * 1024)} / ${formatSize(4.5 * GiB + 528 * 1024)}`)
      expect(body.progress).toBe(42.2)

      const next = await follow([
        ...ANNOUNCED, 'mirror-scsi4: transferred 3.0 GiB of 3.0 GiB (100.00%) in 2m, ready',
        'mirror-scsi0: transferred 0.0 B of 1.0 GiB (0.00%) in 0s',
      ], async () => CONFIG)
      expect(next.body.progress).toBe(63.3)
    })

    it('reads the guest configuration once per migration, whatever the number of polls', async () => {
      const { configReads } = await follow([...ANNOUNCED, COPYING], async () => CONFIG, 3)

      expect(configReads).toBe(1)
    })

    it('falls back to the disks the log has shown when the configuration cannot be read', async () => {
      const { body, configReads } = await follow([...ANNOUNCED, COPYING], async () => { throw new Error('PVE 500') }, 2)

      expect(body.message).toBe(`Transfer: ${formatSize(2 * GiB + 528 * 1024)} / ${formatSize(3 * GiB + 528 * 1024)}`)
      expect(body.speed).toBe('25.6 MiB/s')
      expect(configReads).toBe(1)
    })

    it('shows the speed of the memory transfer once it starts, not the one of the disks', async () => {
      const { body } = await follow([
        ...ANNOUNCED, 'mirror-scsi4: transferred 3.0 GiB of 3.0 GiB (100.00%) in 2m, ready',
        'mirror-scsi0: transferred 1.0 GiB of 1.0 GiB (100.00%) in 40s, ready',
        'starting online/live migration on unix:/run/qemu-server/100.migrate',
        'migration active, transferred 128.0 MiB of 512.0 MiB VM-state, 96.0 MiB/s',
      ], async () => CONFIG)

      expect(body.speed).toBe('96.0 MiB/s')
      expect(body.eta).toBe('4s')
    })

    it('has nothing left to transfer once the memory is on the target', async () => {
      const { body } = await follow([
        ...ANNOUNCED, 'mirror-scsi4: transferred 3.0 GiB of 3.0 GiB (100.00%) in 2m, ready',
        'mirror-scsi0: transferred 1.0 GiB of 1.0 GiB (100.00%) in 40s, ready',
        'starting online/live migration on unix:/run/qemu-server/100.migrate',
        'average migration speed: 272.8 MiB/s - downtime 101 ms',
        'migration completed, transferred 192.2 MiB VM-state',
        'migration status: completed',
      ], async () => CONFIG)

      expect(body.message).toBe('Finalizing...')
      expect(body.progress).toBe(99)
      expect(body.eta).toBe('')
    })
  })

  describe('generic task logs', () => {
    it('parses a wget-style download line into percent, speed and ETA', async () => {
      const body = await progressOf('download', [
        'downloading https://cloud.debian.org/images/cloud/bookworm/latest/debian-12-genericcloud-amd64.qcow2 to /var/lib/vz/template/iso/debian-12.img',
        '     0K ........ ........ ........ ........  0% 1.10M 9m30s',
        ' 51200K ........ ........ ........ ........  5% 2.22M 4m16s',
      ])

      expect(body.progress).toBe(5)
      expect(body.speed).toBe('2.22 MiB/s')
      expect(body.eta).toBe('4m16s')
      expect(body.message).toBe('')
    })

    it('parses a "transferred X of Y (N%)" line and a plain speed line', async () => {
      const body = await progressOf('imgcopy', [
        'create full clone of drive scsi0 (local-lvm:vm-100-disk-0)',
        'transferred 1.0 GiB of 4.0 GiB (25.00%)',
        'average rate 110.5 MiB/s',
      ])

      expect(body.progress).toBe(25)
      expect(body.message).toBe('Transfer: 1.0 GiB / 4.0 GiB')
      expect(body.speed).toBe('110.5 MiB/s')
      expect(body.eta).toBe('')
    })

    it('keeps the highest percentage seen across the log', async () => {
      const body = await progressOf('vzdump', [
        'INFO: 40% (1.6 GiB of 4.0 GiB) in 10s',
        'INFO: 12.5% stale line',
      ])

      expect(body.progress).toBe(40)
    })

    it('returns an empty message for a task that reports no progress', async () => {
      const body = await progressOf('vncproxy', [])

      expect(body).toMatchObject({ progress: 0, message: '', speed: '', eta: '' })
    })
  })

  describe('disk and volume moves (roadmap#196)', () => {
    it('an online move reads the newest mirror line, its throughput and what is left', async () => {
      const body = await progressOf('qmmove', [
        'drive mirror is starting for drive-scsi0',
        'mirror-scsi0: transferred 128.0 MiB of 1.0 GiB (12.50%) in 1s',
        'mirror-scsi0: transferred 512.0 MiB of 1.0 GiB (50.00%) in 2s',
      ])

      expect(body.progress).toBe(50)
      expect(body.message).toBe(`Transfer: ${formatSize(512 * 1024 ** 2)} / ${formatSize(GiB)}`)
      expect(body.speed).toBe('256.0 MiB/s')
      expect(body.eta).toBe('2s')
    })

    it('a move that has not copied anything yet reports no progress', async () => {
      const body = await progressOf('move_volume', ['moving volume to storage local-lvm'])

      expect(body).toMatchObject({ progress: 0, message: '', speed: '', eta: '' })
    })

    it('a percentage-only line moves the bar without bytes nor speed', async () => {
      const body = await progressOf('move_volume', ['  1,234,567  45%  12.34MB/s  0:00:10'])

      expect(body).toMatchObject({ progress: 45, message: '', speed: '', eta: '' })
    })
  })
})

describe('GET /api/v1/tasks/[connectionId]/[node]/[upid]?tail=1: progress from the log tail (roadmap#196)', () => {
  /** A log of `count` lines whose last one is `last`, paged like PVE with its `total`. */
  function servedLog(count: number, last: string) {
    pveFetchMock.mockImplementation((_conn: any, path: string, _init: any, opts: any) => {
      if (!path.includes('/log')) return Promise.resolve(undefined)
      const q = new URL(`http://x${path}`).searchParams
      const start = Number(q.get('start'))
      const limit = Number(q.get('limit'))
      const all = Array.from({ length: count }, (_, i) => ({ n: i + 1, t: i === count - 1 ? last : `line ${i}` }))
      const data = all.slice(start, start + limit)
      return Promise.resolve(opts?.envelope ? { data, total: count } : data)
    })
  }

  it('reads only the window after `from`, never the status nor the whole log', async () => {
    servedLog(12, 'mirror-scsi0: transferred 512.0 MiB of 1.0 GiB (50.00%) in 2s')
    const { req, params } = ctx('?tail=1&from=10')
    const res = await GET(req, { params })
    const body = await readJson<any>(res)

    expect(res.status).toBe(200)
    expect(body).toMatchObject({ upid: UPID, total: 12, finished: false })
    expect(body.progress).toMatchObject({ percent: 50, doneBytes: 512 * 1024 ** 2, bytesPerSec: 256 * 1024 ** 2, etaSec: 2 })
    expect(pveFetchMock).toHaveBeenCalledTimes(1)
    expect(pveFetchMock.mock.calls[0][1]).toContain('/log?start=10&limit=50')
  })

  it('says the task ended once the closing line shows', async () => {
    servedLog(3, 'TASK OK')
    const { req, params } = ctx('?tail=1')
    const body = await readJson<any>(await GET(req, { params }))

    expect(body).toMatchObject({ total: 3, finished: true, progress: null })
  })

  it('a bad `from` reads from the first line', async () => {
    servedLog(2, 'transferred 8.0 GiB of 32.0 GiB (25.00%)')
    const { req, params } = ctx('?tail=1&from=abc')
    const body = await readJson<any>(await GET(req, { params }))

    expect(pveFetchMock.mock.calls[0][1]).toContain('/log?start=0&limit=50')
    expect(body.progress.percent).toBe(25)
    // The UPID start time stands in for the copy time of a plain copy.
    expect(body.progress.bytesPerSec).toBeGreaterThan(0)
  })

  it('answers 502 when the log cannot be read', async () => {
    pveFetchMock.mockRejectedValue(new Error('node down'))
    const { req, params } = ctx('?tail=1')
    const res = await GET(req, { params })

    expect(res.status).toBe(502)
    expect((await readJson<any>(res)).error).toContain('node down')
  })

  it('is judged on the same access rules as the full read', async () => {
    checkPermissionMock.mockResolvedValue(new Response(null, { status: 401 }))
    const { req, params } = ctx('?tail=1')
    const res = await GET(req, { params })

    expect(res.status).toBe(401)
    expect(pveFetchMock).not.toHaveBeenCalled()
  })
})

describe('GET /api/v1/tasks/[connectionId]/[node]/[upid]: failure reason (#926)', () => {
  function stoppedTask(exitstatus: string, lines: string[]) {
    pveFetchMock.mockImplementation((_conn: any, path: string) => {
      if (typeof path === 'string') {
        if (path.includes('/status')) {
          return Promise.resolve({ status: 'stopped', exitstatus, type: 'qmigrate', id: '100', starttime: 1000, endtime: 1004 })
        }
        if (path.includes('/log')) return Promise.resolve(lines.map((t, i) => ({ n: i + 1, t })))
      }
      return Promise.resolve(undefined)
    })
  }

  async function body(query = '') {
    const { req, params } = ctx(query)
    const res = await GET(req, { params })
    expect(res.status).toBe(200)
    return readJson<any>(res)
  }

  it('returns the reason Proxmox logged instead of the bare exitstatus', async () => {
    stoppedTask('migration aborted', [
      "2026-09-11 10:00:00 starting migration of VM 100 to node 'pve2' (10.42.0.102)",
      "2026-09-11 10:00:00 ERROR: Problem found while scanning volumes - can't migrate local cdrom 'local:iso/debian.iso'",
      '2026-09-11 10:00:00 aborting phase 1 - cleanup resources',
      "2026-09-11 10:00:01 ERROR: migration aborted (duration 00:00:01): Problem found while scanning volumes - can't migrate local cdrom 'local:iso/debian.iso'",
      'TASK ERROR: migration aborted',
    ])

    const json = await body()

    expect(json.exitstatus).toBe('migration aborted')
    expect(json.failureReason).toBe("Problem found while scanning volumes - can't migrate local cdrom 'local:iso/debian.iso'")
    expect(json.message).toBe(`Failed: ${json.failureReason}`)
    expect(json.logs).toHaveLength(5)
  })

  it('falls back to the exitstatus when the log says nothing', async () => {
    stoppedTask('migration aborted', [])

    const json = await body()

    expect(json.failureReason).toBe('migration aborted')
  })

  it('reads the reason of a migration that finished with problems without completing', async () => {
    stoppedTask('migration problems', [
      "2026-09-11 10:00:03 ERROR: online migrate failure - VM 100 qmp command 'migrate' failed - aborting",
      '2026-09-11 10:00:05 ERROR: migration finished with problems (duration 00:00:05)',
      'TASK ERROR: migration problems',
    ])

    expect((await body()).failureReason).toBe("online migrate failure - VM 100 qmp command 'migrate' failed - aborting")
  })

  it('has no reason for a successful task or one stopped by the user', async () => {
    expect((await body()).failureReason).toBeNull()

    stoppedTask('received interrupt', ['TASK ERROR: received interrupt'])
    expect((await body()).failureReason).toBeNull()
  })

  // Proxmox counts "WARNINGS: n" as a success: the container below was cloned.
  it('reports a task that ended with warnings as done, with what Proxmox warned about', async () => {
    stoppedTask('WARNINGS: 1', ['create full clone of mountpoint rootfs', 'WARN: Systemd 257 detected. You may need to enable nesting.', 'TASK WARNINGS: 1'])

    const expected = {
      exitstatus: 'WARNINGS: 1',
      failureReason: null,
      warning: 'Systemd 257 detected. You may need to enable nesting.',
      message: 'Completed with warnings: Systemd 257 detected. You may need to enable nesting.',
    }

    expect(await body()).toMatchObject(expected)
    expect(await body('?log=0')).toMatchObject({ ...expected, logs: [] })
  })

  it('falls back to the exitstatus for a warning the log does not show, and has none for a clean or a failed task', async () => {
    stoppedTask('WARNINGS: 2', [])
    expect(await body()).toMatchObject({ failureReason: null, warning: 'WARNINGS: 2', message: 'Completed with warnings' })

    stoppedTask('OK', ['TASK OK'])
    expect((await body()).warning).toBeNull()

    stoppedTask('migration aborted', ['WARN: slow link', 'TASK ERROR: migration aborted'])
    expect(await body()).toMatchObject({ warning: null, failureReason: 'migration aborted' })
  })

  it('omits the log lines in summary mode but still extracts the reason', async () => {
    stoppedTask('migration aborted', ['TASK ERROR: CT is locked (backup)'])

    const json = await body('?log=0')

    expect(json.failureReason).toBe('CT is locked (backup)')
    expect(json.logs).toEqual([])
    expect(json.totalLogLines).toBe(1)
  })
})

describe('GET /api/v1/tasks/[connectionId]/[node]/[upid]?log=0: the outcome without the log (roadmap#265)', () => {
  function task(status: Record<string, unknown>) {
    pveFetchMock.mockImplementation((_conn: any, path: string) => {
      if (typeof path === 'string') {
        if (path.includes('/status')) return Promise.resolve({ type: 'qmclone', id: '100', starttime: 1000, ...status })
        if (path.includes('/log')) return Promise.resolve([{ n: 1, t: 'TASK ERROR: clone failed: no space left on device' }])
      }
      return Promise.resolve(undefined)
    })
  }
  const logReads = () => pveFetchMock.mock.calls.filter((c: any[]) => String(c[1]).includes('/log')).length

  async function body(query: string) {
    const { req, params } = ctx(query)
    const res = await GET(req, { params })
    expect(res.status).toBe(200)
    return readJson<any>(res)
  }

  it('does not read the log of a running task', async () => {
    task({ status: 'running' })
    const json = await body('?log=0')
    expect(json.status).toBe('running')
    expect(logReads()).toBe(0)
  })

  it('does not read the log of a task that ended OK', async () => {
    task({ status: 'stopped', exitstatus: 'OK', endtime: 1004 })
    const json = await body('?log=0')
    expect(json.exitstatus).toBe('OK')
    expect(logReads()).toBe(0)
  })

  it('still reads the log of a failed task, for its failure reason', async () => {
    task({ status: 'stopped', exitstatus: 'clone failed', endtime: 1004 })
    const json = await body('?log=0')
    expect(json.failureReason).toContain('no space left on device')
    expect(logReads()).toBe(1)
  })

  it('summary=1 still reads the log of a running task, for the progress the action cards show', async () => {
    task({ status: 'running' })
    await body('?summary=1')
    expect(logReads()).toBe(1)
  })

  it('reads the log as before without the parameter', async () => {
    task({ status: 'running' })
    await body('')
    expect(logReads()).toBe(1)
  })
})

describe('GET /api/v1/tasks/[connectionId]/[node]/[upid]: connection and vDC perimeter', () => {
  const token = {
    kind: 'token', tokenId: 'tok-1', tenantId: 'tenant-v', creatorUserId: 'u1',
    connectionIds: null, scopes: ['vms:power'], permissions: new Set(['vm.view', 'connection.view']),
  }
  const DESTROY_UPID = 'UPID:pve1:0000ABCD:00001234:6A000000:qmdestroy:100:root@pam:'

  function tenantGuests(rows: unknown[]) {
    getTenantInfrastructureScopeMock.mockResolvedValue({ kind: 'iaas', vdcScope: {
      connectionIds: new Set(['conn-1']),
      nodesByConnection: new Map([['conn-1', new Set(['pve1', 'pve2'])]]),
      poolsByConnection: new Map([['conn-1', new Set(['pool-a'])]]),
    } })
    const statusFetch = pveFetchMock.getMockImplementation()
    pveFetchMock.mockImplementation((conn: any, path: string, ...rest: any[]) =>
      path === '/cluster/resources?type=vm' ? Promise.resolve(rows) : statusFetch?.(conn, path, ...rest))
  }

  function tokenGet(upid: string, principal: Record<string, unknown> = token, node = NODE) {
    return GET(new Request('http://test.local/x'), {
      params: Promise.resolve({ connectionId: 'conn-1', node, upid }),
      principal: principal as any,
    })
  }

  function askedProxmoxForTheTask() {
    return pveFetchMock.mock.calls.some((c: any[]) => String(c[1]).includes('/tasks/'))
  }

  async function journalTokenWrite(apiTokenId: string, upid: string) {
    await prismaTest.auditLog.create({ data: {
      id: `audit-${apiTokenId}-${upid.length}`, tenantId: 'tenant-v', timestamp: new Date(), action: 'apitoken.write',
      category: 'api_tokens', apiTokenId, details: { entry: 'vm-delete', upid },
    } })
  }

  /** A backup-job-run line: one vzdump task per node, journaled as upids. */
  async function journalTokenRun(apiTokenId: string, upids: string[]) {
    await prismaTest.auditLog.create({ data: {
      id: `audit-run-${apiTokenId}`, tenantId: 'tenant-v', timestamp: new Date(), action: 'apitoken.write',
      category: 'api_tokens', apiTokenId, details: { entry: 'backup-job-run', upid: null, upids },
    } })
  }

  it('judges a token on the connection of the task', async () => {
    await tokenGet(UPID)
    expect(checkPermissionMock).toHaveBeenCalledWith('connection.view', 'connection', 'conn-1')
  })

  it('hands Proxmox the UPID as Next decoded it, never decoded a second time', async () => {
    const res = await GET(new Request('http://test.local/x'), {
      params: Promise.resolve({ connectionId: 'conn-1', node: NODE, upid: 'UPID:pve1:%41:%:x' }),
    })

    expect(res.status).toBe(200)
    expect(pveFetchMock).toHaveBeenCalledWith(CONN, `/nodes/pve1/tasks/${encodeURIComponent('UPID:pve1:%41:%:x')}/status`)
  })

  it('judges a session on the connection first, then on the guest the UPID names (sessionTaskScope.test.ts)', async () => {
    // A vm-scoped grant never matches a "connection" resource, it matches the VM one (#378).
    checkPermissionMock.mockImplementation(async (_perm: string, resourceType?: string) =>
      resourceType === 'vm' ? null : Response.json({ error: 'Permission denied: connection.view' }, { status: 403 }))
    const { req, params } = ctx()
    const res = await GET(req, { params })
    expect(res.status).toBe(200)
    expect(checkPermissionMock).toHaveBeenCalledWith('connection.view', 'connection', 'conn-1')
    expect(checkPermissionMock).toHaveBeenCalledWith('vm.view', 'vm', 'conn-1:pve1:qemu:100')
  })

  it('a vDC tenant token reads the task of one of its guests, checked on the task node', async () => {
    tenantGuests([{ type: 'qemu', vmid: 100, node: 'pve1', pool: 'pool-a' }])
    const res = await tokenGet(UPID)
    expect(res.status).toBe(200)
    expect(getTenantInfrastructureScopeMock).toHaveBeenCalledWith('tenant-v', { ignoreVdcContext: true })
  })

  it('a vDC tenant token is refused the task of a guest outside its vDC, before Proxmox is asked for it', async () => {
    tenantGuests([
      { type: 'qemu', vmid: 100, node: 'pve1', pool: 'pool-other' },
      { type: 'qemu', vmid: 200, node: 'pve1', pool: 'pool-a' },
    ])
    const res = await tokenGet(UPID)
    expect(res.status).toBe(403)
    expect(await readJson<any>(res)).toEqual({ error: 'Task outside your vDC scope' })
    expect(askedProxmoxForTheTask()).toBe(false)
  })

  it('a vDC tenant token is refused a UPID whose node is not the URL node', async () => {
    tenantGuests([{ type: 'qemu', vmid: 100, node: 'pve1', pool: 'pool-a' }])
    const res = await tokenGet(UPID, token, 'pve2')
    expect(res.status).toBe(403)
    expect(await readJson<any>(res)).toEqual({ error: 'Task outside your vDC scope' })
  })

  it('a vDC tenant token is refused a task that names no guest', async () => {
    tenantGuests([{ type: 'qemu', vmid: 100, node: 'pve1', pool: 'pool-a' }])
    const res = await tokenGet('UPID:pve1:0000ABCD:00001234:6A000000:aptupdate::root@pam:')
    expect(res.status).toBe(403)
    expect(await readJson<any>(res)).toEqual({ error: 'Task outside your vDC scope' })
  })

  it('a task on another node or of no guest is judged on the tenant kind alone, without listing the guests', async () => {
    tenantGuests([{ type: 'qemu', vmid: 100, node: 'pve1', pool: 'pool-a' }])
    expect((await tokenGet(UPID, token, 'pve2')).status).toBe(403)
    expect((await tokenGet('UPID:pve1:0000ABCD:00001234:6A000000:aptupdate::root@pam:')).status).toBe(403)
    expect(pveFetchMock.mock.calls.some((c: any[]) => c[1] === '/cluster/resources?type=vm')).toBe(false)
    getTenantInfrastructureScopeMock.mockResolvedValue({ kind: 'msp', connectionIds: new Set(['conn-1']) })
    expect((await tokenGet(UPID, token, 'pve2')).status).toBe(200)
  })

  it('a vDC tenant token fails closed (503) when its guests cannot be listed or its scope resolved', async () => {
    tenantGuests([])
    pveFetchMock.mockImplementation(() => Promise.reject(new Error('pve down')))
    expect((await tokenGet(UPID)).status).toBe(503)
    getTenantInfrastructureScopeMock.mockRejectedValue(new Error('db down'))
    expect((await tokenGet(UPID)).status).toBe(503)
  })

  describe('a task the token started itself', () => {
    beforeEach(async () => {
      await truncate(['audit_logs'])
      tenantGuests([])
      await journalTokenWrite('tok-1', DESTROY_UPID)
    })

    it('reads the final status of its own vm-delete whose guest no longer exists', async () => {
      const res = await tokenGet(DESTROY_UPID)
      expect(res.status).toBe(200)
    })

    it('its own task is refused when the UPID node is not the URL node', async () => {
      const res = await tokenGet(DESTROY_UPID, token, 'pve2')
      expect(res.status).toBe(403)
      expect(await readJson<any>(res)).toEqual({ error: 'Task outside your vDC scope' })
      expect(askedProxmoxForTheTask()).toBe(false)
    })

    it('fails closed (503, generic message) when its task journal cannot be read', async () => {
      const findFirst = vi.spyOn(prisma.auditLog, 'findFirst').mockRejectedValueOnce(new Error('db down: secret'))
      const res = await tokenGet('UPID:pve1:0000ABCD:00001234:6A000001:vzdump::root@pam:')
      expect(res.status).toBe(503)
      expect(await readJson<any>(res)).toEqual({ error: 'Unable to verify guest vDC scope' })
      findFirst.mockRestore()
    })

    it('another token of the same tenant is refused the same UPID', async () => {
      const res = await tokenGet(DESTROY_UPID, { ...token, tokenId: 'tok-2' })
      expect(res.status).toBe(403)
      expect(askedProxmoxForTheTask()).toBe(false)
    })

    it('polls a vzdump task of a backup job run it started (no vmid in the UPID), never another token', async () => {
      const VZDUMP_PVE1 = 'UPID:pve1:0000ABCD:00001234:6A000001:vzdump::root@pam:'
      const VZDUMP_PVE2 = 'UPID:pve2:0000ABCD:00001234:6A000001:vzdump::root@pam:'
      await journalTokenRun('tok-1', [VZDUMP_PVE1, VZDUMP_PVE2])
      expect((await tokenGet(VZDUMP_PVE1)).status).toBe(200)
      expect((await tokenGet(VZDUMP_PVE2, token, 'pve2')).status).toBe(200)
      const other = await tokenGet(VZDUMP_PVE1, { ...token, tokenId: 'tok-2' })
      expect(other.status).toBe(403)
      expect(await readJson<any>(other)).toEqual({ error: 'Task outside your vDC scope' })
    })
  })

  describe('a vDC tenant session, confined like its tokens', () => {
    const session = { kind: 'session', userId: 'u1', tenantId: 'tenant-v', connectionIds: null }
    const sessionGet = (upid: string, node = NODE) =>
      GET(new Request('http://test.local/x'), { params: Promise.resolve({ connectionId: 'conn-1', node, upid }) })

    /** The audit line the guest deletion writes, with the destroy task it started. */
    async function journalSessionDelete(tenantId: string, upid: string) {
      await prismaTest.auditLog.create({ data: {
        id: `audit-session-${tenantId}`, tenantId, userId: 'u1', timestamp: new Date(), action: 'delete',
        category: 'vms', resourceType: 'qemu', resourceId: '100', details: { node: NODE, connectionId: 'conn-1', upid },
      } })
    }

    beforeEach(async () => {
      await truncate(['audit_logs'])
      principalMock.session = session
    })

    it('is refused the task of a guest outside its vDC, before Proxmox is asked for it', async () => {
      tenantGuests([{ type: 'qemu', vmid: 100, node: 'pve1', pool: 'pool-other' }])
      const res = await sessionGet(UPID)
      expect(res.status).toBe(403)
      expect(await readJson<any>(res)).toEqual({ error: 'Task outside your vDC scope' })
      expect(askedProxmoxForTheTask()).toBe(false)
      expect(getTenantInfrastructureScopeMock).toHaveBeenCalledWith('tenant-v', { ignoreVdcContext: true })
    })

    it('reads the task of one of its guests', async () => {
      tenantGuests([{ type: 'qemu', vmid: 100, node: 'pve1', pool: 'pool-a' }])
      expect((await sessionGet(UPID)).status).toBe(200)
    })

    it('is refused a task that names no guest', async () => {
      tenantGuests([{ type: 'qemu', vmid: 100, node: 'pve1', pool: 'pool-a' }])
      const res = await sessionGet('UPID:pve1:0000ABCD:00001234:6A000000:aptupdate::root@pam:')
      expect(res.status).toBe(403)
      expect(await readJson<any>(res)).toEqual({ error: 'Task outside your vDC scope' })
    })

    it('reads the destroy task its tenant journaled, once the guest is gone', async () => {
      tenantGuests([])
      await journalSessionDelete('tenant-v', DESTROY_UPID)
      expect((await sessionGet(DESTROY_UPID)).status).toBe(200)
      // Not on another node than the one the UPID names.
      expect((await sessionGet(DESTROY_UPID, 'pve2')).status).toBe(403)
    })

    it('is refused a destroy task journaled by another tenant only', async () => {
      tenantGuests([])
      await journalSessionDelete('tenant-other', DESTROY_UPID)
      const res = await sessionGet(DESTROY_UPID)
      expect(res.status).toBe(403)
      expect(askedProxmoxForTheTask()).toBe(false)
    })

    it('is refused a UPID its tenant planted in another audit line', async () => {
      // Some audit lines carry request fields in their details: only the
      // guest deletion's own line, written by the server, proves the task.
      tenantGuests([])
      await prismaTest.auditLog.create({ data: {
        id: 'audit-session-planted', tenantId: 'tenant-v', userId: 'u1', timestamp: new Date(), action: 'update',
        category: 'vms', resourceType: 'qemu', resourceId: '100', details: { upid: DESTROY_UPID, upids: [DESTROY_UPID] },
      } })
      const res = await sessionGet(DESTROY_UPID)
      expect(res.status).toBe(403)
      expect(askedProxmoxForTheTask()).toBe(false)
    })

    it('an MSP tenant session is not confined to vDC guests', async () => {
      getTenantInfrastructureScopeMock.mockResolvedValue({ kind: 'msp', connectionIds: new Set(['conn-1']) })
      expect((await sessionGet(UPID)).status).toBe(200)
      expect((await sessionGet('UPID:pve1:0000ABCD:00001234:6A000000:aptupdate::root@pam:')).status).toBe(200)
    })
  })

  it('provider tokens and sessions are not confined to vDC guests', async () => {
    expect((await tokenGet(UPID)).status).toBe(200)
    const { req, params } = ctx()
    expect((await GET(req, { params })).status).toBe(200)
    expect(pveFetchMock.mock.calls.some((c: any[]) => c[1] === '/cluster/resources?type=vm')).toBe(false)
  })

  it('a token without vms:migrate never releases the source lock of a finished migration', async () => {
    configResult = { name: 'vm100', lock: 'migrate' }
    expect((await tokenGet(UPID)).status).toBe(200)
    expect(executeSSHMock).not.toHaveBeenCalled()
  })

  it('a token with vms:migrate releases it, as a session does', async () => {
    configResult = { name: 'vm100', lock: 'migrate' }
    expect((await tokenGet(UPID, { ...token, scopes: ['vms:migrate'] })).status).toBe(200)
    expect(executeSSHMock).toHaveBeenCalledWith('conn-1', expect.objectContaining({ host: '10.0.0.2' }), asRoot('qm unlock 100'), undefined, { op: 'guest.unlock' })
  })
})

describe('GET /api/v1/tasks/[connectionId]/[node]/[upid]: duration of a finished task (#1225)', () => {
  // PVE's task status has no end time: the route reads it from the node's task list.
  function finishedWithoutEndtime(listed: any) {
    pveFetchMock.mockImplementation((_conn: any, path: string) => {
      if (path.includes('/status')) return Promise.resolve({ status: 'stopped', exitstatus: 'OK', type: 'qmigrate', id: '100', starttime: 1000 })
      if (path.includes('/tasks?source=archive')) return listed
      if (path.includes('/log')) return Promise.resolve([])
      if (path.includes('/config')) return Promise.resolve(configResult)
      return Promise.resolve(undefined)
    })
  }

  async function body() {
    const { req, params } = ctx()

    return readJson<any>(await GET(req, { params }))
  }

  it('takes the end time from the task list, not now', async () => {
    finishedWithoutEndtime(Promise.resolve([{ upid: 'UPID:other', endtime: 9999 }, { upid: UPID, endtime: 1005 }]))

    expect(await body()).toMatchObject({ endtime: 1005, durationSec: 5 })
    expect(pveFetchMock).toHaveBeenCalledWith(CONN, `/nodes/${NODE}/tasks?source=archive&since=1000&until=1000&limit=50`)
  })

  it('falls back to now when the task list cannot say', async () => {
    finishedWithoutEndtime(Promise.reject(new Error('down')))
    const now = Math.floor(Date.now() / 1000)

    const b = await body()

    expect(b.endtime).toBeNull()
    expect(b.durationSec).toBeGreaterThanOrEqual(now - 1000)
  })

  it('does not query the list when the status already has an end time', async () => {
    const { req, params } = ctx()

    expect(await readJson<any>(await GET(req, { params }))).toMatchObject({ durationSec: 50 })
    expect(pveFetchMock.mock.calls.some((c: any[]) => String(c[1]).includes('source=archive'))).toBe(false)
  })
})

describe('GET /api/v1/tasks/[connectionId]/[node]/[upid]: node down, ProxCenter\'s copy (#1225)', () => {
  const stored = {
    upid: UPID,
    connectionId: CONN.id,
    startTime: new Date(1000 * 1000).toISOString(),
    endTime: new Date(1090 * 1000).toISOString(),
    node: NODE,
    type: 'qmigrate',
    guestId: '100',
    user: 'root@pam',
    status: 'migration aborted',
    logTail: '2026-10-28 12:00:00 start migrate\nERROR: storage CephPool not available on target\nTASK ERROR: migration aborted',
  }

  async function body() {
    const { req, params } = ctx()
    const res = await GET(req, { params })

    return { status: res.status, body: await readJson<any>(res) }
  }

  beforeEach(() => {
    findStoredTaskMock.mockReset()
    pveFetchMock.mockImplementation((_conn: any, path: string) =>
      path.includes('/status') ? Promise.reject(new Error('595 no route to host')) : Promise.resolve([]))
  })

  it('answers from the copy, with the end of the log and the failure reason', async () => {
    findStoredTaskMock.mockResolvedValue(stored)

    const { status, body: b } = await body()

    expect(status).toBe(200)
    expect(findStoredTaskMock).toHaveBeenCalledWith(CONN.id, NODE, UPID)
    expect(b).toMatchObject({
      fromHistory: true,
      status: 'stopped',
      exitstatus: 'migration aborted',
      starttime: 1000,
      endtime: 1090,
      durationSec: 90,
      progress: 100,
      totalLogLines: 3,
    })
    expect(b.failureReason).toContain('CephPool not available')
    expect(b.message).toContain('Failed:')
    expect(b.logs[1]).toEqual({ n: 2, t: 'ERROR: storage CephPool not available on target' })
  })

  it('reads a finished task without log, and a task still running when the node fell', async () => {
    findStoredTaskMock.mockResolvedValue({ ...stored, status: 'OK', logTail: '-' })
    expect((await body()).body).toMatchObject({ message: 'Completed successfully', failureReason: null, logs: [], totalLogLines: 0 })

    findStoredTaskMock.mockResolvedValue({ ...stored, status: 'WARNINGS: 1', logTail: '-' })
    expect((await body()).body).toMatchObject({ message: 'Completed with warnings', failureReason: null, warning: 'WARNINGS: 1' })

    findStoredTaskMock.mockResolvedValue({ ...stored, status: '', endTime: null, logTail: undefined })
    expect((await body()).body).toMatchObject({ status: 'unknown', endtime: null, progress: 0, message: '', duration: '' })
  })

  it('keeps the error when the copy does not hold the task', async () => {
    findStoredTaskMock.mockResolvedValue(null)

    expect((await body()).status).toBe(500)
  })
})

describe('GET /api/v1/tasks/[connectionId]/[node]/[upid]: a vDC tenant reads no host name', () => {
  const lines = [
    "starting VM 100 on node 'pve1'",
    "ERROR: storage 'tank' is not available on node 'pve2'",
    'TASK ERROR: start failed on pve2',
  ]

  function failedTask() {
    pveFetchMock.mockImplementation((_conn: any, path: string) => {
      if (path.includes('/status')) return Promise.resolve({ status: 'stopped', exitstatus: 'start failed on pve2', type: 'qmstart', id: '100', starttime: 1000, endtime: 1004 })
      if (path.includes('/log')) return Promise.resolve(lines.map((t, i) => ({ n: i + 1, t })))
      return Promise.resolve(undefined)
    })
  }

  async function body() {
    const { req, params } = ctx()
    const res = await GET(req, { params })
    expect(res.status).toBe(200)
    return readJson<any>(res)
  }

  it('in the log, the exit status, the failure reason or the message; the identifiers it sends back stay whole', async () => {
    failedTask()
    hostNamesMock.mockResolvedValue(['pve1', 'pve2'])

    const json = await body()

    expect(json.logs.map((l: any) => l.t)).toEqual([
      "starting VM 100 on node '(host)'",
      "ERROR: storage 'tank' is not available on node '(host)'",
      'TASK ERROR: start failed on (host)',
    ])
    expect(json.exitstatus).toBe('start failed on (host)')
    expect(json.failureReason).toBe('start failed on (host)')
    expect(json.message).toBe('Failed: start failed on (host)')
    expect(json.upid).toBe(UPID)
    expect(json.node).toBe(NODE)
  })

  it('in the warning either', async () => {
    pveFetchMock.mockImplementation((_conn: any, path: string) => {
      if (path.includes('/status')) return Promise.resolve({ status: 'stopped', exitstatus: 'WARNINGS: 1', type: 'vzclone', id: '100', starttime: 1000, endtime: 1004 })
      if (path.includes('/log')) return Promise.resolve([{ n: 1, t: 'WARN: no nesting on pve2' }])
      return Promise.resolve(undefined)
    })
    hostNamesMock.mockResolvedValue(['pve1', 'pve2'])

    const json = await body()

    expect(json.warning).toBe('no nesting on (host)')
    expect(json.message).toBe('Completed with warnings: no nesting on (host)')
  })

  it('the provider reads the task as Proxmox wrote it', async () => {
    failedTask()

    const json = await body()

    expect(json.logs[1].t).toBe(lines[1])
    expect(json.exitstatus).toBe('start failed on pve2')
  })

  it('nor in the copy served when the host cannot answer', async () => {
    hostNamesMock.mockResolvedValue(['pve1', 'pve2'])
    pveFetchMock.mockImplementation((_conn: any, path: string) =>
      path.includes('/status') ? Promise.reject(new Error('595 no route to host')) : Promise.resolve([]))
    findStoredTaskMock.mockResolvedValue({
      upid: UPID, type: 'qmstart', guestId: '100', user: 'root@pam', status: 'start failed on pve2',
      startTime: '2026-12-06T10:00:00.000Z', endTime: '2026-12-06T10:00:04.000Z', logTail: lines.join('\n'),
    })

    const json = await body()

    expect(json.fromHistory).toBe(true)
    expect(JSON.stringify({ ...json, upid: '', node: '' })).not.toMatch(/pve[12]/)
    expect(json.logs).toHaveLength(3)
  })
})
