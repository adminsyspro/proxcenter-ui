/**
 * Route-level tests for the disk storage allow-list + storage-policy QoS
 * stamping wired into the config PUT (Task 8). `driveGuard.ts` itself is
 * NOT mocked here: it runs for real against the mocked
 * `getTenantInfrastructureScope`, the same way the real route will.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

// The API token guard is covered by routeGuard.test.ts and writeContract.test.ts:
// pass-through so this file keeps testing the handler, as for a session caller.
vi.mock('@/lib/api-tokens/routeGuard', () => ({
  withPublicApiGuard: (_entryId: string, handler: any) => handler,
}))

import { callRoute } from '@/__tests__/setup/route-test'

const checkPermissionMock = vi.fn<(...args: any[]) => Promise<Response | null>>()
const checkPermissionsMock = vi.fn<(...args: any[]) => Promise<Response | null>>()
const getConnectionByIdMock = vi.fn<(id: string) => Promise<any>>()
const pveFetchMock = vi.fn<(...args: any[]) => Promise<any>>()
const resolveVdcForTenantMock = vi.fn<(...args: any[]) => Promise<any>>()
const checkVdcQuotaMock = vi.fn<(...args: any[]) => Promise<any>>()
const releaseMock = vi.fn()
const getAllowedNetworksForTenantMock = vi.fn<(...args: any[]) => Promise<any>>()
const syncIpamForVmConfigMock = vi.fn<(...args: any[]) => Promise<any>>()
const getTenantInfrastructureScopeMock = vi.fn<(...args: any[]) => Promise<any>>()

vi.mock('@/lib/rbac', () => ({
  checkPermission: checkPermissionMock,
  checkPermissions: checkPermissionsMock,
  buildVmResourceId: () => 'res',
  PERMISSIONS: {
    VM_CONFIG: 'vm.config',
    VM_CONFIG_MEDIA: 'vm.config.media',
    VM_CONFIG_NIC_LINK: 'vm.config.nic.link',
    VM_CONFIG_NIC: 'vm.config.nic',
    VM_CONFIG_HARDWARE: 'vm.config.hardware',
    VM_CONFIG_BOOT: 'vm.config.boot',
    STORAGE_CONTENT: 'storage.content',
  },
}))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: getConnectionByIdMock }))
// Spread the real module: writeGuestConfig (#743) reads
// PVE_DEFAULT_TIMEOUT_MS from it to size PVE's background_delay, and a
// factory that returns pveFetch alone makes that undefined, so every
// config write throws and the route answers 500.
vi.mock('@/lib/proxmox/client', async (io) => {
  const actual = await io<typeof import('@/lib/proxmox/client')>()

  return { ...actual, pveFetch: pveFetchMock }
})
vi.mock('@/lib/tenant', () => ({ getCurrentTenantId: async () => 'tenant-1' }))
vi.mock('@/lib/vdc/quota', () => ({
  resolveVdcForTenant: resolveVdcForTenantMock,
  // The real one also hands back what frees its reservation.
  checkAndReserveVdcQuota: async (...a: any[]) => ({ release: releaseMock, ...(await checkVdcQuotaMock(...a)) }),
}))
vi.mock('@/lib/tenant/infraScope', async io => ({
  ...await io<typeof import('@/lib/tenant/infraScope')>(),
  getTenantInfrastructureScope: getTenantInfrastructureScopeMock,
}))
vi.mock('@/lib/vdc/vnets', async (io) => {
  const actual = await io<typeof import('@/lib/vdc/vnets')>()
  return {
    getAllowedNetworksForTenant: getAllowedNetworksForTenantMock,
    validateNetAgainstScope: actual.validateNetAgainstScope,
  }
})
vi.mock('@/lib/vdc/ipamSync', () => ({
  syncIpamForVmConfig: syncIpamForVmConfigMock,
  IpamHintUnavailableError: class IpamHintUnavailableError extends Error {},
  IpamExhaustedError: class IpamExhaustedError extends Error {},
}))
vi.mock('@/lib/audit', () => ({ audit: vi.fn() }))

async function loadPut() {
  const mod = await import('./route')
  return mod.PUT as Parameters<typeof callRoute>[0]
}

const baseParams = { id: 'conn-1', type: 'qemu', node: 'pve3', vmid: '100' }
const lxcParams = { ...baseParams, type: 'lxc' }

/** Pull the URLSearchParams sent to the PVE config write. qemu goes through
 *  PVE's asynchronous handler (POST), LXC has none and keeps PUT (#743). */
