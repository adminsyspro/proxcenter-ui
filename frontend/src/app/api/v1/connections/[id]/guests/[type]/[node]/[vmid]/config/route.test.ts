import { describe, it, expect, vi, beforeEach } from 'vitest'

// The API token guard is covered by routeGuard.test.ts and writeContract.test.ts:
// pass-through so this file keeps testing the handler, as for a session caller.
vi.mock('@/lib/api-tokens/routeGuard', () => ({
  withPublicApiGuard: (_entryId: string, handler: any) => handler,
}))

import { callRoute, readJson } from '@/__tests__/setup/route-test'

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
const tenantAddsGpuMock = vi.fn<(...args: any[]) => Promise<'adds' | 'none' | 'unknown'>>()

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
    VM_NOTES_SECURE: 'vm.notes.secure',
  },
}))
const principalMock = vi.fn()
vi.mock('@/lib/auth/principal', () => ({ getPrincipal: () => principalMock() }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: getConnectionByIdMock }))
// Spread the real module: the config write path also reads
// PVE_DEFAULT_TIMEOUT_MS from it, and a factory listing only pveFetch breaks
// as soon as another export is imported.
vi.mock('@/lib/proxmox/client', async io => {
  const actual = await io<typeof import('@/lib/proxmox/client')>()

  return { ...actual, pveFetch: pveFetchMock }
})
vi.mock('@/lib/tenant', () => ({ getCurrentTenantId: async () => 'tenant-1' }))
// Secure notes (#1596): whether a block is sealed with the tenant's current key (currentKey.test.ts).
const currentKeyMock = vi.fn(async (_block: string) => true)
vi.mock('@/lib/secureNotes/currentKey', async io => ({
  ...(await io<typeof import('@/lib/secureNotes/currentKey')>()),
  sealedWithCurrentKey: (block: string) => currentKeyMock(block),
}))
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
  // Real verdict logic, so the tag/trunks guard behaves faithfully; only the
  // DB-backed allow-list lookup is stubbed.
  const actual = await io<typeof import('@/lib/vdc/vnets')>()
  return {
    getAllowedNetworksForTenant: getAllowedNetworksForTenantMock,
    validateNetAgainstScope: actual.validateNetAgainstScope,
    parseBridgeFromNet: actual.parseBridgeFromNet,
  }
})
vi.mock('@/lib/vdc/ipamSync', () => ({
  syncIpamForVmConfig: syncIpamForVmConfigMock,
  IpamHintUnavailableError: class IpamHintUnavailableError extends Error {},
  IpamExhaustedError: class IpamExhaustedError extends Error {},
}))
vi.mock('@/lib/audit', () => ({ audit: vi.fn() }))
// The GPU guard runs for real on one test (#672): its collection and the
// connection row it reads are stubbed.
const { getConnectionGpusMock } = vi.hoisted(() => ({ getConnectionGpusMock: vi.fn() }))
vi.mock('@/lib/gpu/collect', () => ({ getConnectionGpus: (...a: any[]) => getConnectionGpusMock(...a) }))
vi.mock('@/lib/db/prisma', () => ({ prisma: { connection: { findFirst: async () => ({ id: 'conn-1', tenantId: 'default', name: 'PROD' }) } } }))
vi.mock('@/lib/gpu/vdcGuard', async () => {
  const actual = await vi.importActual<typeof import('@/lib/gpu/vdcGuard')>('@/lib/gpu/vdcGuard')
  return { tenantAddsGpu: tenantAddsGpuMock, gpuAddRefusal: actual.gpuAddRefusal, heldHostpci: actual.heldHostpci }
})
const zoneTagsHeldMock = vi.hoisted(() => vi.fn(() => false))
vi.mock('@/lib/microseg/zoneTags', async io => ({ ...(await io<typeof import('@/lib/microseg/zoneTags')>()), zoneTagsHeld: zoneTagsHeldMock }))
const enforceGuestTagAccessMock = vi.fn<(...args: any[]) => Promise<Response | null>>()
vi.mock('@/lib/proxmox/tagAccessServer', () => ({ enforceGuestTagAccess: enforceGuestTagAccessMock }))

async function loadPut() {
  const mod = await import('./route')
  return mod.PUT as Parameters<typeof callRoute>[0]
}

const baseParams = { id: 'conn-1', type: 'qemu', node: 'pve3', vmid: '100' }

/**
 * Pull the URLSearchParams sent to the PVE config write. qemu goes through
 * PVE's asynchronous handler (POST), LXC has none and keeps PUT (#743).
 */
function configWriteBody() {
  const call = pveFetchMock.mock.calls.find(
    (c) => String(c[1]).endsWith('/config') && (c[2]?.method === 'POST' || c[2]?.method === 'PUT'),
  )
  return call ? new URLSearchParams(String(call?.[2]?.body ?? '')) : null
}

/** The method PVE was asked to write the config with, or null if it never was. */
function configWriteMethod() {
  const call = pveFetchMock.mock.calls.find(
    (c) => String(c[1]).endsWith('/config') && (c[2]?.method === 'POST' || c[2]?.method === 'PUT'),
  )
  return call ? String(call[2].method) : null
}

beforeEach(() => {
  principalMock.mockReset().mockResolvedValue({ ok: true, principal: { kind: 'session', userId: 'u1', tenantId: 'tenant-1' } })
  checkPermissionMock.mockReset().mockResolvedValue(null)
  enforceGuestTagAccessMock.mockReset().mockResolvedValue(null)
  checkPermissionsMock.mockReset().mockResolvedValue(null)
  getConnectionByIdMock.mockReset().mockResolvedValue({ id: 'conn-1' })
  resolveVdcForTenantMock.mockReset().mockResolvedValue(null)
  checkVdcQuotaMock.mockReset().mockResolvedValue({ allowed: true })
  releaseMock.mockReset()
  tenantAddsGpuMock.mockReset().mockResolvedValue('none')
  getAllowedNetworksForTenantMock.mockReset().mockResolvedValue(null)
  syncIpamForVmConfigMock.mockReset().mockResolvedValue({ bodyOverrides: {}, rollback: vi.fn() })
  // This suite is about the net0 allow-list; the disk-drive guard (Task 8) is
  // exercised separately in configRouteDrives.test.ts, so default to
  // 'provider' here (enforceTenantDrives short-circuits to null, unchanged).
  getTenantInfrastructureScopeMock.mockReset().mockResolvedValue({ kind: 'provider' })
  // Default: config GET reads return an empty config, the config write
  // succeeds with nothing to apply (so no task to follow).
  pveFetchMock.mockReset().mockImplementation(async (_conn, _path, opts?: any) => {
    if (opts?.method === 'POST' || opts?.method === 'PUT') return null
    return {}
  })
})

