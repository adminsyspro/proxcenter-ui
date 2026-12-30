/**
 * Route-level tests for the disk storage allow-list + storage-policy QoS
 * stamping wired into the direct guest create (Task 9). `driveGuard.ts`
 * itself is NOT mocked here: it runs for real against the mocked
 * `getTenantInfrastructureScope`, the same way the real route will. Unlike
 * the config PUT route, this route forwards the whole body as JSON, so the
 * guard sees (and stamps) the entire create payload.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

// The API token guard is covered by routeGuard.test.ts and writeContract.test.ts:
// pass-through so this file keeps testing the handler, as for a session caller.
// after() needs a request scope: collected here, run by the tests that look at it.
const afterCbs: Array<() => Promise<void>> = []
vi.mock('next/server', async (io) => {
  const actual = await io<typeof import('next/server')>()
  return { ...actual, after: (fn: () => Promise<void>) => { afterCbs.push(fn) } }
})
const releaseWhenTaskStopsMock = vi.fn(async (_conn: unknown, _upid: string, _node: string, release: () => void) => release())
vi.mock('@/lib/gpu/vdcPending', () => ({ releaseWhenTaskStops: releaseWhenTaskStopsMock }))

vi.mock('@/lib/api-tokens/routeGuard', () => ({
  withPublicApiGuard: (_entryId: string, handler: any) => handler,
}))

import { callRoute, readJson } from '@/__tests__/setup/route-test'

const checkPermissionMock = vi.fn<(...args: any[]) => Promise<Response | null>>()
const getRequestGuestScopePerimeterMock = vi.fn<(...args: any[]) => Promise<any>>()
const getConnectionByIdMock = vi.fn<(id: string) => Promise<any>>()
const pveFetchMock = vi.fn<(...args: any[]) => Promise<any>>()
const resolveVdcForTenantMock = vi.fn<(...args: any[]) => Promise<any>>()
const checkVdcQuotaMock = vi.fn<(...args: any[]) => Promise<any>>()
const releaseQuotaMock = vi.fn()
const getAllowedNetworksForTenantMock = vi.fn<(...args: any[]) => Promise<any>>()
const getTenantInfrastructureScopeMock = vi.fn<(...args: any[]) => Promise<any>>()
const tenantAddsGpuMock = vi.fn<(...args: any[]) => Promise<'adds' | 'none' | 'unknown'>>()
const { checkVmidAgainstTenantRangeMock } = vi.hoisted(() => ({ checkVmidAgainstTenantRangeMock: vi.fn() }))

vi.mock('@/lib/rbac', () => ({
  checkPermission: checkPermissionMock,
  getRequestGuestScopePerimeter: getRequestGuestScopePerimeterMock,
  PERMISSIONS: { VM_CREATE: 'vm.create' },
}))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: getConnectionByIdMock }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: pveFetchMock }))
vi.mock('@/lib/tenant', () => ({ getCurrentTenantId: async () => 'tenant-1' }))
// Placement (lib/vdc/placement) has its own tests: the node of these vDC
// creations can take the guest.
vi.mock('@/lib/vdc/placement', () => ({ vdcPlacementRefusal: async () => null }))
vi.mock('@/lib/vdc/quota', () => ({
  resolveVdcForTenant: resolveVdcForTenantMock,
  checkVdcQuota: checkVdcQuotaMock,
  // The creation paths reserve what they are admitted for (roadmap#265): same
  // check, same arguments, plus the VMID and a release handle.
  checkAndReserveVdcQuota: async (...a: any[]) => ({ ...(await checkVdcQuotaMock(...a.slice(0, 6))), release: releaseQuotaMock }),
}))
vi.mock('@/lib/tenant/infraScope', () => ({
  getTenantInfrastructureScope: getTenantInfrastructureScopeMock,
}))
vi.mock('@/lib/vdc/vnets', async (io) => {
  const actual = await io<typeof import('@/lib/vdc/vnets')>()
  return {
    getAllowedNetworksForTenant: getAllowedNetworksForTenantMock,
    validateNetAgainstScope: actual.validateNetAgainstScope,
    resolveSubnetForBridge: vi.fn(async () => null),
    parseBridgeFromNet: () => null,
  }
})
// The GPU guard runs for real on one test (#672): its collection and the
// connection row it reads are stubbed.
const { getConnectionGpusMock } = vi.hoisted(() => ({ getConnectionGpusMock: vi.fn() }))
vi.mock('@/lib/gpu/collect', () => ({ getConnectionGpus: (...a: any[]) => getConnectionGpusMock(...a) }))
vi.mock('@/lib/db/prisma', () => ({ prisma: { connection: { findFirst: async () => ({ id: 'conn-1', tenantId: 'default', name: 'PROD' }) } } }))
vi.mock('@/lib/gpu/vdcGuard', async () => {
  const actual = await vi.importActual<typeof import('@/lib/gpu/vdcGuard')>('@/lib/gpu/vdcGuard')
  return { tenantAddsGpu: tenantAddsGpuMock, gpuAddRefusal: actual.gpuAddRefusal }
})
vi.mock('@/lib/vdc/sdn', () => ({ generatePveMacAddress: () => 'BC:24:11:00:00:01' }))
vi.mock('@/lib/vdc/ipam', () => ({ allocateIp: vi.fn(), allocateIpTracked: vi.fn(), releaseIp: vi.fn(), IpamExhaustedError: class extends Error {} }))
vi.mock('@/lib/vdc/network', () => ({ parseCidr: () => null }))
vi.mock('@/lib/tenant/vmidRange', () => ({ checkVmidAgainstTenantRange: (...a: any[]) => checkVmidAgainstTenantRangeMock(...a) }))
vi.mock('@/lib/vdc/scope', async (io) => ({
  ...(await io<typeof import('@/lib/vdc/scope')>()),
  loadTenantSlugs: async () => ({ mine: 'acme', all: ['acme', 'other'] }),
}))

async function loadPost() {
  const mod = await import('./route')
  return mod.POST as Parameters<typeof callRoute>[0]
}

const qemuParams = { id: 'conn-1', type: 'qemu', node: 'pve1' }
const lxcParams = { id: 'conn-1', type: 'lxc', node: 'pve1' }

const gold = { policyId: 'p-gold', name: 'Gold', iopsRd: 5000, iopsWr: 4000, mbpsRd: 500, mbpsWr: null }

function iaasInfra(storages: string[], policies: Record<string, typeof gold> = {}) {
  return {
    kind: 'iaas',
    vdcScope: {
      storagesByConnection: new Map([['conn-1', new Set(storages)]]),
      storagePoliciesByConnection: new Map([['conn-1', new Map(Object.entries(policies))]]),
    },
  }
}

/** Pull the JSON body POSTed to the PVE guest-create endpoint. */
function createdBody(node: string, type: string) {
  const call = pveFetchMock.mock.calls.find(
    (c) => c[1] === `/nodes/${node}/${type}` && c[2]?.method === 'POST',
  )
  return call ? JSON.parse(String(call[2].body)) : null
}