function configWriteBody() {
  const call = pveFetchMock.mock.calls.find(
    (c) => String(c[1]).endsWith('/config') && (c[2]?.method === 'POST' || c[2]?.method === 'PUT'),
  )
  return call ? new URLSearchParams(String(call?.[2]?.body ?? '')) : null
}

const gold = { policyId: 'p-gold', name: 'Gold', iopsRd: 5000, iopsWr: 4000, mbpsRd: 500, mbpsWr: null }

function iaasInfra(storages: string[], policies: Record<string, typeof gold> = {}) {
  return {
    kind: 'iaas',
    vdcScope: {
      connectionIds: new Set(['conn-1']),
      nodesByConnection: new Map([['conn-1', new Set(['pve3'])]]),
      poolsByConnection: new Map([['conn-1', new Set(['pool-1'])]]),
      storagesByConnection: new Map([['conn-1', new Set(storages)]]),
      storagePoliciesByConnection: new Map([['conn-1', new Map(Object.entries(policies))]]),
    },
  }
}

beforeEach(() => {
  checkPermissionMock.mockReset().mockResolvedValue(null)
  checkPermissionsMock.mockReset().mockResolvedValue(null)
  getConnectionByIdMock.mockReset().mockResolvedValue({ id: 'conn-1' })
  resolveVdcForTenantMock.mockReset().mockResolvedValue(null)
  checkVdcQuotaMock.mockReset().mockResolvedValue({ allowed: true })
  releaseMock.mockReset()
  getAllowedNetworksForTenantMock.mockReset().mockResolvedValue(null)
  syncIpamForVmConfigMock.mockReset().mockResolvedValue({ bodyOverrides: {}, rollback: vi.fn() })
  getTenantInfrastructureScopeMock.mockReset().mockResolvedValue({ kind: 'provider' })
  // Default: config GET reads return an empty config, the config write
  // succeeds with nothing to apply (so no task to follow).
  pveFetchMock.mockReset().mockImplementation(async (_conn, path: string, opts?: any) => {
    if (path === '/cluster/resources?type=vm') return [{ vmid: 100, type: 'qemu', node: 'pve3', pool: 'pool-1' }, { vmid: 100, type: 'lxc', node: 'pve3', pool: 'pool-1' }]
    if (opts?.method === 'POST' || opts?.method === 'PUT') return null
    return {}
  })
})