describe('PUT config: vDC network allow-list guard', () => {
  /** vmbr0 is shared with a 100-199 pool; vnetacme is an SDN vnet. */
  const scoped = () =>
    new Map([
      ['vmbr0', { kind: 'shared' as const, vlanRanges: [{ start: 100, end: 199 }] }],
      ['vnetacme', { kind: 'vnet' as const, vlanRanges: [] }],
    ])

  it('200: a restricted tenant tagging inside the pool on a shared bridge reaches PVE', async () => {
    getAllowedNetworksForTenantMock.mockResolvedValue(scoped())
    const PUT = await loadPut()
    const res = await callRoute(PUT, {
      method: 'PUT',
      params: baseParams,
      body: { net0: 'virtio,bridge=vmbr0,tag=150' },
    })
    expect(res.status).toBe(200)
    expect(configWriteBody()?.get('net0')).toBe('virtio,bridge=vmbr0,tag=150')
  })

  it('403: a tag outside the vDC pools never reaches the PVE config PUT', async () => {
    getAllowedNetworksForTenantMock.mockResolvedValue(scoped())
    const PUT = await loadPut()
    const res = await callRoute(PUT, {
      method: 'PUT',
      params: baseParams,
      body: { net0: 'virtio,bridge=vmbr0,tag=250' },
    })
    expect(res.status).toBe(403)
    const json = (await res.json()) as { error: string }
    expect(json.error).toContain("outside your vDC's VLAN pools")
    expect(configWriteBody()).toBeNull()
  })

  it('403: a tag on an SDN vnet is refused (the vnet already carries its own tag)', async () => {
    getAllowedNetworksForTenantMock.mockResolvedValue(scoped())
    const PUT = await loadPut()
    const res = await callRoute(PUT, {
      method: 'PUT',
      params: baseParams,
      body: { net0: 'virtio,bridge=vnetacme,tag=10' },
    })
    expect(res.status).toBe(403)
    const json = (await res.json()) as { error: string }
    expect(json.error).toContain('not allowed on SDN network')
    expect(configWriteBody()).toBeNull()
  })

  it('200: an unrestricted tenant (null allow-list) passes unchanged', async () => {
    getAllowedNetworksForTenantMock.mockResolvedValue(null)
    const PUT = await loadPut()
    const res = await callRoute(PUT, {
      method: 'PUT',
      params: baseParams,
      body: { net0: 'virtio,bridge=vmbr0,tag=999' },
    })
    expect(res.status).toBe(200)
    expect(configWriteBody()?.get('net0')).toBe('virtio,bridge=vmbr0,tag=999')
  })
})

