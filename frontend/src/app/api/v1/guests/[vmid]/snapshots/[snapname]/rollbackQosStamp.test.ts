/**
 * POST /api/v1/guests/[vmid]/snapshots/[snapname] -- rollback (Finding I1):
 * a snapshot taken before a storage policy existed hands the drive lines
 * back verbatim on rollback, potentially restoring a self-chosen QoS on a
 * now-policied storage. The post-rollback restamp after() block closes
 * this the same way clone/restore already do (via the shared
 * restampGuestDrives helper in driveGuard.ts, kept REAL here so the actual
 * restamp logic runs against the mocked PVE calls).
 */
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

import { callRoute } from '@/__tests__/setup/route-test'

const h = vi.hoisted(() => ({ afterCbs: [] as Array<() => Promise<void>> }))

vi.mock('next/server', async (io) => {
  const actual = await io<typeof import('next/server')>()
  return { ...actual, after: (fn: () => Promise<void>) => { h.afterCbs.push(fn) } }
})

const checkPermissionMock = vi.fn<(...args: any[]) => Promise<Response | null>>()
const getConnectionByIdMock = vi.fn<(id: string) => Promise<any>>()
const pveFetchMock = vi.fn<(...args: any[]) => Promise<any>>()
const getCurrentTenantIdMock = vi.fn<() => Promise<string>>()
const getTenantInfrastructureScopeMock = vi.fn<(...args: any[]) => Promise<any>>()
const waitForTaskMock = vi.fn<(...args: any[]) => Promise<any>>()

vi.mock('@/lib/rbac', () => ({
  checkPermission: checkPermissionMock,
  buildVmResourceId: () => 'res',
  PERMISSIONS: { VM_SNAPSHOT: 'vm.snapshot' },
}))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: getConnectionByIdMock }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: pveFetchMock }))
vi.mock('@/lib/tenant', () => ({ getCurrentTenantId: () => getCurrentTenantIdMock(), DEFAULT_TENANT_ID: 'default' }))
vi.mock('@/lib/tenant/infraScope', () => ({
  getTenantInfrastructureScope: (...a: any[]) => getTenantInfrastructureScopeMock(...a),
}))
const getAllowedNetworksForTenantMock = vi.fn<(...args: any[]) => Promise<any>>()
vi.mock('@/lib/vdc/vnets', async (io) => {
  const actual = await io<typeof import('@/lib/vdc/vnets')>()
  return {
    getAllowedNetworksForTenant: (...a: any[]) => getAllowedNetworksForTenantMock(...a),
    validateNetAgainstScope: actual.validateNetAgainstScope,
    parseBridgeFromNet: actual.parseBridgeFromNet,
  }
})
vi.mock('@/lib/proxmox/tasks', () => ({ waitForTask: (...a: any[]) => waitForTaskMock(...a) }))
vi.mock('@/lib/audit', () => ({ audit: vi.fn() }))

const resolveVdcForTenantMock = vi.fn<(...args: any[]) => Promise<any>>()
const checkAndReserveMock = vi.fn<(...args: any[]) => Promise<any>>()
const releaseMock = vi.fn()
const releaseWhenTaskStopsMock = vi.fn<(...args: any[]) => Promise<void>>()
vi.mock('@/lib/vdc/quota', () => ({
  resolveVdcForTenant: (...a: any[]) => resolveVdcForTenantMock(...a),
  checkAndReserveVdcQuota: (...a: any[]) => checkAndReserveMock(...a),
}))
vi.mock('@/lib/gpu/vdcPending', () => ({ releaseWhenTaskStops: (...a: any[]) => releaseWhenTaskStopsMock(...a) }))

// The prefix reserved to the provider has its own tests (lib/microseg/zoneTags): none here by default.
const { zonePrefixMock } = vi.hoisted(() => ({ zonePrefixMock: vi.fn<(...a: any[]) => Promise<string | null>>(async () => null) }))
vi.mock('@/lib/microseg/zoneTags', async io => ({
  ...(await io<typeof import('@/lib/microseg/zoneTags')>()),
  reservedZonePrefix: (...a: any[]) => zonePrefixMock(...a),
}))