describe('PUT config: disk storage allow-list + storage-policy QoS stamping', () => {
  it('403: an iaas tenant referencing an out-of-scope storage never reaches PVE', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasInfra(['ceph-nvme', 'ceph-hdd']))
    const PUT = await loadPut()
    const res = await callRoute(PUT, {
      method: 'PUT',
      params: baseParams,
      body: { scsi1: 'local-lvm:32' },
    })
    expect(res.status).toBe(403)
    const json = (await res.json()) as { error: string }
    expect(json.error).toContain('local-lvm')
    expect(configWriteBody()).toBeNull()
  })

  it('200: a policied storage is stamped with the policy caps, tenant mbps= is stripped', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(
      iaasInfra(['ceph-nvme'], { 'ceph-nvme': gold }),
    )
    const PUT = await loadPut()
    const res = await callRoute(PUT, {
      method: 'PUT',
      params: baseParams,
      body: { scsi1: 'ceph-nvme:32,mbps=9999' },
    })
    expect(res.status).toBe(200)
    const sent = configWriteBody()
    expect(sent?.get('scsi1')).toBe('ceph-nvme:32,iops_rd=5000,iops_wr=4000,mbps_rd=500')
    expect(sent?.get('scsi1')).not.toContain('mbps=9999')
  })

  it('writes an existing disk at its real size, on the config it was read from', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasInfra(['ceph-nvme']))
    const generic = pveFetchMock.getMockImplementation()!
    pveFetchMock.mockImplementation(async (conn: any, path: string, opts?: any) => {
      if (path.includes('/storage/ceph-nvme/content/')) return { size: 20 * 1024 ** 3 }
      if (path.endsWith('/qemu/100/config') && !opts?.method) return { scsi1: 'ceph-nvme:vm-100-disk-1,size=20G', digest: 'g1' }
      return generic(conn, path, opts)
    })
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { scsi1: 'ceph-nvme:vm-100-disk-1,size=1M,iothread=1' } })
    expect(res.status).toBe(200)
    expect(configWriteBody()?.get('scsi1')).toBe('ceph-nvme:vm-100-disk-1,iothread=1,size=20G')
    expect(configWriteBody()?.get('digest')).toBe('g1')
  })

  it('409: a storage-policy quota violation is surfaced with violations', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(
      iaasInfra(['ceph-nvme'], { 'ceph-nvme': gold }),
    )
    resolveVdcForTenantMock.mockResolvedValue({
      poolName: 'pool-1',
      quota: { maxStorageMb: null },
      storagePolicies: [{ policyId: 'p-gold', name: 'Gold', storageId: 'ceph-nvme', quotaMb: 1024 }],
    })
    checkVdcQuotaMock.mockResolvedValue({ allowed: false, violations: ['Storage policy "Gold" (ceph-nvme): over quota'] })
    const PUT = await loadPut()
    const res = await callRoute(PUT, {
      method: 'PUT',
      params: baseParams,
      body: { scsi1: 'ceph-nvme:32' },
    })
    expect(res.status).toBe(409)
    const json = (await res.json()) as { error: string; violations: string[] }
    expect(json.violations).toEqual(['Storage policy "Gold" (ceph-nvme): over quota'])
    expect(configWriteBody()).toBeNull()
  })

  it('200: a provider passes disk fields verbatim (non-regression)', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue({ kind: 'provider' })
    const PUT = await loadPut()
    const res = await callRoute(PUT, {
      method: 'PUT',
      params: baseParams,
      body: { scsi1: 'local-lvm:32,mbps=10' },
    })
    expect(res.status).toBe(200)
    expect(configWriteBody()?.get('scsi1')).toBe('local-lvm:32,mbps=10')
  })

  it('403: an iaas tenant reassigning an out-of-scope unused disk is refused', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasInfra(['ceph-nvme']))
    const PUT = await loadPut()
    const res = await callRoute(PUT, {
      method: 'PUT',
      params: baseParams,
      body: { unused0: 'local-lvm:vm-1-disk-9' },
    })
    expect(res.status).toBe(403)
    expect(configWriteBody()).toBeNull()
  })
})

describe('PUT config: LXC type-aware forwarding (code review fix)', () => {
  it('403: an iaas lxc reassigning an out-of-scope unused disk never reaches PVE', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasInfra(['ceph-nvme']))
    const PUT = await loadPut()
    const res = await callRoute(PUT, {
      method: 'PUT',
      params: lxcParams,
      body: { unused0: 'local-lvm:vm-999-disk-0' },
    })
    expect(res.status).toBe(403)
    expect(configWriteBody()).toBeNull()
  })

  it('200: iaas lxc mp0 is dropped before it reaches PVE or the drive guard (not in the lxc forwarding set)', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(
      iaasInfra(['ceph-nvme'], { 'ceph-nvme': gold }),
    )
    const PUT = await loadPut()
    const res = await callRoute(PUT, {
      method: 'PUT',
      params: lxcParams,
      body: { cores: '4', mp0: 'ceph-nvme:100' },
    })
    expect(res.status).toBe(200)
    const sent = configWriteBody()
    expect(sent?.get('cores')).toBe('4')
    expect(sent?.has('mp0')).toBe(false)
    // mp0 never reached the guard, so it was never metered against ceph-nvme
    // (would otherwise have produced a spurious 409 for a disk PVE never saw).
    expect(checkVdcQuotaMock).not.toHaveBeenCalled()
  })

  it('200: a provider lxc passes unused0 verbatim (non-regression)', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue({ kind: 'provider' })
    // the container carries this volume: re-sending its line is not a new reference
    pveFetchMock.mockImplementation(async (_conn, path: string, opts?: any) => {
      if (opts?.method === 'POST' || opts?.method === 'PUT') return null

      return String(path).endsWith('/config') ? { unused0: 'local-lvm:vm-100-disk-9' } : []
    })
    const PUT = await loadPut()
    const res = await callRoute(PUT, {
      method: 'PUT',
      params: lxcParams,
      body: { unused0: 'local-lvm:vm-100-disk-9' },
    })
    expect(res.status).toBe(200)
    expect(configWriteBody()?.get('unused0')).toBe('local-lvm:vm-100-disk-9')
  })
})