describe('PUT config: a slow apply is no longer reported as a failed save (#743)', () => {
  const UPID = 'UPID:pve3:0000ABCD:00112233:66C0FFEE:qmconfig:100:root@pam:'

  /**
   * PVE answers the config write with a UPID, then the task status endpoint
   * answers whatever `taskStatus` says.
   */
  function pveWithTask(taskStatus: any) {
    pveFetchMock.mockReset().mockImplementation(async (_conn, path: string, opts?: any) => {
      if (opts?.method === 'POST' || opts?.method === 'PUT') return UPID
      if (String(path).includes('/tasks/')) return taskStatus
      return {}
    })
  }

  it("writes a qemu config through PVE's asynchronous handler", async () => {
    // PUT is PVE's synchronous handler and its own description tells clients
    // to prefer POST for anything involving hotplug. A memory unplug sleeps
    // 3s per DIMM, far past our 8s request budget.
    const PUT = await loadPut()
    const res = await callRoute(PUT, { method: 'PUT', params: baseParams, body: { memory: 4096 } })

    expect(res.status).toBe(200)
    expect(configWriteMethod()).toBe('POST')
    expect(configWriteBody()?.get('memory')).toBe('4096')
    expect(configWriteBody()?.get('background_delay')).toBe('3')
  })

  it('keeps the synchronous handler for an LXC guest, which has no asynchronous one', async () => {
    const PUT = await loadPut()
    const res = await callRoute(PUT, {
      method: 'PUT',
      params: { ...baseParams, type: 'lxc' },
      body: { memory: 2048 },
    })

    expect(res.status).toBe(200)
    expect(configWriteMethod()).toBe('PUT')
  })

  it('follows the task and answers 200 once it ends on OK', async () => {
    pveWithTask({ status: 'stopped', exitstatus: 'OK' })

    const PUT = await loadPut()
    const res = await callRoute(PUT, { method: 'PUT', params: baseParams, body: { memory: 4096 } })

    expect(res.status).toBe(200)
    expect(pveFetchMock.mock.calls.some(c => String(c[1]).includes(`/tasks/${encodeURIComponent(UPID)}/status`))).toBe(true)
  })

  it('answers 202 with the upid when the task outlives the request budget', async () => {
    // THE fix for #743: the change IS being applied, so the caller gets the
    // task to keep following instead of an error on a save that worked.
    pveWithTask({ status: 'running' })

    const PUT = await loadPut()

    vi.useFakeTimers()
    try {
      const pending = callRoute(PUT, { method: 'PUT', params: baseParams, body: { memory: 4096 } })

      await vi.advanceTimersByTimeAsync(50_000)

      const res = await pending

      expect(res.status).toBe(202)
      expect(await res.json()).toMatchObject({ success: true, pending: true, upid: UPID, node: 'pve3' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('500s and rolls the IPAM back when the task itself failed', async () => {
    // The write reached PVE but its worker died, so the DB must not keep the
    // allocation it made for a config that never changed.
    const rollback = vi.fn()

    syncIpamForVmConfigMock.mockResolvedValue({ bodyOverrides: {}, rollback })
    pveWithTask({ status: 'stopped', exitstatus: 'error unplug memory module' })

    const PUT = await loadPut()
    const res = await callRoute(PUT, { method: 'PUT', params: baseParams, body: { memory: 4096 } })

    expect(res.status).toBe(500)
    expect((await res.json() as { error: string }).error).toContain('error unplug memory module')
    expect(rollback).toHaveBeenCalledTimes(1)
  })

  it('keeps the segments of a memory property string it does not edit', async () => {
    // PVE's `memory` key is a property string whose default key is the online
    // amount. Sending a bare integer would drop everything else it carried.
    pveFetchMock.mockReset().mockImplementation(async (_conn, _path, opts?: any) => {
      if (opts?.method === 'POST' || opts?.method === 'PUT') return null
      return { memory: 'current=8192,max=32768' }
    })

    const PUT = await loadPut()
    const res = await callRoute(PUT, { method: 'PUT', params: baseParams, body: { memory: 4096 } })

    expect(res.status).toBe(200)
    expect(configWriteBody()?.get('memory')).toBe('current=4096,max=32768')
  })

  it('sends a plain integer when there is nothing to preserve', async () => {
    const PUT = await loadPut()
    const res = await callRoute(PUT, { method: 'PUT', params: baseParams, body: { memory: 4096 } })

    expect(res.status).toBe(200)
    expect(configWriteBody()?.get('memory')).toBe('4096')
  })
})

describe('PUT config: keys the Options tab edits (#566)', () => {
  it('forwards hostname, features and startup for a container', async () => {
    const PUT = await loadPut()
    const res = await callRoute(PUT, {
      method: 'PUT',
      params: { ...baseParams, type: 'lxc' },
      body: { hostname: 'web-01', features: 'nesting=1,keyctl=1', startup: 'order=2' },
    })

    expect(res.status).toBe(200)
    const body = configWriteBody()
    expect(body?.get('hostname')).toBe('web-01')
    expect(body?.get('features')).toBe('nesting=1,keyctl=1')
    expect(body?.get('startup')).toBe('order=2')
  })

  it('clears every container feature through delete=features', async () => {
    const PUT = await loadPut()
    const res = await callRoute(PUT, {
      method: 'PUT',
      params: { ...baseParams, type: 'lxc' },
      body: { delete: 'features' },
    })

    expect(res.status).toBe(200)
    expect(configWriteBody()?.get('delete')).toBe('features')
  })

  it('rejects the QEMU-only name key for a container instead of forwarding it', async () => {
    const PUT = await loadPut()
    const res = await callRoute(PUT, {
      method: 'PUT',
      params: { ...baseParams, type: 'lxc' },
      body: { name: 'web-01' },
    })

    expect(res.status).toBe(400)
    expect(configWriteBody()).toBeNull()
  })

  it.each([
    ['startdate', '2026-01-01T00:00:00'],
    ['vmstatestorage', 'local-lvm'],
  ])('forwards the VM option %s the Options tab edits (roadmap#201)', async (key, value) => {
    const PUT = await loadPut()
    const res = await callRoute(PUT, { method: 'PUT', params: baseParams, body: { [key]: value } })

    expect(res.status).toBe(200)
    expect(configWriteBody()?.get(key)).toBe(value)
  })

  it.each(['spice_enhancements', 'amd-sev'])('drops the root-only VM option %s instead of forwarding it', async key => {
    const PUT = await loadPut()
    const res = await callRoute(PUT, { method: 'PUT', params: baseParams, body: { [key]: 'x' } })

    expect(res.status).toBe(400)
    expect(configWriteBody()).toBeNull()
  })

  it('drops those VM options for a container', async () => {
    const PUT = await loadPut()
    const res = await callRoute(PUT, { method: 'PUT', params: { ...baseParams, type: 'lxc' }, body: { startdate: 'now' } })

    expect(res.status).toBe(400)
    expect(configWriteBody()).toBeNull()
  })

  it('forwards the startup order for a VM', async () => {
    const PUT = await loadPut()
    const res = await callRoute(PUT, { method: 'PUT', params: baseParams, body: { startup: 'order=1,up=30' } })

    expect(res.status).toBe(200)
    expect(configWriteBody()?.get('startup')).toBe('order=1,up=30')
  })
})

describe('PUT config: the secure notes block survives description writes (#1596)', () => {
  const BLOCK = '<!-- pxc-secure:v1:0123456789abcdef:AAAAAAAAAAAAAAAAAAAAAA:210000:BBBBBBBBBBBBBBBB:Q2lwaGVydGV4dA -->'
  const BLOCK2 = '<!-- pxc-secure:v1:0123456789abcdef:AAAAAAAAAAAAAAAAAAAAAA:210000:CCCCCCCCCCCCCCCC:bmV3Y2lwaGVy -->'

  function guestDescription(description: string) {
    pveFetchMock.mockImplementation(async (_conn, _path, opts?: any) => {
      if (opts?.method === 'POST' || opts?.method === 'PUT') return null
      return { description }
    })
  }

  it('re-attaches the block to a description written without it', async () => {
    guestDescription(`Old\n\n${BLOCK}`)
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { description: 'New' } })
    expect(res.status).toBe(200)
    expect(configWriteBody()?.get('description')).toBe(`New\n\n${BLOCK}`)
  })

  it('keeps the block alone when the description is deleted', async () => {
    guestDescription(`Old\n\n${BLOCK}`)
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { delete: 'description' } })
    expect(res.status).toBe(200)
    expect(configWriteBody()?.get('description')).toBe(BLOCK)
    expect(configWriteBody()?.get('delete')).toBeNull()
  })

  it('asks for vm.notes.secure to write another block, and stops a user without it', async () => {
    guestDescription(`Old\n\n${BLOCK}`)
    checkPermissionMock.mockImplementation(async (p: string) =>
      p === 'vm.notes.secure' ? new Response('{}', { status: 403 }) : null)
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { description: BLOCK2 } })
    expect(res.status).toBe(403)
    expect(checkPermissionMock).toHaveBeenCalledWith('vm.notes.secure', 'vm', 'res')
    expect(configWriteBody()).toBeNull()
  })

  it('writes another block sealed with the current key of the tenant', async () => {
    guestDescription(`Old\n\n${BLOCK}`)
    currentKeyMock.mockResolvedValue(true)
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { description: `New\n\n${BLOCK2}` } })
    expect(res.status).toBe(200)
    expect(currentKeyMock).toHaveBeenCalledWith(BLOCK2)
    expect(configWriteBody()?.get('description')).toBe(`New\n\n${BLOCK2}`)
  })

  it('409 key_changed on another block sealed with a key the tenant no longer uses', async () => {
    guestDescription(`Old\n\n${BLOCK}`)
    currentKeyMock.mockResolvedValue(false)
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { description: BLOCK2 } })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'key_changed' })
    expect(configWriteBody()).toBeNull()
  })

  it('does not look at the tenant key when the block is left as it is', async () => {
    guestDescription(`Old\n\n${BLOCK}`)
    currentKeyMock.mockClear()
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { description: `New\n\n${BLOCK}` } })
    expect(res.status).toBe(200)
    expect(currentKeyMock).not.toHaveBeenCalled()
  })

  it.each([
    ['a list', [BLOCK2]],
    ['a list without a block', ['anything']],
    ['a number', 0],
    ['a boolean', true],
    ['an object', { text: 'x' }],
  ])('400 on a description sent as %s: what is checked is what would be written', async (_label, description) => {
    guestDescription(`Old\n\n${BLOCK}`)
    checkPermissionMock.mockImplementation(async (p: string) =>
      p === 'vm.notes.secure' ? new Response('{}', { status: 403 }) : null)
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { description } as any })
    expect(res.status).toBe(400)
    expect(configWriteBody()).toBeNull()
  })

  it('400 on a description carrying a lookalike of a block', async () => {
    guestDescription(`Old\n\n${BLOCK}`)
    const decoy = '<!-- pxc-secure:v1:0000000000000000:AAAAAAAAAAAAAAAAAAAAAA:000001:AAAAAAAAAAAAAAAA:AA -->'
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { description: decoy } })
    expect(res.status).toBe(400)
    expect(configWriteBody()).toBeNull()
  })

  it('GET: gives the description without the block to a caller without vm.notes.secure', async () => {
    guestDescription(`Public\n\n${BLOCK}`)
    checkPermissionMock.mockImplementation(async (p: string) =>
      p === 'vm.notes.secure' ? new Response('{}', { status: 403 }) : null)
    const res = await callRoute((await import('./route')).GET as any, { method: 'GET', params: baseParams })
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(JSON.parse(text).data.description).toBe('Public')
    expect(text).not.toContain('pxc-secure')
  })

  it('GET: gives the description without the block to an API token', async () => {
    guestDescription(`Public\n\n${BLOCK}`)
    principalMock.mockResolvedValue({ ok: true, principal: { kind: 'token', tenantId: 'tenant-1' } })
    const res = await callRoute((await import('./route')).GET as any, { method: 'GET', params: baseParams })
    expect(await res.text()).not.toContain('pxc-secure')
  })

  it('GET: keeps the block for a session holding vm.notes.secure on the guest', async () => {
    guestDescription(`Public\n\n${BLOCK}`)
    const res = await callRoute((await import('./route')).GET as any, { method: 'GET', params: baseParams })
    expect((await res.json()).data.description).toBe(`Public\n\n${BLOCK}`)
    expect(checkPermissionMock).toHaveBeenCalledWith('vm.notes.secure', 'vm', 'res')
  })

  it('GET: asks nothing about vm.notes.secure for a guest without a block', async () => {
    guestDescription('Public only')
    const res = await callRoute((await import('./route')).GET as any, { method: 'GET', params: baseParams })
    expect((await res.json()).data.description).toBe('Public only')
    expect(checkPermissionMock).not.toHaveBeenCalledWith('vm.notes.secure', 'vm', 'res')
  })

  it('stops an API token from writing a block', async () => {
    guestDescription('Old')
    principalMock.mockResolvedValue({ ok: true, principal: { kind: 'token', tenantId: 'tenant-1' } })
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { description: BLOCK2 } })
    expect(res.status).toBe(403)
    expect(configWriteBody()).toBeNull()
  })
})