async function loadPost() {
  const mod = await import('./route')
  return mod.POST as Parameters<typeof callRoute>[0]
}

const VM_KEY = 'conn-1:qemu:pve3:101'
const baseParams = { vmid: VM_KEY, snapname: 'pre-policy' }

const gold = { policyId: 'p-gold', name: 'Gold', iopsRd: 5000, iopsWr: 4000, mbpsRd: 500, mbpsWr: null }

/** iaas union scope with the given per-connection allowed storages + tier policies. */
function iaasScope(storages: string[], policies: Record<string, typeof gold> = {}) {
  return {
    kind: 'iaas',
    vdcScope: {
      storagesByConnection: new Map([['conn-1', new Set(storages)]]),
      storagePoliciesByConnection: new Map([['conn-1', new Map(Object.entries(policies))]]),
    },
  }
}

beforeEach(async () => {
  h.afterCbs.length = 0
  zonePrefixMock.mockReset().mockResolvedValue(null)
  ;(await import('@/lib/microseg/zoneTags')).resetZoneTagHolds()
  checkPermissionMock.mockReset().mockResolvedValue(null)
  getConnectionByIdMock.mockReset().mockResolvedValue({ id: 'conn-1' })
  getCurrentTenantIdMock.mockReset().mockResolvedValue('tenant-x')
  getAllowedNetworksForTenantMock.mockReset().mockResolvedValue(null)
  getTenantInfrastructureScopeMock.mockReset().mockResolvedValue({ kind: 'provider' })
  waitForTaskMock.mockReset().mockResolvedValue(undefined)
  resolveVdcForTenantMock.mockReset().mockResolvedValue(null)
  checkAndReserveMock.mockReset().mockResolvedValue({ allowed: true, release: releaseMock })
  releaseMock.mockReset()
  releaseWhenTaskStopsMock.mockReset().mockResolvedValue(undefined)
  pveFetchMock.mockReset().mockImplementation(async (_conn, _path: string, opts?: any) => {
    if (opts?.method === 'POST') return 'UPID:pve3:rollback:101:root@pam:'
    if (opts?.method === 'PUT') return null
    return {}
  })
})

function configPutCall() {
  return pveFetchMock.mock.calls.find(
    (c) => String(c[1]).endsWith('/qemu/101/config') && c[2]?.method === 'PUT',
  )
}

describe('POST rollback: post-rollback QoS restamp (Finding I1)', () => {
  it('iaas: a rolled-back config carrying stale QoS on a policied storage -- restamp PUT captured with the policy caps', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasScope(['ceph-nvme'], { 'ceph-nvme': gold }))
    pveFetchMock.mockImplementation(async (_conn, path: string, opts?: any) => {
      if (opts?.method === 'POST') return 'UPID:pve3:rollback:101:root@pam:'
      if (opts?.method === 'PUT') return null
      if (String(path).endsWith('/qemu/101/config')) {
        return { scsi0: 'ceph-nvme:vm-101-disk-0,size=32G,iops_rd=1' }
      }
      return {}
    })

    const POST = await loadPost()
    const res = await callRoute(POST, { method: 'POST', params: baseParams })
    expect(res.status).toBe(200)

    expect(h.afterCbs.length).toBeGreaterThan(0)
    for (const cb of h.afterCbs) await cb()

    expect(waitForTaskMock).toHaveBeenCalledWith({ id: 'conn-1' }, 'pve3', 'UPID:pve3:rollback:101:root@pam:', { acceptWarnings: true, timeoutMs: 86_400_000 })

    const putCall = configPutCall()
    expect(putCall).toBeTruthy()
    const patch = new URLSearchParams(String(putCall?.[2]?.body))
    expect(patch.get('scsi0')).toBe('ceph-nvme:vm-101-disk-0,size=32G,iops_rd=5000,iops_wr=4000,mbps_rd=500')
  })

  it('no policies on the connection: no restamp after() work scheduled, no PUT', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasScope(['ceph-nvme']))
    const POST = await loadPost()
    const res = await callRoute(POST, { method: 'POST', params: baseParams })
    expect(res.status).toBe(200)
    expect(h.afterCbs.length).toBe(0)
    expect(configPutCall()).toBeUndefined()
  })

  it('lxc rollback: never scheduled, even with policies on the connection', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasScope(['ceph-nvme'], { 'ceph-nvme': gold }))
    const POST = await loadPost()
    const res = await callRoute(POST, {
      method: 'POST',
      params: { vmid: 'conn-1:lxc:pve3:101', snapname: 'pre-policy' },
    })
    expect(res.status).toBe(200)
    expect(h.afterCbs.length).toBe(0)
  })

  it('provider: unchanged, no restamp attempted', async () => {
    getCurrentTenantIdMock.mockResolvedValue('default')
    getTenantInfrastructureScopeMock.mockResolvedValue({ kind: 'provider' })
    pveFetchMock.mockImplementation(async (_conn, path: string, opts?: any) => {
      if (opts?.method === 'POST') return 'UPID:pve3:rollback:101:root@pam:'
      if (opts?.method === 'PUT') return null
      if (String(path).endsWith('/qemu/101/config')) {
        return { scsi0: 'local-lvm:vm-101-disk-0,size=32G,iops_rd=1' }
      }
      return {}
    })

    const POST = await loadPost()
    const res = await callRoute(POST, { method: 'POST', params: baseParams })
    expect(res.status).toBe(200)
    expect(h.afterCbs.length).toBe(0)
  })
})

