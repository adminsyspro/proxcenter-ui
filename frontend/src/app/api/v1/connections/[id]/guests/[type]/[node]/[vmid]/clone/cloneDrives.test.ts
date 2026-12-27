/**
 * Task 11: clone route hardening (spec §5.3).
 *  - Preflight: `body.storage` must be an authorised storage for iaas
 *    tenants, checked once against the union scope before any PVE call.
 *  - Metering: full clones meter per-disk `size=` against the target
 *    storage (or each disk's own storage when `body.storage` is unset).
 *    PVE forces a full clone for a non-template source regardless of the
 *    `full` param, and a linked clone counts at its virtual size, as the
 *    usage does once it exists.
 *  - Post-clone: a dedicated after() block restamps QoS on the clone's DATA
 *    disks whose storage carries a tier policy, gated on a non-empty
 *    policies map, and PUTs only if something actually changed.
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

// Capture the after() callbacks so the test can drive the post-clone work.
const h = vi.hoisted(() => ({
  afterCbs: [] as Array<() => Promise<void>>,
}))

vi.mock('next/server', async (io) => {
  const actual = await io<typeof import('next/server')>()
  return { ...actual, after: (fn: () => Promise<void>) => { h.afterCbs.push(fn) } }
})

const checkPermissionMock = vi.fn<(...args: any[]) => Promise<Response | null>>()
const getConnectionByIdMock = vi.fn<(id: string) => Promise<any>>()
const pveFetchMock = vi.fn<(...args: any[]) => Promise<any>>()
const resolveVdcForTenantMock = vi.fn<(...args: any[]) => Promise<any>>()
const checkVdcQuotaMock = vi.fn<(...args: any[]) => Promise<any>>()
const releaseQuotaMock = vi.fn()
const getAllowedNetworksForTenantMock = vi.fn<(...args: any[]) => Promise<any>>()
const resolveSubnetForBridgeMock = vi.fn<(...args: any[]) => Promise<any>>()
const syncIpamForVmConfigMock = vi.fn<(...args: any[]) => Promise<any>>()
const waitForTaskMock = vi.fn<(...args: any[]) => Promise<any>>()
const getTenantInfrastructureScopeMock = vi.fn<(...args: any[]) => Promise<any>>()

vi.mock('@/lib/rbac', () => ({
  checkPermission: checkPermissionMock,
  buildVmResourceId: () => 'res',
  PERMISSIONS: { VM_CLONE: 'vm.clone' },
}))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: getConnectionByIdMock }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: pveFetchMock }))
vi.mock('@/lib/cache/guestSetRefresh', () => ({ refreshCachedGuests: vi.fn() }))
vi.mock('@/lib/tenant', () => ({ getCurrentTenantId: async () => 'tenant-1' }))
vi.mock('@/lib/vdc/quota', () => ({
  resolveVdcForTenant: resolveVdcForTenantMock,
  checkVdcQuota: checkVdcQuotaMock,
  // The creation paths reserve what they are admitted for (roadmap#265): same
  // check, same arguments, plus the VMID and a release handle.
  checkAndReserveVdcQuota: async (...a: any[]) => ({ ...(await checkVdcQuotaMock(...a.slice(0, 6))), release: releaseQuotaMock }),
}))
vi.mock('@/lib/vdc/vnets', async (io) => {
  const actual = await io<typeof import('@/lib/vdc/vnets')>()
  return {
    getAllowedNetworksForTenant: getAllowedNetworksForTenantMock,
    validateNetAgainstScope: actual.validateNetAgainstScope,
    parseBridgeFromNet: actual.parseBridgeFromNet,
    resolveSubnetForBridge: resolveSubnetForBridgeMock,
  }
})
vi.mock('@/lib/vdc/ipamSync', () => ({ syncIpamForVmConfig: syncIpamForVmConfigMock }))
vi.mock('@/lib/vdc/ipam', () => ({ releaseAllocationsForVm: vi.fn() }))
vi.mock('@/lib/proxmox/tasks', () => ({ waitForTask: waitForTaskMock }))
vi.mock('@/lib/audit', () => ({ audit: vi.fn() }))
vi.mock('@/lib/tenant/infraScope', () => ({
  getTenantInfrastructureScope: (...a: any[]) => getTenantInfrastructureScopeMock(...a),
}))
const { checkVmidAgainstTenantRangeMock } = vi.hoisted(() => ({ checkVmidAgainstTenantRangeMock: vi.fn() }))
vi.mock('@/lib/tenant/vmidRange', () => ({ checkVmidAgainstTenantRange: (...a: any[]) => checkVmidAgainstTenantRangeMock(...a) }))

const tenantAddsGpuMock = vi.fn<(...args: any[]) => Promise<string>>()
vi.mock('@/lib/gpu/vdcGuard', async io => ({ ...(await io<typeof import('@/lib/gpu/vdcGuard')>()), tenantAddsGpu: (...a: any[]) => tenantAddsGpuMock(...a) }))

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

const baseParams = { id: 'conn-1', type: 'qemu', node: 'pve3', vmid: '100' }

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

function cloneCallBody() {
  const call = pveFetchMock.mock.calls.find(
    (c) => String(c[1]).endsWith('/clone') && c[2]?.method === 'POST',
  )
  return new URLSearchParams(String(call?.[2]?.body ?? ''))
}

beforeEach(() => {
  h.afterCbs.length = 0
  tenantAddsGpuMock.mockReset().mockResolvedValue('none')
  checkPermissionMock.mockReset().mockResolvedValue(null)
  getConnectionByIdMock.mockReset().mockResolvedValue({ id: 'conn-1' })
  resolveVdcForTenantMock.mockReset().mockResolvedValue(null)
  checkVdcQuotaMock.mockReset().mockResolvedValue({ allowed: true })
  getAllowedNetworksForTenantMock.mockReset().mockResolvedValue(null)
  resolveSubnetForBridgeMock.mockReset().mockResolvedValue(null)
  syncIpamForVmConfigMock.mockReset().mockResolvedValue({ bodyOverrides: {}, rollback: vi.fn() })
  waitForTaskMock.mockReset().mockResolvedValue(undefined)
  checkVmidAgainstTenantRangeMock.mockReset().mockResolvedValue({ ok: true })
  getTenantInfrastructureScopeMock.mockReset().mockResolvedValue({ kind: 'provider' })
  // Default: config reads return an empty config (no disks, no NICs), clone
  // POST returns a UPID.
  pveFetchMock.mockReset().mockImplementation(async (_conn, _path, opts?: any) => {
    if (opts?.method === 'POST') return 'UPID:pve3:0000A1B2:00C0FFEE:6726A000:qmclone:100:root@pam:'
    if (opts?.method === 'PUT') return null
    return {}
  })
})

describe('POST clone: target storage scope (spec §5.3)', () => {
  it('403: an out-of-scope body.storage never reaches the PVE clone', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasScope(['ceph-nvme', 'ceph-hdd']))
    const POST = await loadPost()
    const res = await callRoute(POST, {
      params: baseParams,
      body: { newid: 101, full: true, storage: 'local-lvm' },
    })
    expect(res.status).toBe(403)
    const json = (await res.json()) as { error: string }
    expect(json.error).toContain('local-lvm')
    // No PVE call at all before the storage check, not merely "no clone POST":
    // the source vmConfig read, the pool listing, none of it should fire.
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  it('200: an in-scope body.storage is accepted', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasScope(['ceph-nvme', 'ceph-hdd']))
    const POST = await loadPost()
    const res = await callRoute(POST, {
      params: baseParams,
      body: { newid: 101, full: true, storage: 'ceph-nvme' },
    })
    expect(res.status).toBe(200)
  })
})

describe('POST clone: per-tier storage metering (spec §5.3)', () => {
  const sourceConfig = {
    scsi0: 'ceph-hdd:vm-100-disk-0,size=32G',
    ide2: 'local:iso/x.iso,media=cdrom',
  }

  it('full clone WITH body.storage: meters against the target storage, cdrom ignored', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasScope(['ceph-nvme', 'ceph-hdd']))
    resolveVdcForTenantMock.mockResolvedValue({ poolName: 'pool-x', quota: null, storagePolicies: [] })
    pveFetchMock.mockImplementation(async (_conn, path: string, opts?: any) => {
      if (opts?.method === 'POST') return 'UPID:pve3:0000A1B2:00C0FFEE:6726A000:qmclone:100:root@pam:'
      if (opts?.method === 'PUT') return null
      if (String(path).endsWith('/qemu/100/config')) return sourceConfig
      return {}
    })

    const POST = await loadPost()
    const res = await callRoute(POST, {
      params: baseParams,
      body: { newid: 101, full: true, storage: 'ceph-nvme' },
    })
    expect(res.status).toBe(200)

    expect(checkVdcQuotaMock).toHaveBeenCalled()
    const operation = checkVdcQuotaMock.mock.calls[0][3]
    expect(operation.addStorageMb).toBe(32768)
    expect(operation.addStorageMbByStorage).toEqual({ 'ceph-nvme': 32768 })
  })

  it('full clone WITHOUT body.storage: meters against each disk\'s own storage', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasScope(['ceph-nvme', 'ceph-hdd']))
    resolveVdcForTenantMock.mockResolvedValue({ poolName: 'pool-x', quota: null, storagePolicies: [] })
    pveFetchMock.mockImplementation(async (_conn, path: string, opts?: any) => {
      if (opts?.method === 'POST') return 'UPID:pve3:0000A1B2:00C0FFEE:6726A000:qmclone:100:root@pam:'
      if (opts?.method === 'PUT') return null
      if (String(path).endsWith('/qemu/100/config')) return sourceConfig
      return {}
    })

    const POST = await loadPost()
    const res = await callRoute(POST, { params: baseParams, body: { newid: 101, full: true } })
    expect(res.status).toBe(200)

    const operation = checkVdcQuotaMock.mock.calls[0][3]
    expect(operation.addStorageMb).toBe(32768)
    expect(operation.addStorageMbByStorage).toEqual({ 'ceph-hdd': 32768 })
  })

  const multiStorageSourceConfig = {
    scsi0: 'ceph-hdd:vm-100-disk-0,size=32G',
    virtio1: 'ceph-nvme:vm-100-disk-1,size=8G',
    ide2: 'local:iso/x.iso,media=cdrom',
  }

  it('full clone WITH body.storage, two disks on DIFFERENT source storages: both meter against the target storage', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasScope(['ceph-nvme', 'ceph-hdd']))
    resolveVdcForTenantMock.mockResolvedValue({ poolName: 'pool-x', quota: null, storagePolicies: [] })
    pveFetchMock.mockImplementation(async (_conn, path: string, opts?: any) => {
      if (opts?.method === 'POST') return 'UPID:pve3:0000A1B2:00C0FFEE:6726A000:qmclone:100:root@pam:'
      if (opts?.method === 'PUT') return null
      if (String(path).endsWith('/qemu/100/config')) return multiStorageSourceConfig
      return {}
    })

    const POST = await loadPost()
    const res = await callRoute(POST, {
      params: baseParams,
      body: { newid: 101, full: true, storage: 'ceph-nvme' },
    })
    expect(res.status).toBe(200)

    const operation = checkVdcQuotaMock.mock.calls[0][3]
    expect(operation.addStorageMb).toBe(40960)
    expect(operation.addStorageMbByStorage).toEqual({ 'ceph-nvme': 40960 })
  })

  it('full clone WITHOUT body.storage, two disks on DIFFERENT source storages: each meters its own storage', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasScope(['ceph-nvme', 'ceph-hdd']))
    resolveVdcForTenantMock.mockResolvedValue({ poolName: 'pool-x', quota: null, storagePolicies: [] })
    pveFetchMock.mockImplementation(async (_conn, path: string, opts?: any) => {
      if (opts?.method === 'POST') return 'UPID:pve3:0000A1B2:00C0FFEE:6726A000:qmclone:100:root@pam:'
      if (opts?.method === 'PUT') return null
      if (String(path).endsWith('/qemu/100/config')) return multiStorageSourceConfig
      return {}
    })

    const POST = await loadPost()
    const res = await callRoute(POST, { params: baseParams, body: { newid: 101, full: true } })
    expect(res.status).toBe(200)

    const operation = checkVdcQuotaMock.mock.calls[0][3]
    expect(operation.addStorageMb).toBe(40960)
    expect(operation.addStorageMbByStorage).toEqual({ 'ceph-hdd': 32768, 'ceph-nvme': 8192 })
  })

  it('non-template source without `full`: metered anyway (PVE forces a full clone)', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasScope(['ceph-nvme', 'ceph-hdd']))
    resolveVdcForTenantMock.mockResolvedValue({ poolName: 'pool-x', quota: null, storagePolicies: [] })
    pveFetchMock.mockImplementation(async (_conn, path: string, opts?: any) => {
      if (opts?.method === 'POST') return 'UPID:pve3:0000A1B2:00C0FFEE:6726A000:qmclone:100:root@pam:'
      if (opts?.method === 'PUT') return null
      // template is absent/0: a real VM, not a template.
      if (String(path).endsWith('/qemu/100/config')) return sourceConfig
      return {}
    })

    const POST = await loadPost()
    const res = await callRoute(POST, { params: baseParams, body: { newid: 101 } })
    expect(res.status).toBe(200)

    const operation = checkVdcQuotaMock.mock.calls[0][3]
    expect(operation.addStorageMb).toBe(32768)
    expect(operation.addStorageMbByStorage).toEqual({ 'ceph-hdd': 32768 })
  })

  it('linked clone (template source, `full` falsy): counts at its virtual size, on its own storage', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasScope(['ceph-nvme', 'ceph-hdd']))
    resolveVdcForTenantMock.mockResolvedValue({ poolName: 'pool-x', quota: null, storagePolicies: [] })
    pveFetchMock.mockImplementation(async (_conn, path: string, opts?: any) => {
      if (opts?.method === 'POST') return 'UPID:pve3:0000A1B2:00C0FFEE:6726A000:qmclone:100:root@pam:'
      if (opts?.method === 'PUT') return null
      if (String(path).endsWith('/qemu/100/config')) return { ...sourceConfig, template: 1 }
      return {}
    })

    const POST = await loadPost()
    const res = await callRoute(POST, { params: baseParams, body: { newid: 101, full: false } })
    expect(res.status).toBe(200)

    const operation = checkVdcQuotaMock.mock.calls[0][3]
    expect(operation.addStorageMb).toBe(32768)
    expect(operation.addStorageMbByStorage).toEqual({ 'ceph-hdd': 32768 })
  })
})

describe('POST clone: post-clone QoS restamp (spec §5.3)', () => {
  it('restamps a clone DATA disk whose storage carries a tier policy (PUT captured)', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasScope(['ceph-nvme'], { 'ceph-nvme': gold }))
    resolveVdcForTenantMock.mockResolvedValue(null) // no vDC quota needed for this assertion
    pveFetchMock.mockImplementation(async (_conn, path: string, opts?: any) => {
      if (opts?.method === 'POST') return 'UPID:pve3:0000A1B2:00C0FFEE:6726A000:qmclone:100:root@pam:'
      if (opts?.method === 'PUT') return null
      if (String(path).endsWith('/qemu/100/config')) return {} // source: irrelevant here
      if (String(path).endsWith('/qemu/101/config')) return { scsi0: 'ceph-nvme:vm-101-disk-0' }
      return {}
    })

    const POST = await loadPost()
    const res = await callRoute(POST, { params: baseParams, body: { newid: 101, full: true } })
    expect(res.status).toBe(200)

    expect(h.afterCbs.length).toBeGreaterThan(0)
    for (const cb of h.afterCbs) await cb()

    expect(waitForTaskMock).toHaveBeenCalledWith({ id: 'conn-1' }, 'pve3', 'UPID:pve3:0000A1B2:00C0FFEE:6726A000:qmclone:100:root@pam:', { acceptWarnings: true, timeoutMs: 86_400_000 })

    const putCall = pveFetchMock.mock.calls.find(
      (c) => String(c[1]).endsWith('/qemu/101/config') && c[2]?.method === 'PUT',
    )
    expect(putCall).toBeTruthy()
    const patch = new URLSearchParams(String(putCall?.[2]?.body))
    expect(patch.get('scsi0')).toBe('ceph-nvme:vm-101-disk-0,iops_rd=5000,iops_wr=4000,mbps_rd=500')
  })

  it('no policies on the connection: no restamp after() work scheduled, no extra PUT', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasScope(['ceph-nvme']))
    resolveVdcForTenantMock.mockResolvedValue(null)
    pveFetchMock.mockImplementation(async (_conn, path: string, opts?: any) => {
      if (opts?.method === 'POST') return 'UPID:pve3:0000A1B2:00C0FFEE:6726A000:qmclone:100:root@pam:'
      if (opts?.method === 'PUT') return null
      if (String(path).endsWith('/qemu/101/config')) return { scsi0: 'ceph-nvme:vm-101-disk-0' }
      return {}
    })

    const POST = await loadPost()
    const res = await callRoute(POST, { params: baseParams, body: { newid: 101, full: true } })
    expect(res.status).toBe(200)
    expect(h.afterCbs.length).toBe(0)

    const putCall = pveFetchMock.mock.calls.find((c) => c[2]?.method === 'PUT')
    expect(putCall).toBeUndefined()
  })
})

describe('POST clone: the vDC of the clone', () => {
  const current = { cores: 2, memory: '2048', net0: 'virtio=BC:24:11:00:00:01,bridge=vmbr0', scsi0: 'ceph-nvme:vm-100-disk-0,size=8G' }
  let source: Record<string, unknown>
  let snapshot: Record<string, unknown>
  /** The guest as it runs; its pending changes are in `source`. */
  let running: Record<string, unknown> | null

  beforeEach(() => {
    running = null
    source = current
    snapshot = current
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasScope(['ceph-nvme']))
    resolveVdcForTenantMock.mockImplementation(async (_t: string, _c: string, node?: string) => {
      if (node === 'pve9') throw new Error('NODE_NOT_AUTHORIZED')
      return { vdcId: 'v1', poolName: 'pool-x', quota: { maxVcpus: 8 }, storagePolicies: [] }
    })
    pveFetchMock.mockImplementation(async (_conn, path: string, opts?: any) => {
      if (opts?.method === 'POST') return 'UPID:pve3:0000A1B2:00C0FFEE:6726A000:qmclone:100:root@pam:'
      if (path.includes('/config?snapshot=before')) return snapshot
      if (path.endsWith('/config?current=1')) return running ?? source
      if (path.endsWith('/config')) return source
      return {}
    })
  })
  const clone = async (body: Record<string, unknown>, params: Record<string, string> = baseParams) =>
    (await callRoute(await loadPost(), { params: params as any, body: { newid: 101, full: true, ...body } })).status
  const started = () => pveFetchMock.mock.calls.some(c => c[2]?.method === 'POST')

  it('goes to a node of the vDC only', async () => {
    expect(await clone({ target: 'pve9' })).toBe(403)
    expect(started()).toBe(false)
    expect(await clone({ target: 'pve4' })).toBe(200)
  })

  it('a clone of a snapshot is counted as the snapshot is', async () => {
    snapshot = { ...current, cores: 6, memory: 'current=65536', scsi1: 'ceph-nvme:vm-100-disk-1,size=100G' }
    expect(await clone({ snapname: 'before' })).toBe(200)
    expect(checkVdcQuotaMock.mock.calls[0][3]).toMatchObject({ addVcpus: 6, addRamMb: 65536, addStorageMb: 108 * 1024 })
  })

  it('a snapshot does not bring back a network the vDC no longer has', async () => {
    getAllowedNetworksForTenantMock.mockResolvedValue(new Map([['vnet1', { kind: 'vnet', vlanRanges: [] }]]))
    expect(await clone({ snapname: 'before' })).toBe(200)
    snapshot = { ...current, net0: 'virtio=BC:24:11:00:00:01,bridge=vmbr0,tag=250' }
    pveFetchMock.mockClear()
    expect(await clone({ snapname: 'before' })).toBe(403)
    expect(started()).toBe(false)
  })

  it('a container without a CPU count is not cloned where the vCPUs are limited', async () => {
    source = { memory: 512, rootfs: 'ceph-nvme:vm-100-disk-0,size=8G' }
    expect(await clone({}, { ...baseParams, type: 'lxc' })).toBe(400)
    expect(started()).toBe(false)
  })

  it('counts a running guest at its current size, not at the lower one it waits for', async () => {
    running = { ...current, cores: 6, memory: '8192' }
    source = { ...current, cores: 1, memory: '16384' }
    expect(await clone({})).toBe(200)
    expect(checkVdcQuotaMock.mock.calls[0][3]).toMatchObject({ addVcpus: 6, addRamMb: 16384 })
  })

  it('counts a disk whose removal waits for the next start: the clone still copies it', async () => {
    running = { ...current, scsi1: 'ceph-nvme:vm-100-disk-1,size=20G' }
    expect(await clone({})).toBe(200)
    expect(checkVdcQuotaMock.mock.calls[0][3]).toMatchObject({ addStorageMb: 28 * 1024, addStorageMbByStorage: { 'ceph-nvme': 28 * 1024 } })
  })

  it.each([{ usb0: 'mapping=dongle' }, { hostpci0: 'mapping=nic' }, { serial0: '/dev/ttyS0' }])('does not copy a device of the host: %j', async (line) => {
    source = { ...current, ...line }
    expect(await clone({})).toBe(403)
    source = current
    running = { ...current, ...line }
    expect(await clone({})).toBe(403)
    running = null
    snapshot = { ...current, ...line }
    expect(await clone({ snapname: 'before' })).toBe(403)
    expect(started()).toBe(false)
  })

  it('copies what names no device, and the options its guest already runs with', async () => {
    source = { ...current, usb0: 'spice', serial0: 'socket', args: '-cpu host' }
    expect(await clone({})).toBe(200)
    snapshot = { ...current, args: '-device x' }
    expect(await clone({ snapname: 'before' })).toBe(403)
  })
})