beforeEach(() => {
  afterCbs.length = 0
  releaseQuotaMock.mockReset()
  releaseWhenTaskStopsMock.mockClear()
  checkPermissionMock.mockReset().mockResolvedValue(null)
  getRequestGuestScopePerimeterMock.mockReset().mockResolvedValue(null)
  getConnectionByIdMock.mockReset().mockResolvedValue({ id: 'conn-1' })
  pveFetchMock.mockReset().mockResolvedValue('UPID:x')
  checkVmidAgainstTenantRangeMock.mockReset().mockResolvedValue({ ok: true })
  getAllowedNetworksForTenantMock.mockReset().mockResolvedValue(null)
  resolveVdcForTenantMock.mockReset().mockResolvedValue(null)
  checkVdcQuotaMock.mockReset().mockResolvedValue({ allowed: true })
  tenantAddsGpuMock.mockReset().mockResolvedValue('none')
  getTenantInfrastructureScopeMock.mockReset().mockResolvedValue({ kind: 'provider' })
})

describe('POST guests create: disk storage allow-list + storage-policy QoS stamping', () => {
  it('403: an iaas tenant referencing an out-of-scope storage never reaches PVE', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasInfra(['ceph-nvme']))
    const POST = await loadPost()
    const res = await callRoute(POST, {
      params: qemuParams,
      body: { vmid: 105, scsi0: 'local-lvm:10' },
    })
    expect(res.status).toBe(403)
    const json = await readJson<{ error: string }>(res)
    expect(json?.error).toContain('local-lvm')
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  it('200: an iaas qemu create is stamped with the policy caps before the JSON body reaches PVE', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(
      iaasInfra(['ceph-nvme'], { 'ceph-nvme': gold }),
    )
    const POST = await loadPost()
    const res = await callRoute(POST, {
      params: qemuParams,
      body: { vmid: 105, scsi0: 'ceph-nvme:10,iops=1' },
    })
    expect(res.status).toBe(200)
    const sent = createdBody('pve1', 'qemu')
    expect(sent.scsi0).toBe('ceph-nvme:10,iops_rd=5000,iops_wr=4000,mbps_rd=500')
    expect(sent.scsi0).not.toContain('iops=1')
  })

  it('200: an iaas lxc rootfs is validated and metered but left unstamped', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(
      iaasInfra(['ceph-nvme'], { 'ceph-nvme': gold }),
    )
    resolveVdcForTenantMock.mockResolvedValue({
      poolName: 'pool-1',
      quota: { maxStorageMb: null },
      storagePolicies: [{ policyId: 'p-gold', name: 'Gold', storageId: 'ceph-nvme', quotaMb: null }],
    })
    const POST = await loadPost()
    const res = await callRoute(POST, {
      params: lxcParams,
      body: { vmid: 106, rootfs: 'ceph-nvme:8' },
    })
    expect(res.status).toBe(200)
    const sent = createdBody('pve1', 'lxc')
    expect(sent.rootfs).toBe('ceph-nvme:8')
    expect(checkVdcQuotaMock).toHaveBeenCalled()
    const [, , , operation, storagePolicies, node] = checkVdcQuotaMock.mock.calls[0]
    expect(operation.addStorageMb).toBe(8192)
    expect(operation.addStorageMbByStorage).toEqual({ 'ceph-nvme': 8192 })
    expect(storagePolicies).toEqual([{ policyId: 'p-gold', name: 'Gold', storageId: 'ceph-nvme', quotaMb: null }])
    expect(node).toBe('pve1')
  })

  it('409: a storage-policy tier overflow is surfaced, PVE create never called', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(
      iaasInfra(['ceph-nvme'], { 'ceph-nvme': gold }),
    )
    resolveVdcForTenantMock.mockResolvedValue({
      poolName: 'pool-1',
      allowBlankVms: true,
      quota: { maxStorageMb: null },
      storagePolicies: [{ policyId: 'p-gold', name: 'Gold', storageId: 'ceph-nvme', quotaMb: 1024 }],
    })
    checkVdcQuotaMock.mockResolvedValue({
      allowed: false,
      violations: ['Storage policy "Gold" (ceph-nvme): over quota'],
    })
    const POST = await loadPost()
    const res = await callRoute(POST, {
      params: qemuParams,
      body: { vmid: 105, scsi0: 'ceph-nvme:10' },
    })
    expect(res.status).toBe(409)
    const json = await readJson<{ error: string; violations: string[] }>(res)
    expect(json?.violations).toEqual(['Storage policy "Gold" (ceph-nvme): over quota'])
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  it('200: a provider create passes disk fields (including tenant-supplied QoS) verbatim', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue({ kind: 'provider' })
    const POST = await loadPost()
    const res = await callRoute(POST, {
      params: qemuParams,
      body: { vmid: 105, scsi0: 'local-lvm:10,mbps=999,iops=50' },
    })
    expect(res.status).toBe(200)
    const sent = createdBody('pve1', 'qemu')
    expect(sent.scsi0).toBe('local-lvm:10,mbps=999,iops=50')
  })
})