describe('rollback network scope (revoked VLAN reintroduction)', () => {
  const allowed = () => new Map([['vmbr0', { kind: 'shared' as const, vlanRanges: [{ start: 400, end: 410 }] }]])

  it('refuses a rollback whose snapshot NIC uses a VLAN outside the current pool', async () => {
    getAllowedNetworksForTenantMock.mockResolvedValue(allowed())
    pveFetchMock.mockImplementation(async (_conn, path: string, opts?: any) => {
      if (opts?.method === 'POST') return 'UPID:rollback'
      if (String(path).endsWith('/config')) return { net1: 'virtio,bridge=vmbr0,tag=300' }
      return {}
    })
    const res = await callRoute(await loadPost(), { params: baseParams, body: {} })
    expect(res.status).toBe(403)
    // PVE rollback (the POST) must never be reached.
    expect(pveFetchMock.mock.calls.some(c => c[2]?.method === 'POST')).toBe(false)
  })

  it('allows a rollback whose snapshot NICs are all in the current pool', async () => {
    getAllowedNetworksForTenantMock.mockResolvedValue(allowed())
    pveFetchMock.mockImplementation(async (_conn, path: string, opts?: any) => {
      if (opts?.method === 'POST') return 'UPID:rollback'
      if (String(path).endsWith('/config')) return { net0: 'virtio,bridge=vmbr0,tag=405' }
      return {}
    })
    const res = await callRoute(await loadPost(), { params: baseParams, body: {} })
    expect(res.status).toBe(200)
  })
})