describe('PUT config: volumes of another guest and cicustom, for every caller (roadmap#219)', () => {
  const withCluster = (config: Record<string, unknown> = {}) => {
    pveFetchMock.mockReset().mockImplementation(async (_conn, path: string, opts?: any) => {
      if (String(path).startsWith('/cluster/resources')) return [{ vmid: 100, node: 'pve3', type: 'qemu' }, { vmid: 200, node: 'pve1', type: 'qemu' }]
      if (String(path).endsWith('/config') && !opts?.method) return config

      return null
    })
  }

  it.each([
    ['attach', { scsi5: 'ceph:vm-200-disk-0' }],
    ['unused', { unused3: 'ceph:vm-200-disk-0' }],
    ['import', { scsi5: 'ceph:0,import-from=ceph:vm-200-disk-0' }],
  ])('403: a provider caller without the hardware right on the owning guest (%s), nothing written', async (_label, body) => {
    withCluster()
    checkPermissionMock.mockImplementation(async (permission: string) =>
      permission === 'vm.config.hardware' ? new Response(JSON.stringify({ error: 'Permission denied' }), { status: 403 }) : null)
    const PUT = await loadPut()
    const res = await callRoute(PUT, { method: 'PUT', params: baseParams, body })

    expect(res.status).toBe(403)
    expect((await res.json()).error).toMatch(/this volume is not one of this guest's disks/)
    expect(configWriteBody()).toBeFalsy()
  })

  it('200: the same reference passes with the hardware right on the owning guest', async () => {
    withCluster()
    const PUT = await loadPut()
    const res = await callRoute(PUT, { method: 'PUT', params: baseParams, body: { scsi5: 'ceph:vm-200-disk-0' } })

    expect(res.status).toBe(200)
    expect(configWriteBody()?.get('scsi5')).toBe('ceph:vm-200-disk-0')
    expect(checkPermissionMock).toHaveBeenCalledWith('vm.config.hardware', 'vm', 'res')
  })

  it('200: re-saving a line the guest already carries asks nothing about its name', async () => {
    withCluster({ scsi1: 'ceph:vm-200-disk-0,size=8G' })
    checkPermissionMock.mockImplementation(async (permission: string) =>
      permission === 'vm.config.hardware' ? new Response('{}', { status: 403 }) : null)
    const PUT = await loadPut()
    const res = await callRoute(PUT, { method: 'PUT', params: baseParams, body: { scsi1: 'ceph:vm-200-disk-0,size=8G,discard=on' } })

    expect(res.status).toBe(200)
    expect(configWriteBody()?.get('scsi1')).toBe('ceph:vm-200-disk-0,size=8G,discard=on')
  })

  it('403: cicustom on a storage the caller holds no content right on, nothing written', async () => {
    checkPermissionMock.mockImplementation(async (permission: string) =>
      permission === 'storage.content' ? new Response('{}', { status: 403 }) : null)
    const PUT = await loadPut()
    const res = await callRoute(PUT, { method: 'PUT', params: baseParams, body: { cicustom: 'user=local:snippets/user.yaml' } })

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'cicustom: storage "local" is outside your scope.' })
    expect(configWriteBody()).toBeFalsy()
  })

  it('200: cicustom passes with that right, and clearing it asks nothing', async () => {
    const PUT = await loadPut()
    const set = await callRoute(PUT, { method: 'PUT', params: baseParams, body: { cicustom: 'user=local:snippets/user.yaml' } })

    expect(set.status).toBe(200)
    expect(checkPermissionMock).toHaveBeenCalledWith('storage.content', 'storage', 'conn-1:local')
    expect(configWriteBody()?.get('cicustom')).toBe('user=local:snippets/user.yaml')
  })

  it('403: a vDC tenant naming a cicustom storage outside its vDC', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasInfra(['gold'], {}))
    const PUT = await loadPut()
    const res = await callRoute(PUT, { method: 'PUT', params: baseParams, body: { cicustom: 'user=local:snippets/user.yaml' } })

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'cicustom: this storage is not part of your vDC.' })
    expect(configWriteBody()).toBeFalsy()
  })
})