// #893: the vDC compute policy decides which CPU models a tenant may move to.
describe('PUT config: vDC compute policy', () => {
  const selectedPolicy = {
    vdcId: 'v1',
    poolName: 'p',
    quota: null,
    storagePolicies: [],
    computePolicy: {
      cpuModelMode: 'selected',
      cpuAllowedModels: ['x86-64-v2-AES'],
      cpuDefaultModel: null,
      cpuAdvancedSettings: true,
    },
  }

  it('400: a model outside the allowed set never reaches PVE', async () => {
    resolveVdcForTenantMock.mockResolvedValue(selectedPolicy)
    const PUT = await loadPut()
    const res = await callRoute(PUT, { method: 'PUT', params: baseParams, body: { cpu: 'host' } })

    expect(res.status).toBe(400)
    const json = await res.json()
    expect(json.error).toContain('"host"')
    expect(configWriteBody()).toBeNull()
  })

  it('200: a model inside the allowed set is written', async () => {
    resolveVdcForTenantMock.mockResolvedValue(selectedPolicy)
    const PUT = await loadPut()
    const res = await callRoute(PUT, { method: 'PUT', params: baseParams, body: { cpu: 'x86-64-v2-AES' } })

    expect([200, 202]).toContain(res.status)
    expect(configWriteBody()?.get('cpu')).toBe('x86-64-v2-AES')
  })

  it('400: NUMA is refused when the advanced switch is off', async () => {
    resolveVdcForTenantMock.mockResolvedValue({
      ...selectedPolicy,
      computePolicy: { ...selectedPolicy.computePolicy, cpuAdvancedSettings: false },
    })
    const PUT = await loadPut()
    const res = await callRoute(PUT, { method: 'PUT', params: baseParams, body: { numa: 1 } })

    expect(res.status).toBe(400)
    expect(configWriteBody()).toBeNull()
  })

  it('200: a provider (no vDC) is never constrained', async () => {
    resolveVdcForTenantMock.mockResolvedValue(null)
    const PUT = await loadPut()
    const res = await callRoute(PUT, { method: 'PUT', params: baseParams, body: { cpu: 'host,flags=+aes' } })

    expect([200, 202]).toContain(res.status)
    expect(configWriteBody()?.get('cpu')).toBe('host,flags=+aes')
  })

  describe('reverting a pending change', () => {
    const put = async (policy: object, running: string | undefined) => {
      resolveVdcForTenantMock.mockResolvedValue({ ...selectedPolicy, computePolicy: { ...selectedPolicy.computePolicy, ...policy } })
      pveFetchMock.mockImplementation(async (_c, path: string, opts?: any) =>
        opts?.method ? null : { cpu: path.includes('current=1') ? running : 'x86-64-v2-AES', digest: 'd1' })
      return callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { revert: 'cpu' } })
    }
    const flagsLocked = { cpuModelMode: 'unrestricted', cpuAllowedModels: [], cpuAdvancedSettings: false }

    it.each([
      ['its flags are locked', flagsLocked, 'kvm64,flags=+aes'],
      ['its model is outside the allowed set', { cpuAllowedModels: ['x86-64-v2-AES', 'kvm64'] }, 'host'],
      ['the default model is outside the allowed set', {}, undefined],
    ])('400 when the running CPU could not be written: %s', async (_why, policy, running) => {
      expect((await put(policy, running)).status).toBe(400)
      expect(configWriteBody()).toBeNull()
    })

    it.each([
      ['no flags', flagsLocked, 'host'],
      ['an allowed model', { cpuAllowedModels: ['x86-64-v3'] }, 'x86-64-v3'],
    ])('goes back to a running CPU with %s', async (_why, policy, running) => {
      expect([200, 202]).toContain((await put(policy, running)).status)
      expect(configWriteBody()?.get('revert')).toBe('cpu')
    })
  })

  const lxcParams = { ...baseParams, type: 'lxc' }
  const locked = { ...selectedPolicy, computePolicy: { ...selectedPolicy.computePolicy, cpuAdvancedSettings: false } }

  it.each([{ cpulimit: 0 }, { cpuunits: 5000 }, { delete: 'cpulimit' }])(
    '400: %j is refused on a container when the advanced switch is off',
    async body => {
      resolveVdcForTenantMock.mockResolvedValue(locked)
      const res = await callRoute(await loadPut(), { method: 'PUT', params: lxcParams, body })

      expect(res.status).toBe(400)
      expect((await res.json()).error).toContain('locked by the vDC compute policy')
      expect(configWriteBody()).toBeNull()
    },
  )

  it('200: the limit of a container is written while the advanced switch is on', async () => {
    resolveVdcForTenantMock.mockResolvedValue(selectedPolicy)
    const res = await callRoute(await loadPut(), { method: 'PUT', params: lxcParams, body: { cpulimit: 2 } })

    expect([200, 202]).toContain(res.status)
    expect(configWriteBody()?.get('cpulimit')).toBe('2')
  })
})


describe('PUT config: existing CD-ROM media authorization', () => {
  function mediaOperator(current: Record<string, unknown> = { sata0: 'none,media=cdrom', scsi0: 'local:vm-100-disk-0' }) {
    pveFetchMock.mockImplementation(async (_c, path: string, opts?: any) => {
      if (path === '/cluster/resources?type=vm') return [{ vmid: 100, type: 'qemu', node: 'pve3', pool: 'pool-a' }]
      return opts?.method === 'POST' || opts?.method === 'PUT' ? null : { ...current, digest: 'generation-1' }
    })
    checkPermissionsMock.mockImplementation(async (permissions: string[]) => permissions.every(p => p === 'vm.config.media')
      ? null : Response.json({ error: 'Hardware permission required' }, { status: 403 }))
  }
  it('mounts an ISO on an existing empty SATA optical drive and binds the PVE digest', async () => {
    mediaOperator()
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { sata0: 'local:iso/debian.iso,media=cdrom' } })
    expect(res.status).toBe(200)
    expect(configWriteBody()?.get('sata0')).toBe('local:iso/debian.iso,media=cdrom')
    expect(configWriteBody()?.get('digest')).toBe('generation-1')
  })
  it('ejects a mounted ISO without deleting the drive', async () => {
    mediaOperator({ sata0: 'local:iso/debian.iso,media=cdrom,size=1G' })
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { sata0: 'none,media=cdrom' } })
    expect(res.status).toBe(200)
    expect(configWriteBody()?.get('sata0')).toBe('none,media=cdrom')
    expect(configWriteBody()?.has('delete')).toBe(false)
  })
  for (const body of [
    { sata1: 'local:iso/debian.iso,media=cdrom' },
    { scsi0: 'local:iso/debian.iso,media=cdrom' },
    { sata0: 'local:vm-200-disk-0,media=cdrom' },
    { sata0: 'local:32,media=cdrom' },
    { sata0: 'local:iso/debian.iso,media=cdrom,cache=writeback' },
    { sata0: 'local:iso/debian.iso,media=cdrom', cores: 16 },
    { sata0: 'local:iso/debian.iso,media=cdrom', memory: 16384 },
    { delete: 'sata0' }, { revert: 'sata0' },
  ]) {
    it(`refuses forged hardware changes ${JSON.stringify(body)}`, async () => {
      mediaOperator()
      const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body })
      expect(res.status).toBe(403)
      expect(configWriteBody()).toBeNull()
    })
  }
  it('leaves data disk edits unbound from the PVE digest', async () => {
    mediaOperator({ sata0: 'none,media=cdrom', scsi0: 'local:vm-100-disk-0,size=32G' })
    checkPermissionsMock.mockImplementation(async () => null)
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { scsi0: 'local:vm-100-disk-0,size=32G,cache=writeback' } })
    expect(res.status).toBe(200)
    expect(configWriteBody()?.has('digest')).toBe(false)
  })
  it('binds the digest when a data slot is turned into an optical drive', async () => {
    mediaOperator({ scsi0: 'local:vm-100-disk-0,size=32G' })
    checkPermissionsMock.mockImplementation(async () => null)
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { sata1: 'none,media=cdrom' } })
    expect(res.status).toBe(200)
    expect(configWriteBody()?.get('digest')).toBe('generation-1')
  })
  it('keeps a hardware grant sufficient for existing media changes', async () => {
    mediaOperator()
    checkPermissionsMock.mockImplementation(async (permissions: string[]) => permissions.every(p => p === 'vm.config.hardware')
      ? null : Response.json({ error: 'Media permission absent' }, { status: 403 }))
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { sata0: 'local:iso/debian.iso,media=cdrom' } })
    expect(res.status).toBe(200)
  })
  it('does not bypass vDC storage scope with a media grant', async () => {
    mediaOperator()
    getTenantInfrastructureScopeMock.mockResolvedValue({ kind: 'iaas', vdcScope: {
      connectionIds: new Set(['conn-1']),
      nodesByConnection: new Map([['conn-1', new Set(['pve3'])]]),
      poolsByConnection: new Map([['conn-1', new Set(['pool-a'])]]),
      storagesByConnection: new Map([['conn-1', new Set(['local'])]]),
      storagePoliciesByConnection: new Map(),
    } })
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { sata0: 'foreign:iso/debian.iso,media=cdrom' } })
    expect(res.status).toBe(403)
    expect(configWriteBody()).toBeNull()
  })
  it('rejects a stale client digest and preserves a matching one', async () => {
    mediaOperator()
    const stale = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { sata0: 'none,media=cdrom', digest: 'stale-generation' } })
    expect(stale.status).toBe(409)
    expect(configWriteBody()).toBeNull()
    const current = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { sata0: 'none,media=cdrom', digest: 'generation-1' } })
    expect(current.status).toBe(200)
    expect(configWriteBody()?.get('digest')).toBe('generation-1')
  })
})