describe('rollback: the NIC firewall flag stays the provider\'s (#1539)', () => {
  const allowed = () => new Map([['vmbr0', { kind: 'shared' as const, vlanRanges: [] }]])
  function configs(snapshot: Record<string, string>, current: Record<string, string>) {
    pveFetchMock.mockImplementation(async (_conn, path: string, opts?: any) => {
      if (opts?.method === 'POST') return 'UPID:rollback'
      if (String(path).includes('/snapshot/')) return snapshot
      if (String(path).endsWith('/config')) return current
      return {}
    })
  }

  it('refuses a rollback that would switch the firewall of a NIC off, before PVE rolls back', async () => {
    getAllowedNetworksForTenantMock.mockResolvedValue(allowed())
    configs({ net0: 'virtio=AA:BB:CC:DD:EE:01,bridge=vmbr0' }, { net0: 'virtio=AA:BB:CC:DD:EE:01,bridge=vmbr0,firewall=1' })

    const res = await callRoute(await loadPost(), { params: baseParams, body: {} })

    expect(res.status).toBe(403)
    expect((await res.json()).error).toContain('net0')
    expect(pveFetchMock.mock.calls.some(c => c[2]?.method === 'POST')).toBe(false)
  })

  it('refuses a rollback that brings back an unfiltered NIC removed since', async () => {
    getAllowedNetworksForTenantMock.mockResolvedValue(allowed())
    configs({ net0: 'virtio,bridge=vmbr0,firewall=1', net1: 'virtio,bridge=vmbr0' }, { net0: 'virtio,bridge=vmbr0,firewall=1' })

    const res = await callRoute(await loadPost(), { params: baseParams, body: {} })

    expect(res.status).toBe(403)
    expect((await res.json()).error).toContain('net1')
  })

  it('lets a rollback through when every NIC keeps its current flag', async () => {
    getAllowedNetworksForTenantMock.mockResolvedValue(allowed())
    configs({ net0: 'virtio=AA:BB:CC:DD:EE:01,bridge=vmbr0' }, { net0: 'virtio=AA:BB:CC:DD:EE:02,bridge=vmbr0' })

    expect((await callRoute(await loadPost(), { params: baseParams, body: {} })).status).toBe(200)
  })

  it('503 when the current configuration cannot be read, nothing rolled back', async () => {
    getAllowedNetworksForTenantMock.mockResolvedValue(allowed())
    pveFetchMock.mockImplementation(async (_conn, path: string, opts?: any) => {
      if (opts?.method === 'POST') return 'UPID:rollback'
      if (String(path).includes('/snapshot/')) return { net0: 'virtio,bridge=vmbr0' }
      throw new Error('PVE down')
    })

    const res = await callRoute(await loadPost(), { params: baseParams, body: {} })

    expect(res.status).toBe(503)
    expect(pveFetchMock.mock.calls.some(c => c[2]?.method === 'POST')).toBe(false)
  })
})

describe('POST rollback: the sizing a snapshot brings back', () => {
  const vdc = { poolName: 'pool-1', quota: { maxVcpus: null, maxRamMb: 16384 }, storagePolicies: [] }
  const rolledBack = () => pveFetchMock.mock.calls.some(c => c[2]?.method === 'POST')
  beforeEach(() => {
    resolveVdcForTenantMock.mockResolvedValue(vdc)
    pveFetchMock.mockImplementation(async (_conn, path: string, opts?: any) => {
      if (opts?.method === 'POST') return 'UPID:pve3:rollback:101:root@pam:'
      return String(path).endsWith('/snapshot/pre-policy/config') ? { memory: '16000', cores: 4 } : { memory: '256', cores: 1 }
    })
  })

  it('409: a vDC that no longer has room for it', async () => {
    checkAndReserveMock.mockResolvedValue({ allowed: false, violations: ['RAM'], release: releaseMock })
    const res = await callRoute(await loadPost(), { method: 'POST', params: baseParams })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'Quota exceeded', violations: ['RAM'] })
    expect(rolledBack()).toBe(false)
  })

  it('reserves the sizing of the snapshot until the rollback ends', async () => {
    expect((await callRoute(await loadPost(), { method: 'POST', params: baseParams })).status).toBe(200)
    expect(checkAndReserveMock).toHaveBeenCalledWith('conn-1', 'pool-1', vdc.quota, { type: 'config', target: { vcpus: 4, ramMb: 16000 } }, undefined, 'pve3', '101')
    expect(releaseWhenTaskStopsMock).toHaveBeenCalledWith({ id: 'conn-1' }, 'UPID:pve3:rollback:101:root@pam:', 'pve3', releaseMock)
    expect(releaseMock).not.toHaveBeenCalled()
  })

  it('reads nothing more for the provider, nor for a vDC without a vCPU or RAM limit', async () => {
    resolveVdcForTenantMock.mockResolvedValue({ ...vdc, quota: { maxVcpus: null, maxRamMb: null } })
    expect((await callRoute(await loadPost(), { method: 'POST', params: baseParams })).status).toBe(200)
    getCurrentTenantIdMock.mockResolvedValue('default')
    expect((await callRoute(await loadPost(), { method: 'POST', params: baseParams })).status).toBe(200)
    expect(checkAndReserveMock).not.toHaveBeenCalled()
  })
})