describe('PUT config: import-from metering (Finding I2 -- meter, never refuse)', () => {
  it('409: import-from onto a quota-carrying tier is metered against the REAL source size and trips quota', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasInfra(['gold'], { gold }))
    resolveVdcForTenantMock.mockResolvedValue({
      poolName: 'pool-1',
      quota: { maxStorageMb: null },
      storagePolicies: [{ policyId: 'p-gold', name: 'Gold', storageId: 'gold', quotaMb: 1024 }],
    })
    checkVdcQuotaMock.mockResolvedValue({ allowed: false, violations: ['Storage policy "Gold" (gold): over quota'] })
    pveFetchMock.mockReset().mockImplementation(async (_conn, path: string, opts?: any) => {
      if (path === '/cluster/resources?type=vm') return [{ vmid: 100, type: 'qemu', node: 'pve3', pool: 'pool-1' }]
      if (opts?.method === 'PUT') return { data: 'ok' }
      if (String(path).endsWith('/storage/gold/content')) {
        return [{ volid: 'gold:vm-100-disk-0', size: 32 * 1024 * 1024 * 1024, content: 'images' }]
      }
      return {}
    })

    const PUT = await loadPut()
    const res = await callRoute(PUT, {
      method: 'PUT',
      params: baseParams,
      body: { scsi1: 'gold:0,import-from=gold:vm-100-disk-0' },
    })
    expect(res.status).toBe(409)

    expect(checkVdcQuotaMock).toHaveBeenCalled()
    const [, , , operation] = checkVdcQuotaMock.mock.calls[0]
    expect(operation.addStorageMb).toBe(32768)
    expect(operation.addStorageMbByStorage).toEqual({ gold: 32768 })
    expect(configWriteBody()).toBeNull()
  })

  it('200: a source content-listing failure fails open (import-from allowed, unmetered)', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasInfra(['gold'], { gold }))
    resolveVdcForTenantMock.mockResolvedValue({
      poolName: 'pool-1',
      quota: { maxStorageMb: null },
      storagePolicies: [{ policyId: 'p-gold', name: 'Gold', storageId: 'gold', quotaMb: 1024 }],
    })
    pveFetchMock.mockReset().mockImplementation(async (_conn, path: string, opts?: any) => {
      if (path === '/cluster/resources?type=vm') return [{ vmid: 100, type: 'qemu', node: 'pve3', pool: 'pool-1' }]
      if (opts?.method === 'PUT') return { data: 'ok' }
      if (String(path).endsWith('/storage/gold/content')) throw new Error('storage unreachable')
      // the guest copies a disk it carries
      return String(path).endsWith('/config') ? { scsi0: 'gold:vm-100-disk-0,size=8G' } : {}
    })

    const PUT = await loadPut()
    const res = await callRoute(PUT, {
      method: 'PUT',
      params: baseParams,
      body: { scsi1: 'gold:0,import-from=gold:vm-100-disk-0' },
    })
    expect(res.status).toBe(200)
    expect(checkVdcQuotaMock).not.toHaveBeenCalled()
  })
})