describe('GET/PUT config: tenant vDC guest containment', () => {
  function tenantScope(nodes = ['pve3']) {
    return { kind: 'iaas', vdcScope: {
      connectionIds: new Set(['conn-1']),
      nodesByConnection: new Map([['conn-1', new Set(nodes)]]),
      poolsByConnection: new Map([['conn-1', new Set(['pool-a'])]]),
      storagesByConnection: new Map([['conn-1', new Set(['local'])]]),
      storagePoliciesByConnection: new Map(),
    } }
  }
  function inventory(resources: unknown) {
    pveFetchMock.mockImplementation(async (_conn, path: string, opts?: any) => {
      if (path === '/cluster/resources?type=vm') {
        if (resources instanceof Error) throw resources
        return resources
      }
      if (opts?.method === 'POST' || opts?.method === 'PUT') return null
      return { sata0: 'none,media=cdrom', digest: 'generation-1' }
    })
  }
  const mine = { vmid: 100, type: 'qemu', node: 'pve3', pool: 'pool-a' }
  async function request(method: 'GET' | 'PUT') {
    const routes = await import('./route')
    return callRoute(routes[method] as Parameters<typeof callRoute>[0], {
      method, params: baseParams, ...(method === 'PUT' ? { body: { sata0: 'local:iso/debian.iso,media=cdrom' } } : {}),
    })
  }
  for (const method of ['GET', 'PUT'] as const) {
    it(`${method}: allows the tenant's pool using the full authorization union`, async () => {
      getTenantInfrastructureScopeMock.mockResolvedValue(tenantScope())
      inventory([mine])
      expect((await request(method)).status).toBe(200)
      expect(getTenantInfrastructureScopeMock).toHaveBeenCalledWith('tenant-1', { ignoreVdcContext: true })
    })
    // A guest that is not the tenant's answers 404 like a missing one
    // (roadmap#265); its own guest on a node outside the vDC stays a 403.
    for (const [label, resources, status] of [
      ['another tenant pool', [{ ...mine, pool: 'pool-b' }], 404],
      ['no pool', [{ ...mine, pool: '' }], 404],
      ['foreign node on the same connection', [{ ...mine, node: 'pve9' }], 403],
      ['wrong guest type', [{ ...mine, type: 'lxc' }], 404],
      ['unknown VM', [{ ...mine, vmid: 101 }], 404],
    ] as const) {
      it(`${method}: refuses ${label} before reading or writing config`, async () => {
        getTenantInfrastructureScopeMock.mockResolvedValue(tenantScope())
        inventory(resources)
        expect((await request(method)).status).toBe(status)
        expect(pveFetchMock.mock.calls.some(c => String(c[1]).includes('/config'))).toBe(false)
      })
    }
    for (const resources of [new Error('PVE unavailable'), { data: 'unexpected' }]) {
      it(`${method}: fails closed when live ownership cannot be determined`, async () => {
        getTenantInfrastructureScopeMock.mockResolvedValue(tenantScope())
        inventory(resources)
        expect((await request(method)).status).toBe(503)
        expect(pveFetchMock.mock.calls.some(c => String(c[1]).includes('/config'))).toBe(false)
      })
    }
    it(`${method}: rejects an unauthorized requested node before cluster access`, async () => {
      getTenantInfrastructureScopeMock.mockResolvedValue(tenantScope(['pve9']))
      inventory([{ ...mine, node: 'pve9' }])
      expect((await request(method)).status).toBe(403)
      expect(pveFetchMock).not.toHaveBeenCalled()
    })
    it(`${method}: keeps provider/MSP access free of vDC pool masking`, async () => {
      for (const scope of [{ kind: 'provider' }, { kind: 'msp', connectionIds: new Set(['conn-1']) }]) {
        getTenantInfrastructureScopeMock.mockResolvedValue(scope)
        inventory([])
        expect((await request(method)).status).toBe(200)
        expect(pveFetchMock.mock.calls.some(c => c[1] === '/cluster/resources?type=vm')).toBe(false)
      }
    })
  }
  it('GET: rechecks ownership on the authorized destination after a migration', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(tenantScope(['pve3', 'pve4']))
    pveFetchMock.mockImplementation(async (_conn, path: string) => {
      if (path === '/cluster/resources?type=vm') return [{ ...mine, node: 'pve4' }]
      if (path.startsWith('/nodes/pve3/')) throw new Error('Configuration file does not exist')
      return { sata0: 'none,media=cdrom' }
    })
    const res = await request('GET')
    expect(res.status).toBe(200)
    expect(pveFetchMock.mock.calls.some(c => String(c[1]).startsWith('/nodes/pve4/'))).toBe(true)
  })
  it('GET: 404 when the guest is in no node of the cluster (roadmap#265)', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue({ kind: 'provider' })
    pveFetchMock.mockImplementation(async (_conn, path: string) => {
      if (path === '/cluster/resources?type=vm') return []
      throw new Error("PVE 500 /nodes/pve3/qemu/100/config: Configuration file 'nodes/pve3/qemu-server/100.conf' does not exist")
    })
    const res = await request('GET')
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'Guest not found' })
  })
  it('GET: 500, never 404, when the cluster cannot be listed after a missing config', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue({ kind: 'provider' })
    pveFetchMock.mockImplementation(async () => {
      throw new Error("PVE 500 /nodes/pve3/qemu/100/config: Configuration file 'nodes/pve3/qemu-server/100.conf' does not exist")
    })
    expect((await request('GET')).status).toBe(500)
  })
  it('GET: refuses a VM moved outside the tenant pool before the fallback config read', async () => {
    getTenantInfrastructureScopeMock.mockResolvedValue(tenantScope(['pve3', 'pve4']))
    let lookups = 0
    pveFetchMock.mockImplementation(async (_conn, path: string) => {
      if (path === '/cluster/resources?type=vm') {
        lookups++
        return [{ ...mine, node: 'pve4', pool: lookups < 3 ? 'pool-a' : 'pool-b' }]
      }
      if (path.startsWith('/nodes/pve3/')) throw new Error('Configuration file does not exist')
      return { sata0: 'none,media=cdrom' }
    })
    expect((await request('GET')).status).toBe(404)
    expect(pveFetchMock.mock.calls.some(c => String(c[1]).startsWith('/nodes/pve4/'))).toBe(false)
  })

})