describe('POST guests create: import-from metering (Finding I2 -- meter, never refuse)', () => {
  it('409: import-from onto a quota-carrying tier is metered against the REAL source size and trips quota', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasInfra(['gold'], { gold }))
    resolveVdcForTenantMock.mockResolvedValue({
      poolName: 'pool-1',
      allowBlankVms: true,
      quota: { maxStorageMb: null },
      storagePolicies: [{ policyId: 'p-gold', name: 'Gold', storageId: 'gold', quotaMb: 1024 }],
    })
    checkVdcQuotaMock.mockResolvedValue({ allowed: false, violations: ['Storage policy "Gold" (gold): over quota'] })
    pveFetchMock.mockReset().mockImplementation(async (_conn, path: string) => {
      if (String(path).endsWith('/storage/gold/content')) {
        return [{ volid: 'gold:import/img.qcow2', size: 32 * 1024 * 1024 * 1024, content: 'images' }]
      }
      return 'UPID:x'
    })

    const POST = await loadPost()
    const res = await callRoute(POST, {
      params: qemuParams,
      body: { vmid: 105, scsi0: 'gold:0,import-from=gold:import/img.qcow2' },
    })
    expect(res.status).toBe(409)

    expect(checkVdcQuotaMock).toHaveBeenCalled()
    const [, , , operation] = checkVdcQuotaMock.mock.calls[0]
    expect(operation.addStorageMb).toBe(32768)
    expect(operation.addStorageMbByStorage).toEqual({ gold: 32768 })
    expect(createdBody('pve1', 'qemu')).toBeNull()
  })

  it('400: a source its storage does not list creates nothing', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasInfra(['gold'], { gold }))
    resolveVdcForTenantMock.mockResolvedValue({ poolName: 'pool-1', allowBlankVms: true, quota: { maxStorageMb: null }, storagePolicies: [] })
    pveFetchMock.mockReset().mockImplementation(async (_conn, path: string) => String(path).endsWith('/storage/gold/content') ? [] : 'UPID:x')

    const POST = await loadPost()
    const res = await callRoute(POST, { params: qemuParams, body: { vmid: 105, scsi0: 'gold:0,import-from=gold:import/img.qcow2' } })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toContain('is not on its storage')
    expect(createdBody('pve1', 'qemu')).toBeNull()
  })

  it('200: a source content-listing failure fails open (import-from allowed, unmetered)', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasInfra(['gold'], { gold }))
    resolveVdcForTenantMock.mockResolvedValue({
      poolName: 'pool-1',
      allowBlankVms: true,
      quota: { maxStorageMb: null },
      storagePolicies: [{ policyId: 'p-gold', name: 'Gold', storageId: 'gold', quotaMb: 1024 }],
    })
    pveFetchMock.mockReset().mockImplementation(async (_conn, path: string) => {
      if (String(path).endsWith('/storage/gold/content')) throw new Error('storage unreachable')
      return 'UPID:x'
    })

    const POST = await loadPost()
    const res = await callRoute(POST, {
      params: qemuParams,
      body: { vmid: 105, scsi0: 'gold:0,import-from=gold:import/img.qcow2' },
    })
    expect(res.status).toBe(200)
    expect(checkVdcQuotaMock).toHaveBeenCalled()
    const [, , , operation] = checkVdcQuotaMock.mock.calls[0]
    expect(operation.addStorageMb).toBe(0)
    expect(operation.addStorageMbByStorage).toEqual({})
  })
})