describe('POST rollback: the devices of the host a snapshot names', () => {
  let snapshot: Record<string, unknown>
  let current: Record<string, unknown>
  const rollBack = async (vmid = VM_KEY) => (await callRoute(await loadPost(), { method: 'POST', params: { ...baseParams, vmid } })).status
  const rolledBack = () => pveFetchMock.mock.calls.some(c => c[2]?.method === 'POST')
  beforeEach(() => {
    current = { cores: 1 }
    resolveVdcForTenantMock.mockResolvedValue({ poolName: 'pool-1', quota: null, storagePolicies: [] })
    pveFetchMock.mockImplementation(async (_conn, path: string, opts?: any) => {
      if (opts?.method === 'POST') return 'UPID:pve3:rollback:101:root@pam:'
      return String(path).includes('/snapshot/') ? snapshot : current
    })
  })

  it.each([{ usb0: 'mapping=dongle' }, { hostpci0: 'mapping=gpu' }, { hostpci1: '0000:03:00' }, { args: '-device x' }])('403 on %j the guest no longer has', async (line) => {
    snapshot = { cores: 1, ...line }
    expect(await rollBack()).toBe(403)
    expect(rolledBack()).toBe(false)
    current = { cores: 1, ...line }
    expect(await rollBack()).toBe(200)
  })

  it('403 on a device or a host folder a container no longer has', async () => {
    const ct = 'conn-1:lxc:pve3:101'
    for (const line of [{ dev0: '/dev/ttyUSB0' }, { mp0: '/srv/data,mp=/data' }]) {
      snapshot = { cores: 1, ...line }
      expect(await rollBack(ct)).toBe(403)
    }
    snapshot = { cores: 1, mp0: 'gold:vm-101-disk-1,mp=/data,size=8G' }
    expect(await rollBack(ct)).toBe(200)
  })

  it('leaves what names no device, and the provider, alone', async () => {
    snapshot = { cores: 1, usb0: 'spice', serial0: 'socket' }
    expect(await rollBack()).toBe(200)
    snapshot = { cores: 1, usb0: 'mapping=dongle' }
    resolveVdcForTenantMock.mockResolvedValue(null)
    expect(await rollBack()).toBe(200)
  })
})