describe('PUT config: tenant NIC identity authorization', () => {
  const original = 'virtio=AA:BB:CC:DD:EE:01,bridge=vmbr0,tag=100,trunks=110;120'
  function setConfig(running = original) {
    pveFetchMock.mockImplementation(async (_c, path: string, opts?: any) => {
      if (opts?.method === 'POST' || opts?.method === 'PUT') return null
      return { net0: path.includes('current=1') ? running : original, digest: 'generation-1' }
    })
    checkPermissionsMock.mockImplementation(async (permissions: string[]) => permissions.some(p => ['vm.config.nic.mac', 'vm.config.nic.vlan'].includes(p))
      ? Response.json({ error: 'Explicit NIC permission required' }, { status: 403 }) : null)
  }
  for (const [label, body] of [
    ['MAC change', { net0: original.replace('EE:01', 'EE:02') }],
    ['tag change', { net0: original.replace('tag=100', 'tag=101') }],
    ['trunk change', { net0: original.replace('110;120', '110;130') }],
    ['omitted identity', { net0: 'virtio,bridge=vmbr0' }],
    ['new NIC explicit identity', { net1: original }],
  ] as const) {
    it(`refuses ${label} before PVE writes`, async () => {
      setConfig()
      const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body })
      expect(res.status).toBe(403)
      expect(configWriteBody()).toBeNull()
    })
  }
  it('preserves link-only rights and binds the mutation to the PVE digest', async () => {
    setConfig()
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { net0: original + ',link_down=1' } })
    expect(res.status).toBe(200)
    expect(checkPermissionsMock).toHaveBeenCalledWith(['vm.config.nic.link'], 'vm', 'res')
    expect(configWriteBody()?.get('digest')).toBe('generation-1')
  })
  it('refuses a revert that changes protected running values', async () => {
    setConfig(original.replace('EE:01', 'EE:02'))
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { revert: 'net0' } })
    expect(res.status).toBe(403)
    expect(configWriteBody()).toBeNull()
  })
  it('rejects duplicate protected properties with a 400', async () => {
    setConfig()
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { net0: original + ',tag=101' } })
    expect(res.status).toBe(400)
    expect(configWriteBody()).toBeNull()
  })
  it('accepts explicit rights without weakening the network allow-list', async () => {
    setConfig()
    checkPermissionsMock.mockResolvedValue(null)
    getAllowedNetworksForTenantMock.mockResolvedValue(new Map([['vmbr0', { kind: 'shared', vlanRanges: [{ start: 100, end: 199 }] }]]))
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { net0: original.replace('tag=100', 'tag=900') } })
    expect(res.status).toBe(403)
    expect(configWriteBody()).toBeNull()
  })
})

describe('PUT config: the NIC firewall flag of a vDC guest stays the provider\'s (#1539)', () => {
  const vdc = { vdcId: 'v1', poolName: 'vdc-a', quota: null, storagePolicies: [], computePolicy: { cpuModelMode: 'unrestricted', cpuAllowedModels: [], cpuDefaultModel: null, cpuAdvancedSettings: true } }
  const filtered = 'virtio=BC:24:11:05:71:AA,bridge=vmbr0,firewall=1'
  const unfiltered = 'virtio=BC:24:11:05:71:AB,bridge=vmbr0'
  function setConfig(running: Record<string, string> = {}) {
    pveFetchMock.mockImplementation(async (_c, path: string, opts?: any) => {
      if (opts?.method === 'POST' || opts?.method === 'PUT') return null
      return path.includes('current=1') ? { net0: filtered, ...running, digest: 'g1' } : { net0: filtered, net1: unfiltered, digest: 'g1' }
    })
  }

  it('keeps firewall=1 when a vDC tenant unticks it', async () => {
    setConfig()
    resolveVdcForTenantMock.mockResolvedValue(vdc)
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { net0: 'virtio=BC:24:11:05:71:AA,bridge=vmbr0,firewall=0' } })
    expect(res.status).toBe(200)
    expect(configWriteBody()?.get('net0')).toBe(filtered)
  })

  it('keeps a NIC unfiltered when a vDC tenant ticks it', async () => {
    setConfig()
    resolveVdcForTenantMock.mockResolvedValue(vdc)
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { net1: `${unfiltered},firewall=1` } })
    expect(res.status).toBe(200)
    expect(configWriteBody()?.get('net1')).toBe(unfiltered)
  })

  it('filters a NIC a vDC tenant adds', async () => {
    setConfig()
    resolveVdcForTenantMock.mockResolvedValue(vdc)
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { net2: 'virtio,bridge=vmbr0,firewall=0' } })
    expect(res.status).toBe(200)
    expect(configWriteBody()?.get('net2')).toBe('virtio,bridge=vmbr0,firewall=1')
  })

  it('403 on a revert that would switch the firewall off, before PVE writes', async () => {
    setConfig({ net0: 'virtio=BC:24:11:05:71:AA,bridge=vmbr0' })
    resolveVdcForTenantMock.mockResolvedValue(vdc)
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { revert: 'net0' } })
    expect(res.status).toBe(403)
    expect(configWriteBody()).toBeNull()
  })

  for (const [label, revert] of [['an array', ['net0']], ['semicolons', 'tags;net0'], ['spaces', 'tags net0']] as const) {
    it(`reads a revert spelled with ${label} as PVE does`, async () => {
      setConfig({ net0: 'virtio=BC:24:11:05:71:AA,bridge=vmbr0' })
      resolveVdcForTenantMock.mockResolvedValue(vdc)
      const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { revert } })
      expect(res.status).toBe(Array.isArray(revert) ? 400 : 403)
      expect(configWriteBody()).toBeNull()
    })
  }

  it('leaves the flag to a caller outside a vDC', async () => {
    setConfig()
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { net0: 'virtio=BC:24:11:05:71:AA,bridge=vmbr0' } })
    expect(res.status).toBe(200)
    expect(configWriteBody()?.get('net0')).toBe('virtio=BC:24:11:05:71:AA,bridge=vmbr0')
  })
})