describe('POST guests create: blank VMs and the cdrom alias (#1171)', () => {
  /** An iaas tenant whose vDC has a Ceph primary and a read-only ISO library. */
  function tenantWithLibrary() {
    const infra: any = iaasInfra(['ceph', 'lib'])
    infra.vdcScope.writableStoragesByConnection = new Map([['conn-1', new Set(['ceph'])]])
    infra.vdcScope.isoLibrariesByConnection = new Map([['conn-1', new Set(['lib'])]])
    getTenantInfrastructureScopeMock.mockResolvedValue(infra)
  }

  const vdcInfo = (allowBlankVms: boolean) => ({ poolName: 'pool-1', quota: null, storagePolicies: [], allowBlankVms })

  it('403: a vDC closed to blank VMs refuses a qemu create, PVE never called', async () => {
    tenantWithLibrary()
    resolveVdcForTenantMock.mockResolvedValue(vdcInfo(false))
    const POST = await loadPost()
    const res = await callRoute(POST, { params: qemuParams, body: { vmid: 105, scsi0: 'ceph:4' } })
    expect(res.status).toBe(403)
    expect((await readJson<{ error: string }>(res))?.error).toContain('does not allow blank VMs')
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  it('200: a vDC open to blank VMs creates it in the vDC pool', async () => {
    tenantWithLibrary()
    resolveVdcForTenantMock.mockResolvedValue(vdcInfo(true))
    const POST = await loadPost()
    const res = await callRoute(POST, { params: qemuParams, body: { vmid: 105, scsi0: 'ceph:4' } })
    expect(res.status).toBe(200)
    expect(createdBody('pve1', 'qemu').pool).toBe('pool-1')
  })

  it('200: the tenant mounts its own library ISO, sent to PVE as an ide2 CD/DVD line', async () => {
    tenantWithLibrary()
    resolveVdcForTenantMock.mockResolvedValue(vdcInfo(true))
    const POST = await loadPost()
    const res = await callRoute(POST, { params: qemuParams, body: { vmid: 105, cdrom: 'lib:iso/custom-acme-alpine.iso' } })
    expect(res.status).toBe(200)
    const sent = createdBody('pve1', 'qemu')
    expect(sent.cdrom).toBeUndefined()
    expect(sent.ide2).toMatch(/^lib:iso\/custom-acme-alpine\.iso,media=cdrom/)
  })

  it("403: another tenant's ISO cannot ride the cdrom alias", async () => {
    tenantWithLibrary()
    resolveVdcForTenantMock.mockResolvedValue(vdcInfo(true))
    const POST = await loadPost()
    const res = await callRoute(POST, { params: qemuParams, body: { vmid: 105, cdrom: 'lib:iso/custom-other-x.iso' } })
    expect(res.status).toBe(403)
    expect((await readJson<{ error: string }>(res))?.error).toContain('not yours to mount')
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  it('403: an ISO outside the vDC storages cannot ride the cdrom alias', async () => {
    tenantWithLibrary()
    resolveVdcForTenantMock.mockResolvedValue(vdcInfo(true))
    const POST = await loadPost()
    const res = await callRoute(POST, { params: qemuParams, body: { vmid: 105, cdrom: 'provider-iso:iso/x.iso,media=cdrom' } })
    expect(res.status).toBe(403)
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  it('400: cdrom and ide2 together are ambiguous', async () => {
    const POST = await loadPost()
    const res = await callRoute(POST, { params: qemuParams, body: { vmid: 105, cdrom: 'none', ide2: 'none,media=cdrom' } })
    expect(res.status).toBe(400)
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  it('200: the provider CD/DVD is folded the same way, an lxc body is untouched', async () => {
    const POST = await loadPost()
    const res = await callRoute(POST, { params: qemuParams, body: { vmid: 105, cdrom: 'local:iso/debian.iso' } })
    expect(res.status).toBe(200)
    expect(createdBody('pve1', 'qemu').ide2).toBe('local:iso/debian.iso,media=cdrom')

    const lxc = await callRoute(POST, { params: lxcParams, body: { vmid: 106, cdrom: 'x' } })
    expect(lxc.status).toBe(200)
    expect(createdBody('pve1', 'lxc').cdrom).toBe('x')
  })
})

describe('POST guests create: GPUs of a vDC go through its GPU section (#672)', () => {
  it('409 gpu_via_my_vdc: a vDC tenant creating a VM with a GPU never reaches PVE', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasInfra(['ceph-nvme'], { 'ceph-nvme': gold }))
    resolveVdcForTenantMock.mockResolvedValue({ poolName: 'pool-1', allowBlankVms: true, quota: null, storagePolicies: [] })
    tenantAddsGpuMock.mockResolvedValue('adds')
    const res = await callRoute(await loadPost(), { params: qemuParams, body: { vmid: 105, scsi0: 'ceph-nvme:10', hostpci0: 'mapping=gpu-n1-03-00,pcie=1' } })
    expect(res.status).toBe(409)
    expect(await readJson(res)).toEqual({ error: 'gpu_via_my_vdc' })
    expect(tenantAddsGpuMock).toHaveBeenCalledWith('conn-1', 'pve1', { hostpci0: 'mapping=gpu-n1-03-00,pcie=1' }, {})
    expect(pveFetchMock.mock.calls.some(c => c[2]?.method === 'POST')).toBe(false)
  })

  it('409 gpu_via_my_vdc: a GPU mapping of another node of the cluster, on the real guard', async () => {
    const real = await vi.importActual<typeof import('@/lib/gpu/vdcGuard')>('@/lib/gpu/vdcGuard')
    tenantAddsGpuMock.mockImplementation(real.tenantAddsGpu)
    getConnectionGpusMock.mockResolvedValue({
      error: null, mappingsError: null, guestsError: null,
      nodes: [{ node: 'pve1', online: true, error: null }, { node: 'pve9', online: true, error: null }],
      devices: [{ key: 'conn-1:pve9:0000:03:00', connId: 'conn-1', node: 'pve9', id: '0000:03:00.0', slot: '0000:03:00', functions: ['0000:03:00.0'], displayFunctions: ['0000:03:00.0'], vendorId: '0x10de', deviceId: '0x2231', kind: 'gpu', mappings: ['gpu-pve9-03-00'] }],
      allocations: [],
    })
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasInfra(['ceph-nvme'], { 'ceph-nvme': gold }))
    resolveVdcForTenantMock.mockResolvedValue({ poolName: 'pool-1', allowBlankVms: true, quota: null, storagePolicies: [] })
    const res = await callRoute(await loadPost(), { params: qemuParams, body: { vmid: 105, scsi0: 'ceph-nvme:10', hostpci0: 'mapping=gpu-pve9-03-00' } })
    expect(res.status).toBe(409)
    expect(await readJson(res)).toEqual({ error: 'gpu_via_my_vdc' })
    expect(pveFetchMock.mock.calls.some(c => c[2]?.method === 'POST')).toBe(false)
  })

  it('503 gpu_check_unavailable: the GPU collection cannot tell, nothing reaches PVE', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasInfra(['ceph-nvme'], { 'ceph-nvme': gold }))
    resolveVdcForTenantMock.mockResolvedValue({ poolName: 'pool-1', allowBlankVms: true, quota: null, storagePolicies: [] })
    tenantAddsGpuMock.mockResolvedValue('unknown')
    const res = await callRoute(await loadPost(), { params: qemuParams, body: { vmid: 105, scsi0: 'ceph-nvme:10', hostpci0: 'mapping=nic' } })
    expect(res.status).toBe(503)
    expect(await readJson(res)).toEqual({ error: 'gpu_check_unavailable' })
    expect(pveFetchMock.mock.calls.some(c => c[2]?.method === 'POST')).toBe(false)
  })

  it('a create adding no GPU goes through, the provider is never looked at', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasInfra(['ceph-nvme'], { 'ceph-nvme': gold }))
    resolveVdcForTenantMock.mockResolvedValue({ poolName: 'pool-1', allowBlankVms: true, quota: null, storagePolicies: [] })
    expect((await callRoute(await loadPost(), { params: qemuParams, body: { vmid: 105, scsi0: 'ceph-nvme:10' } })).status).toBe(200)
    expect(tenantAddsGpuMock).toHaveBeenCalledWith('conn-1', 'pve1', {}, {})
    tenantAddsGpuMock.mockClear()
    resolveVdcForTenantMock.mockResolvedValue(null)
    getTenantInfrastructureScopeMock.mockResolvedValue({ kind: 'provider' })
    expect((await callRoute(await loadPost(), { params: qemuParams, body: { vmid: 106, hostpci0: 'mapping=gpu-n1-03-00' } })).status).toBe(200)
    expect(tenantAddsGpuMock).not.toHaveBeenCalled()
  })
})

describe('POST guests create: the vDC quota stays reserved until the task ends (roadmap#265)', () => {
  const metered = { poolName: 'pool-1', allowBlankVms: true, quota: { maxVms: 5 }, storagePolicies: [] }

  it('reserves under the new VMID and releases once the creation task ends', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasInfra(['ceph-nvme'], { 'ceph-nvme': gold }))
    resolveVdcForTenantMock.mockResolvedValue(metered)
    checkVdcQuotaMock.mockResolvedValue({ allowed: true })
    const res = await callRoute(await loadPost(), { params: qemuParams, body: { vmid: 105, scsi0: 'ceph-nvme:10' } })

    expect(res.status).toBe(200)
    expect(releaseQuotaMock).not.toHaveBeenCalled()
    for (const cb of afterCbs) await cb()
    expect(releaseWhenTaskStopsMock).toHaveBeenCalledWith({ id: 'conn-1' }, 'UPID:x', 'pve1', expect.any(Function))
    expect(releaseQuotaMock).toHaveBeenCalledTimes(1)
  })

  it('releases at once when PVE refuses the creation', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasInfra(['ceph-nvme'], { 'ceph-nvme': gold }))
    resolveVdcForTenantMock.mockResolvedValue(metered)
    checkVdcQuotaMock.mockResolvedValue({ allowed: true })
    pveFetchMock.mockImplementation(async (_conn: any, _path: any, opts?: any) => {
      if (opts?.method === 'POST') throw new Error('VM 105 already exists')
      return 'UPID:x'
    })
    const res = await callRoute(await loadPost(), { params: qemuParams, body: { vmid: 105, scsi0: 'ceph-nvme:10' } })

    expect(res.status).toBe(500)
    expect(releaseQuotaMock).toHaveBeenCalledTimes(1)
    expect(afterCbs).toHaveLength(0)
  })
})