describe('rollback: a snapshot NIC without a tag on a VLAN-aware shared bridge', () => {
  let nicsHeld: typeof import('@/lib/vdc/nicHold').nicsHeld
  beforeEach(async () => {
    const hold = await import('@/lib/vdc/nicHold')
    nicsHeld = hold.nicsHeld
    hold.resetNicHolds()
  })

  for (const type of ['qemu', 'lxc']) {
    it(`is limited to the native VLAN once the rollback ended (${type})`, async () => {
      getAllowedNetworksForTenantMock.mockResolvedValue(new Map([['vmbr0', { kind: 'shared' as const, vlanRanges: [{ start: 100, end: 199 }] }]]))
      pveFetchMock.mockImplementation(async (_conn, path: string, opts?: any) => {
        if (opts?.method === 'POST') {
          // Held before Proxmox is asked: the task may end at once.
          expect(nicsHeld('conn-1', '101')).toBe('pending')
          return 'UPID:rollback'
        }
        if (opts?.method === 'PUT') return null
        if (path === '/nodes/pve3/network') return [{ iface: 'vmbr0', type: 'bridge', bridge_vlan_aware: 1 }]
        return { net0: 'virtio,bridge=vmbr0' }
      })
      const res = await callRoute(await loadPost(), { params: { ...baseParams, vmid: `conn-1:${type}:pve3:101` }, body: {} })
      expect(res.status).toBe(200)
      expect(nicsHeld('conn-1', '101')).toBe('pending')
      for (const cb of h.afterCbs) await cb()
      expect(nicsHeld('conn-1', '101')).toBeNull()

      const put = pveFetchMock.mock.calls.find(c => c[1] === `/nodes/pve3/${type}/101/config` && c[2]?.method === 'PUT')
      expect(new URLSearchParams(String(put?.[2]?.body)).get('net0')).toBe('virtio,bridge=vmbr0,tag=1')
    })
  }

  it('is refused when the snapshot holds the RAM: the VM would resume before it is limited', async () => {
    getAllowedNetworksForTenantMock.mockResolvedValue(new Map([['vmbr0', { kind: 'shared' as const, vlanRanges: [] }]]))
    let net0 = 'virtio,bridge=vmbr0'
    pveFetchMock.mockImplementation(async (_conn, path: string, opts?: any) => {
      if (opts?.method === 'POST') return 'UPID:rollback'
      if (path === '/nodes/pve3/network') return [{ iface: 'vmbr0', type: 'bridge', bridge_vlan_aware: 1 }]
      return { net0, vmstate: 'local:vm-101-state-s1' }
    })
    const res = await callRoute(await loadPost(), { params: baseParams, body: {} })
    expect(res.status).toBe(403)
    expect((await res.json()).error).toContain('net0')
    expect(pveFetchMock.mock.calls.some(c => c[2]?.method === 'POST')).toBe(false)

    net0 = 'virtio,bridge=vmbr0,tag=1'
    expect((await callRoute(await loadPost(), { params: baseParams, body: {} })).status).toBe(200)
  })

  it.each([
    [400, null],
    [undefined, 'failed'],
  ])('frees the guest only when Proxmox refused the rollback (status %s)', async (statusCode, held) => {
    getAllowedNetworksForTenantMock.mockResolvedValue(new Map([['vmbr0', { kind: 'shared' as const, vlanRanges: [] }]]))
    pveFetchMock.mockImplementation(async (_conn, _path: string, opts?: any) => {
      if (opts?.method === 'POST') throw Object.assign(new Error('no answer'), { statusCode })
      return { net0: 'virtio,bridge=vmbr0,tag=1' }
    })
    expect((await callRoute(await loadPost(), { params: baseParams, body: {} })).status).toBe(500)
    expect(nicsHeld('conn-1', '101')).toBe(held)
  })

  describe('of a guest under high availability', () => {
    let net0: string
    let ha: unknown
    const rollback = async () => callRoute(await loadPost(), { params: baseParams, body: {} })
    beforeEach(() => {
      net0 = 'virtio,bridge=vmbr0'
      ha = [{ sid: 'vm:101', state: 'started' }]
      getAllowedNetworksForTenantMock.mockResolvedValue(new Map([['vmbr0', { kind: 'shared' as const, vlanRanges: [] }]]))
      pveFetchMock.mockImplementation(async (_conn, path: string, opts?: any) => {
        if (opts?.method === 'POST') return 'UPID:rollback'
        if (path === '/nodes/pve3/network') return [{ iface: 'vmbr0', type: 'bridge', bridge_vlan_aware: 1 }]
        if (path === '/cluster/ha/resources') {
          if (ha instanceof Error) throw ha
          return ha
        }
        return { net0 }
      })
    })

    it('is refused: HA would start it before it is limited', async () => {
      const res = await rollback()
      expect(res.status).toBe(403)
      expect((await res.json()).error).toContain('net0')
      expect(pveFetchMock.mock.calls.some(c => c[2]?.method === 'POST')).toBe(false)
    })

    it('is refused too when HA cannot be read', async () => {
      ha = new Error('timeout')
      expect((await rollback()).status).toBe(503)
    })

    it('is let through when HA keeps it stopped, or the snapshot is limited already', async () => {
      ha = [{ sid: 'vm:101', state: 'stopped' }, { sid: 'ct:101', state: 'started' }]
      expect((await rollback()).status).toBe(200)
      ha = [{ sid: 'vm:101' }]
      net0 = 'virtio,bridge=vmbr0,tag=1'
      expect((await rollback()).status).toBe(200)
    })
  })
})