describe('PUT config: datacenter User Tag Access (#1208)', () => {
  const withTags = (tags: string) => pveFetchMock.mockImplementation(async (_conn, _path, opts?: any) => {
    if (opts?.method === 'POST' || opts?.method === 'PUT') return null
    return { tags }
  })

  it('checks the change against the current tags and writes it when allowed', async () => {
    withTags('web')
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { tags: 'web;db' } })

    expect(res.status).toBe(200)
    expect(enforceGuestTagAccessMock).toHaveBeenCalledWith({ connId: 'conn-1', conn: { id: 'conn-1' }, oldTags: 'web', newTags: 'web;db' })
    expect(configWriteBody()?.get('tags')).toBe('web;db')
  })

  it('applies the change to the tags Proxmox has now, not to the list the editor was showing (#1630)', async () => {
    pveFetchMock.mockImplementation(async (_conn, _path, opts?: any) =>
      opts?.method ? null : { tags: 'renamed', digest: 'd1' })
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { tags: 'old;extra', baseTags: 'old' } })

    expect(res.status).toBe(200)
    expect((await readJson<any>(res)).tags).toEqual(['renamed', 'extra'])
    expect(configWriteBody()?.get('tags')).toBe('renamed;extra')
    // Bound to the config the merge was made on: PVE refuses if it moved again.
    expect(configWriteBody()?.get('digest')).toBe('d1')
    expect(configWriteBody()?.has('baseTags')).toBe(false)
    expect(enforceGuestTagAccessMock).toHaveBeenCalledWith(expect.objectContaining({ oldTags: 'renamed', newTags: 'renamed;extra' }))
  })

  it('deletes the key when the change leaves no tag, next to the other keys to delete', async () => {
    withTags('web')
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { tags: '', baseTags: 'web', delete: 'description' } })

    expect((await readJson<any>(res)).tags).toEqual([])
    expect(configWriteBody()?.get('delete')).toBe('description,tags')
    expect(configWriteBody()?.has('tags')).toBe(false)
    expect(enforceGuestTagAccessMock).toHaveBeenCalledWith(expect.objectContaining({ oldTags: 'web', newTags: '' }))
  })

  it.each([
    ['a tag the guest already has', 'web;db', { tags: 'db', baseTags: '' }, ['web', 'db']],
    ['a tag the guest does not have, removed', 'web', { tags: '', baseTags: 'gone' }, ['web']],
    ['a tag removed from a guest without tags', undefined, { tags: '', baseTags: 'gone' }, []],
  ])('writes nothing when the tags do not change: %s (#1630)', async (_label, tags, body, result) => {
    withTags(tags as any)
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body })

    expect(res.status).toBe(200)
    expect((await readJson<any>(res)).tags).toEqual(result)
    expect(enforceGuestTagAccessMock).toHaveBeenCalled()
    expect(configWriteBody()).toBeNull()
  })

  it.each([
    ['a field', { tags: 'web', baseTags: 'web', onboot: 1 }, 'onboot', '1'],
    ['a deletion', { tags: 'web', baseTags: 'web', delete: 'description' }, 'delete', 'description'],
  ])('still writes %s sent with tags that do not change (#1630)', async (_label, body, key, value) => {
    withTags('web')
    await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body })

    expect(configWriteBody()?.get(key)).toBe(value)
  })

  it.each([
    ['checksum mismatch (file change by other user?)', 409, 'VM configuration changed; reload before saving'],
    ['storage is down', 500, 'PVE 500: storage is down'],
  ])('answers a refused tag write: %s (#1630)', async (reason, status, error) => {
    pveFetchMock.mockImplementation(async (_conn, _path, opts?: any) => {
      if (opts?.method) throw new Error(`PVE 500: ${reason}`)
      return { tags: 'web', digest: 'd1' }
    })
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { tags: 'web;db', baseTags: 'web' } })

    expect(res.status).toBe(status)
    expect((await readJson<any>(res)).error).toBe(error)
  })

  it.each([
    ['baseTags without tags', { baseTags: 'web', onboot: 1 }],
    ['baseTags that is not a list of tags', { tags: 'web', baseTags: { a: 1 } }],
    ['baseTags with tags deleted', { tags: 'web', baseTags: 'web', delete: 'tags' }],
  ])('400: %s', async (_label, body) => {
    withTags('web')
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body })

    expect(res.status).toBe(400)
    expect(configWriteBody()).toBeNull()
  })

  it('treats delete=tags as clearing every tag', async () => {
    withTags('web')
    await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { delete: 'onboot, tags' } })

    expect(enforceGuestTagAccessMock).toHaveBeenCalledWith(expect.objectContaining({ oldTags: 'web', newTags: '' }))
  })

  it('answers the refusal and never writes the config', async () => {
    enforceGuestTagAccessMock.mockResolvedValue(new Response(JSON.stringify({ error: 'no', code: 'TAG_ACCESS_DENIED' }), { status: 403 }))
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { tags: 'nope' } })

    expect(res.status).toBe(403)
    expect(configWriteBody()).toBeNull()
  })

  it('does not look at tag access for an edit without tags', async () => {
    await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { onboot: 1, delete: 'description' } })

    expect(enforceGuestTagAccessMock).not.toHaveBeenCalled()
  })
})

const gpuSnapshot = {
  error: null, mappingsError: null, guestsError: null,
  nodes: [{ node: 'pve1', online: true, error: null }, { node: 'pve3', online: true, error: null }, { node: 'pve9', online: true, error: null }],
  devices: [{ key: 'conn-1:pve9:0000:03:00', connId: 'conn-1', node: 'pve9', id: '0000:03:00.0', slot: '0000:03:00', functions: ['0000:03:00.0'], displayFunctions: ['0000:03:00.0'], vendorId: '0x10de', deviceId: '0x2231', kind: 'gpu', mappings: ['gpu-pve9-03-00'] }],
  allocations: [],
}

describe('PUT config: GPUs of a vDC go through its GPU section (#672)', () => {
  const vdc = { vdcId: 'v1', poolName: 'vdc-a', quota: null, storagePolicies: [], computePolicy: { cpuModelMode: 'unrestricted', cpuAllowedModels: [], cpuDefaultModel: null, cpuAdvancedSettings: true } }
  /** The VM as PVE reads it: /config (pending values) and /pending rows (current and pending). */
  const pveConfig = (config: Record<string, unknown>, rows?: unknown[]) =>
    pveFetchMock.mockImplementation(async (_conn: any, path: any, opts?: any) => {
      if (opts?.method) return null
      if (String(path).endsWith('/pending')) return rows ?? Object.entries(config).map(([key, value]) => ({ key, value }))
      return config
    })

  beforeEach(() => {
    pveConfig({})
  })

  it('409 gpu_via_my_vdc: a vDC tenant adding a GPU never reaches PVE', async () => {
    resolveVdcForTenantMock.mockResolvedValue(vdc)
    tenantAddsGpuMock.mockResolvedValue('adds')
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { hostpci0: 'mapping=gpu-n1-03-00' } })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'gpu_via_my_vdc' })
    expect(tenantAddsGpuMock).toHaveBeenCalledWith('conn-1', 'pve3', { hostpci0: 'mapping=gpu-n1-03-00' }, {}, {})
    expect(configWriteBody()).toBeNull()
  })

  it('409 gpu_via_my_vdc: a GPU mapping of another node of the cluster, on the real guard', async () => {
    const real = await vi.importActual<typeof import('@/lib/gpu/vdcGuard')>('@/lib/gpu/vdcGuard')
    tenantAddsGpuMock.mockImplementation(real.tenantAddsGpu)
    getConnectionGpusMock.mockResolvedValue(gpuSnapshot)
    resolveVdcForTenantMock.mockResolvedValue(vdc)
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { hostpci0: 'mapping=gpu-pve9-03-00' } })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'gpu_via_my_vdc' })
    expect(configWriteBody()).toBeNull()
  })

  it('503 gpu_check_unavailable: the GPU collection cannot tell, nothing reaches PVE', async () => {
    resolveVdcForTenantMock.mockResolvedValue(vdc)
    tenantAddsGpuMock.mockResolvedValue('unknown')
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { hostpci0: 'mapping=nic' } })
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'gpu_check_unavailable' })
    expect(configWriteBody()).toBeNull()
  })

  it('a hostpciN that adds no GPU (a NIC) reaches PVE, compared with the current value', async () => {
    resolveVdcForTenantMock.mockResolvedValue(vdc)
    pveConfig({ hostpci1: '0000:05:00' })
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { hostpci1: '0000:06:00' } })
    expect(res.status).toBe(200)
    expect(tenantAddsGpuMock).toHaveBeenCalledWith('conn-1', 'pve3', { hostpci1: '0000:06:00' }, { hostpci1: '0000:05:00' }, { hostpci1: ['0000:05:00'] })
    expect(configWriteBody()?.get('hostpci1')).toBe('0000:06:00')
  })

  it('409 gpu_via_my_vdc: a write over a slot whose GPU removal is pending, on the real guard', async () => {
    const real = await vi.importActual<typeof import('@/lib/gpu/vdcGuard')>('@/lib/gpu/vdcGuard')
    tenantAddsGpuMock.mockImplementation(real.tenantAddsGpu)
    getConnectionGpusMock.mockResolvedValue(gpuSnapshot)
    resolveVdcForTenantMock.mockResolvedValue(vdc)
    // The VM runs the GPU of hostpci0: /config no longer shows it, /pending does.
    pveConfig({ digest: 'd1' }, [{ key: 'digest', value: 'd1' }, { key: 'hostpci0', value: 'mapping=gpu-pve9-03-00', delete: 1 }])
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { hostpci0: 'mapping=nic' } })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'gpu_via_my_vdc' })
    expect(configWriteBody()).toBeNull()
  })

  it('503 gpu_check_unavailable when the pending view of the VM cannot be read', async () => {
    resolveVdcForTenantMock.mockResolvedValue(vdc)
    pveFetchMock.mockImplementation(async (_conn: any, path: any, opts?: any) => {
      if (opts?.method) return null
      if (String(path).endsWith('/pending')) throw new Error('PVE 500')
      return {}
    })
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { hostpci0: 'mapping=nic' } })
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'gpu_check_unavailable' })
    expect(tenantAddsGpuMock).not.toHaveBeenCalled()
    expect(configWriteBody()).toBeNull()
  })

  it('reads /pending once, and only when a hostpciN is written', async () => {
    resolveVdcForTenantMock.mockResolvedValue(vdc)
    await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { hostpci0: 'mapping=nic' } })
    expect(pveFetchMock.mock.calls.filter((c) => String(c[1]).endsWith('/pending'))).toHaveLength(1)
    pveFetchMock.mockClear()
    await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { onboot: 1 } })
    expect(pveFetchMock.mock.calls.filter((c) => String(c[1]).endsWith('/pending'))).toHaveLength(0)
  })

  it('a removal or an unchanged entry is never looked at', async () => {
    resolveVdcForTenantMock.mockResolvedValue(vdc)
    pveConfig({ hostpci0: 'mapping=a5000' })
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { hostpci0: 'mapping=a5000', delete: 'hostpci1' } })
    expect(res.status).toBe(200)
    expect(tenantAddsGpuMock).not.toHaveBeenCalled()
    expect(checkVdcQuotaMock).not.toHaveBeenCalled()
  })

  it('the provider adds a GPU without the check', async () => {
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { hostpci0: 'mapping=gpu-n1-03-00' } })
    expect(res.status).toBe(200)
    expect(tenantAddsGpuMock).not.toHaveBeenCalled()
    expect(configWriteBody()?.get('hostpci0')).toBe('mapping=gpu-n1-03-00')
  })
})