describe('POST guests create: what the new guest draws on the vDC quota', () => {
  beforeEach(() => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasInfra(['gold']))
    resolveVdcForTenantMock.mockResolvedValue({ poolName: 'pool-1', allowBlankVms: true, quota: { maxVcpus: 8 }, storagePolicies: [] })
  })
  const create = async (params: typeof qemuParams, body: Record<string, unknown>) =>
    callRoute(await loadPost(), { params, body: { vmid: 105, ...body } })
  const asked = () => checkVdcQuotaMock.mock.calls[0]?.[3]

  it('counts the RAM in every form Proxmox accepts, and the vCPUs', async () => {
    expect((await create(qemuParams, { memory: 'current=65536', cores: '4', sockets: 2 })).status).toBe(200)
    expect(asked()).toMatchObject({ addRamMb: 65536, addVcpus: 8 })
  })

  it.each([{ memory: 'lots' }, { cores: [64] }, { sockets: '2;' }])('400 on %j, nothing created', async (body) => {
    expect((await create(qemuParams, body)).status).toBe(400)
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  it('a container without a CPU count gets the one it is counted for, where the vCPUs are limited', async () => {
    expect((await create(lxcParams, { rootfs: 'gold:8' })).status).toBe(200)
    expect(asked()).toMatchObject({ addVcpus: 1 })
    expect(createdBody('pve1', 'lxc').cores).toBe(1)
  })
})