describe('PUT config: what a change of CPU or RAM draws on the vDC quota', () => {
  /** The VM as it runs, and with its pending changes. */
  let running: Record<string, unknown>
  let pending: Record<string, unknown>

  beforeEach(() => {
    running = { cores: 2, sockets: 1, memory: '4096' }
    pending = running
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasInfra(['gold']))
    resolveVdcForTenantMock.mockResolvedValue({ poolName: 'pool-1', quota: { maxVcpus: 8, maxRamMb: 8192 }, storagePolicies: [] })
    pveFetchMock.mockImplementation(async (_conn, path: string, opts?: any) => {
      if (path === '/cluster/resources?type=vm') return [{ vmid: 100, type: 'qemu', node: 'pve3', pool: 'pool-1' }, { vmid: 100, type: 'lxc', node: 'pve3', pool: 'pool-1' }]
      if (opts?.method === 'POST' || opts?.method === 'PUT') return null
      return path.endsWith('?current=1') ? running : pending
    })
  })

  const put = async (body: Record<string, unknown>, params = baseParams) =>
    (await callRoute(await loadPut(), { method: 'PUT', params, body })).status
  const asked = () => checkVdcQuotaMock.mock.calls[0]?.[3]

  it.each([['65536'], [65536], ['current=65536']])('counts the RAM of memory=%s', async (memory) => {
    checkVdcQuotaMock.mockResolvedValue({ allowed: false, violations: ['RAM'] })
    expect(await put({ memory })).toBe(409)
    expect(asked()).toMatchObject({ target: { ramMb: 65536, vcpus: 2 } })
    expect(configWriteBody()).toBeNull()
  })

  it('keeps the RAM the VM has when only its CPU changes', async () => {
    running = pending = { ...running, memory: 'current=4096' }
    expect(await put({ cores: 4 })).toBe(200)
    expect(asked()).toMatchObject({ target: { ramMb: 4096, vcpus: 4 } })
  })

  it.each([{ memory: 'max=9' }, { cores: 'all' }, { sockets: [4] }, { vcpus: {} }])('400 on %j', async (body) => {
    expect(await put(body)).toBe(400)
    expect(configWriteBody()).toBeNull()
  })

  it('counts the vCPUs brought online, and the ones a removed key gives back', async () => {
    running = pending = { cores: 16, sockets: 1, vcpus: 2, memory: '4096' }
    expect(await put({ vcpus: 16 })).toBe(200)
    expect(asked()).toMatchObject({ target: { vcpus: 16 } })
    checkVdcQuotaMock.mockClear()
    expect(await put({ delete: 'vcpus' })).toBe(200)
    expect(asked()).toMatchObject({ target: { vcpus: 16 } })
    // A null is not written: the current value stands.
    running = pending = { cores: 16, sockets: 1, memory: '4096' }
    checkVdcQuotaMock.mockClear()
    expect(await put({ cores: null, sockets: 2 })).toBe(200)
    expect(asked()).toMatchObject({ target: { vcpus: 32 } })
  })

  it('starts from the pending config, and names the guest that changes', async () => {
    pending = { ...running, memory: '8192' }
    expect(await put({ cores: 3 })).toBe(200)
    expect(asked()).toEqual({ type: 'config', target: { vcpus: 3, ramMb: 8192 } })
    expect(checkVdcQuotaMock.mock.calls[0][6]).toBe('100')
  })

  it('counts the size a reverted change gives back', async () => {
    running = { cores: 6, sockets: 1, memory: '4096', digest: 'g1' }
    pending = { cores: 1, sockets: 1, memory: '4096', digest: 'g1' }
    checkVdcQuotaMock.mockResolvedValue({ allowed: false, violations: ['vCPUs'] })
    expect(await put({ revert: 'cores' })).toBe(409)
    expect(asked()).toMatchObject({ target: { vcpus: 6 } })
    expect(configWriteBody()).toBeNull()
  })

  it('counts a reverted key that the running guest does not have as absent', async () => {
    running = { cores: 6, sockets: 1, memory: '4096', digest: 'g1' }
    pending = { ...running, vcpus: 1 }
    expect(await put({ revert: 'vcpus' })).toBe(200)
    expect(asked()).toMatchObject({ target: { vcpus: 6 } })
  })

  it('writes a size on the very config it was counted from', async () => {
    running = pending = { ...running, digest: 'g1' }
    expect(await put({ cores: 3 })).toBe(200)
    expect(configWriteBody()?.get('digest')).toBe('g1')
  })

  it('409 when the config changed meanwhile, so that the size counted is not the one written', async () => {
    running = pending = { ...running, digest: 'g1' }
    const answer = pveFetchMock.getMockImplementation()!
    for (const message of ['checksum missmatch (file change by other user?)', 'detected modified configuration - file changed by other user? Try again.']) {
      pveFetchMock.mockImplementation(async (conn, path: string, opts?: any) => {
        if (opts?.method === 'POST') throw new Error(`PVE 500: ${message}`)
        return answer(conn, path, opts)
      })
      expect(await put({ cores: 3 })).toBe(409)
    }
  })

  it('403 on a revert that gives back a device of the host', async () => {
    running = { ...running, usb0: 'mapping=dongle', digest: 'g1' }
    pending = { cores: 2, sockets: 1, memory: '4096', digest: 'g1' }
    expect(await put({ revert: 'usb0' })).toBe(403)
    expect(configWriteBody()).toBeNull()
    running = { ...running, usb0: 'spice' }
    expect(await put({ revert: 'usb0' })).toBe(200)
  })

  it('holds the reservation until PVE has written the change, then frees it', async () => {
    const heldAtWrite: number[] = []
    const answer = pveFetchMock.getMockImplementation()!
    pveFetchMock.mockImplementation(async (conn, path: string, opts?: any) => {
      if (opts?.method === 'POST') heldAtWrite.push(releaseMock.mock.calls.length)
      return answer(conn, path, opts)
    })
    expect(await put({ memory: 8192 })).toBe(200)
    expect(heldAtWrite).toEqual([0])
    expect(releaseMock).toHaveBeenCalledTimes(1)
  })

  it('frees the reservation when PVE refuses the change', async () => {
    const answer = pveFetchMock.getMockImplementation()!
    pveFetchMock.mockImplementation(async (conn, path: string, opts?: any) => {
      if (opts?.method === 'POST') throw new Error('PVE 500')
      return answer(conn, path, opts)
    })
    expect(await put({ memory: 8192 })).toBe(500)
    expect(releaseMock).toHaveBeenCalledTimes(1)
  })

  it('a container keeps a CPU count where the vCPUs are limited', async () => {
    expect(await put({ delete: 'cores' }, lxcParams)).toBe(400)
    resolveVdcForTenantMock.mockResolvedValue({ poolName: 'pool-1', quota: { maxVcpus: null, maxRamMb: 1 }, storagePolicies: [] })
    expect(await put({ delete: 'cores' }, lxcParams)).toBe(200)
  })
})