describe('GET config: provisioning of a clone (roadmap#265)', () => {
  async function loadGet() {
    const mod = await import('./route')
    return mod.GET as Parameters<typeof callRoute>[0]
  }
  beforeEach(async () => {
    const { resetGuestProvisioning } = await import('@/lib/vdc/guestProvisioning')
    resetGuestProvisioning()
  })

  it('reports the steps a clone still goes through, then nothing once they are done', async () => {
    const { beginProvisioning } = await import('@/lib/vdc/guestProvisioning')
    const done = beginProvisioning('conn-1', '100', ['ipam'])
    let json = await readJson<any>(await callRoute(await loadGet(), { method: 'GET', params: baseParams }))
    expect(json.provisioning).toEqual({ state: 'running', failures: [] })

    done('ipam')
    json = await readJson<any>(await callRoute(await loadGet(), { method: 'GET', params: baseParams }))
    expect(json.provisioning).toBeUndefined()
  })

  it('reports a failed step', async () => {
    const { beginProvisioning } = await import('@/lib/vdc/guestProvisioning')
    beginProvisioning('conn-1', '100', ['ipam'])('ipam', 'subnet exhausted')
    const json = await readJson<any>(await callRoute(await loadGet(), { method: 'GET', params: baseParams }))
    expect(json.provisioning).toEqual({ state: 'failed', failures: ['ipam: subnet exhausted'] })
  })
})

describe('PUT config: a NIC without a tag on a VLAN-aware shared bridge', () => {
  const mac = 'virtio=AA:BB:CC:DD:EE:01'
  function guest(current: string, running = current) {
    pveFetchMock.mockImplementation(async (_c, path: string, opts?: any) => {
      if (opts?.method === 'POST' || opts?.method === 'PUT') return null
      if (path === '/nodes/pve3/network') return [{ iface: 'vmbr0', type: 'bridge', bridge_vlan_aware: 1 }]
      return { net0: path.includes('current=1') ? running : current }
    })
    // The usual tenant administrator: every right but the NIC identity ones.
    checkPermissionsMock.mockImplementation(async (permissions: string[]) => permissions.some(p => p.startsWith('vm.config.nic.vlan') || p === 'vm.config.nic.mac')
      ? Response.json({ error: 'Explicit NIC permission required' }, { status: 403 }) : null)
    const networks: Map<string, any> = new Map([['vmbr0', { kind: 'shared' as const, vlanRanges: [{ start: 100, end: 199 }] }]])
    networks.set('vnetacme', { kind: 'vnet', vlanRanges: [] })
    getAllowedNetworksForTenantMock.mockResolvedValue(networks)
  }
  const put = async (body: Record<string, unknown>) => callRoute(await loadPut(), { method: 'PUT', params: baseParams, body })

  it('is limited to the native VLAN on any edit, without the VLAN right', async () => {
    guest(`${mac},bridge=vmbr0`)
    expect((await put({ net0: `${mac},bridge=vmbr0,link_down=1` })).status).toBe(200)
    expect(configWriteBody()?.get('net0')).toBe(`${mac},bridge=vmbr0,link_down=1,tag=1`)
  })

  it('keeps its native VLAN tag when a client leaves it out, without the VLAN right', async () => {
    guest(`${mac},bridge=vmbr0,tag=1`)
    expect((await put({ net0: `${mac},bridge=vmbr0` })).status).toBe(200)
    expect(configWriteBody()?.get('net0')).toBe(`${mac},bridge=vmbr0,tag=1`)
  })

  it('moves between a VNet and the shared bridge, without the VLAN right', async () => {
    guest(`${mac},bridge=vnetacme`)
    expect((await put({ net0: `${mac},bridge=vmbr0` })).status).toBe(200)
    expect(configWriteBody()?.get('net0')).toBe(`${mac},bridge=vmbr0,tag=1`)

    guest(`${mac},bridge=vmbr0,tag=1`)
    pveFetchMock.mockClear()
    expect((await put({ net0: `${mac},bridge=vnetacme` })).status).toBe(200)
    expect(configWriteBody()?.get('net0')).toBe(`${mac},bridge=vnetacme`)
  })

  it('still needs the VLAN right for a tag of the pool', async () => {
    guest(`${mac},bridge=vmbr0,tag=1`)
    expect((await put({ net0: `${mac},bridge=vmbr0,tag=150` })).status).toBe(403)
    expect(configWriteBody()).toBeNull()
  })

  it('does not come back through the revert of a pending correction', async () => {
    guest(`${mac},bridge=vmbr0,tag=1`, `${mac},bridge=vmbr0`)
    expect((await put({ revert: 'net0' })).status).toBe(403)
    expect(configWriteBody()).toBeNull()
  })

  it('reads the bridges of the node only when a NIC is written', async () => {
    guest(`${mac},bridge=vmbr0`)
    await put({ cores: 2 })
    expect(pveFetchMock.mock.calls.some(c => c[1] === '/nodes/pve3/network')).toBe(false)
  })
})

describe('PUT config: tags while a rollback is putting the zone of the guest back', () => {
  it.each([[true, false], [false, true]])('answers 409 to a tag write, held before the read %s, after it %s', async (before, after) => {
    zoneTagsHeldMock.mockReset().mockReturnValueOnce(before).mockReturnValueOnce(after)
    const res = await callRoute(await loadPut(), { method: 'PUT', params: baseParams, body: { tags: 'web' } })
    expect(res.status).toBe(409)
    expect(configWriteBody()).toBeNull()
    zoneTagsHeldMock.mockReset().mockReturnValue(false)
  })
})