describe('POST guests create: the options of a vDC tenant', () => {
  beforeEach(() => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasInfra(['ceph-nvme']))
    resolveVdcForTenantMock.mockResolvedValue({ poolName: 'pool-x', quota: null, allowBlankVms: true, storagePolicies: [] })
  })
  const create = async (params: any, body: Record<string, unknown>) => (await callRoute(await loadPost(), { params, body })).status
  const reached = () => pveFetchMock.mock.calls.some(c => c[2]?.method === 'POST')

  it.each([
    [qemuParams, { hookscript: 'ceph-nvme:snippets/a.pl' }],
    [qemuParams, { virtiofs0: 'dirid=x' }],
    [qemuParams, { serial0: '/dev/ttyS0' }],
    [lxcParams, { storage: 'local' }],
    [lxcParams, { rootfs: 'ceph-nvme:4', dev0: '/dev/kvm' }],
  ])('403 before Proxmox: %j %j', async (params, body) => {
    expect(await create(params, { vmid: 105, ...body })).toBe(403)
    expect(reached()).toBe(false)
  })

  it('the provider keeps every Proxmox option', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue({ kind: 'provider' })
    resolveVdcForTenantMock.mockResolvedValue(null)
    expect(await create(qemuParams, { vmid: 105, hookscript: 'local:snippets/a.pl' })).toBe(200)
  })
})