describe('PUT config: the options of a vDC tenant', () => {
  let current: Record<string, unknown>

  beforeEach(() => {
    current = { cores: 2, memory: '2048', cicustom: 'vendor=snip:snippets/base.yaml' }
    getTenantInfrastructureScopeMock.mockResolvedValue(iaasInfra(['gold']))
    resolveVdcForTenantMock.mockResolvedValue({ poolName: 'pool-1', quota: null, storagePolicies: [] })
    pveFetchMock.mockImplementation(async (_conn, path: string, opts?: any) => {
      if (path === '/cluster/resources?type=vm') return [{ vmid: 100, type: 'qemu', node: 'pve3', pool: 'pool-1' }]
      return opts?.method === 'POST' || opts?.method === 'PUT' ? null : current
    })
  })
  const put = async (body: Record<string, unknown>) => (await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body })).status

  it.each([{ args: '-S' }, { serial0: '/dev/ttyS0' }, { usb0: 'host=1-2' }, { cicustom: 'user=gold:snippets/web-1-user-data.yaml' }])('403 before Proxmox: %j', async (body) => {
    expect(await put(body)).toBe(403)
    expect(configWriteBody()).toBeNull()
  })

  it('a cloud-init file the guest already carries is kept', async () => {
    expect(await put({ cicustom: 'vendor=snip:snippets/base.yaml', name: 'web' })).toBe(200)
  })
})