describe('a rollback of a tenant keeps the micro-segmentation zone the guest has now', () => {
  const guest = (snapshotTags: string, tags: string) => {
    zonePrefixMock.mockResolvedValue('zone-')
    let current = tags
    pveFetchMock.mockImplementation(async (_c, path: string, opts?: any) => {
      if (opts?.method === 'POST') { current = snapshotTags; return 'UPID:pve3:rollback:101:root@pam:' }
      if (opts?.method === 'PUT') return null
      return { tags: path.includes('/snapshot/') ? snapshotTags : current }
    })
  }
  const tagWrites = () => pveFetchMock.mock.calls.filter(c => c[2]?.method === 'PUT').map(c => new URLSearchParams(c[2].body)).filter(b => b.has('tags') || b.get('delete') === 'tags').map(b => b.get('tags') ?? '')
  const rollback = async () => {
    const res = await callRoute(await loadPost(), { method: 'POST', params: baseParams })
    for (const cb of h.afterCbs) await cb()
    return res
  }

  it('takes off the zone of the snapshot, and puts back the current one', async () => {
    guest('prod;zone-db', 'prod;zone-web')
    expect((await rollback()).status).toBe(200)
    expect(tagWrites()).toEqual(['prod;zone-web'])
  })

  it('writes nothing when the zone is the same', async () => {
    guest('old;zone-web', 'prod;zone-web')
    expect((await rollback()).status).toBe(200)
    expect(tagWrites()).toEqual([])
  })

  it('does not start when the tags cannot be read', async () => {
    zonePrefixMock.mockResolvedValue('zone-')
    pveFetchMock.mockImplementation(async (_c, _p, opts?: any) => { if (opts?.method) return 'UPID'; throw new Error('timeout') })
    expect((await rollback()).status).toBe(503)
    expect(pveFetchMock.mock.calls.some(c => c[2]?.method === 'POST')).toBe(false)
  })
})

describe('a rollback keeps the CPU settings the vDC locks', () => {
  const policy = { cpuModelMode: 'selected', cpuAllowedModels: ['x86-64-v2-AES'], cpuDefaultModel: null, cpuAdvancedSettings: false }
  const rollback = async (type: string, computePolicy: object, before: object, snapshot: object) => {
    resolveVdcForTenantMock.mockResolvedValue({ poolName: 'pool-1', quota: null, storagePolicies: [], computePolicy })
    let current = before
    pveFetchMock.mockImplementation(async (_c, path: string, opts?: any) => {
      if (opts?.method === 'POST') { current = snapshot; return 'UPID:pve3:rollback:101:root@pam:' }
      if (opts?.method === 'PUT') return null
      return path.includes('/snapshot/') ? snapshot : current
    })
    const res = await callRoute(await loadPost(), { method: 'POST', params: { ...baseParams, vmid: `conn-1:${type}:pve3:101` } })
    expect(res.status).toBe(200)
    for (const cb of h.afterCbs) await cb()
    return pveFetchMock.mock.calls.filter(c => c[2]?.method === 'PUT').map(c => [c[1], Object.fromEntries(new URLSearchParams(c[2].body))])
  }

  it('puts the limit, the units, NUMA and the model of a VM back', async () => {
    const now = { cpulimit: '1', cpuunits: 50, cpu: 'x86-64-v2-AES', numa: 0 }
    expect(await rollback('qemu', policy, now, { cpu: 'host,flags=+aes', numa: 1 })).toEqual([
      ['/nodes/pve3/qemu/101/config', { cpulimit: '1', cpuunits: '50', cpu: 'x86-64-v2-AES', delete: 'numa' }],
    ])
  })

  it('puts the limit and the units of a container back', async () => {
    expect(await rollback('lxc', policy, { cpulimit: '1', cpuunits: 50 }, {})).toEqual([['/nodes/pve3/lxc/101/config', { cpulimit: '1', cpuunits: '50' }]])
  })

  it('lets them come back where the tenant may set them', async () => {
    const open = { ...policy, cpuModelMode: 'unrestricted', cpuAdvancedSettings: true }
    expect(await rollback('qemu', open, { cpulimit: '1' }, { cpu: 'host' })).toEqual([])
  })
})
