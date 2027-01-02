/**
 * POST /api/v1/connections/[id]/nodes/[node]/vzdump: the backup destination
 * is a WRITE, judged on the tenant's writable storages (#894). A read-only
 * ISO library the tenant can see is never a valid vzdump target.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The API token guard is covered by routeGuard.test.ts and writeContract.test.ts:
// pass-through so this file keeps testing the handler, as for a session caller.
vi.mock('@/lib/api-tokens/routeGuard', () => ({
  withPublicApiGuard: (_entryId: string, handler: any) => handler,
}))

import { callRoute } from '@/__tests__/setup/route-test'

const { checkPermissionMock, getCurrentTenantIdMock, getInfraMock, getConnectionByIdMock, pveFetchMock, backupRefusalMock } = vi.hoisted(() => ({
  backupRefusalMock: vi.fn(),
  checkPermissionMock: vi.fn(),
  getCurrentTenantIdMock: vi.fn(),
  getInfraMock: vi.fn(),
  getConnectionByIdMock: vi.fn(),
  pveFetchMock: vi.fn(),
}))

vi.mock('@/lib/rbac', () => ({
  // Storage-scope helpers (#921): the id builder is the real shape, the
  // perimeter is unrestricted unless a test overrides it.
  buildStorageResourceId: (id: string, storage: string) => `${id}:${storage}`,
  getRequestStorageGrantPerimeter: async () => null,
  filterStoragesByGrant: (items: any[], p: any, of: (i: any) => string) => (p?.restricted ? items.filter((i: any) => p.storages.has(of(i))) : items),
  checkPermission: (...a: unknown[]) => checkPermissionMock(...a),
  buildNodeResourceId: (id: string, node: string) => `${id}:${node}`,
  PERMISSIONS: { VM_BACKUP: 'vm.backup' },
}))
vi.mock('@/lib/tenant', () => ({
  getCurrentTenantId: (...a: unknown[]) => getCurrentTenantIdMock(...a),
  DEFAULT_TENANT_ID: 'default',
}))
vi.mock('@/lib/tenant/infraScope', () => ({
  getTenantInfrastructureScope: (...a: unknown[]) => getInfraMock(...a),
  maskingScope: (infra: any) => (infra?.kind === 'iaas' ? infra.vdcScope : null),
}))
vi.mock('@/lib/connections/getConnection', () => ({
  getConnectionById: (...a: unknown[]) => getConnectionByIdMock(...a),
}))
vi.mock('@/lib/proxmox/client', async (io) => {
  const actual = await io<typeof import('@/lib/proxmox/client')>()
  return { ...actual, pveFetch: (...a: unknown[]) => pveFetchMock(...a) }
})

vi.mock('@/lib/vdc/backupUsage', () => ({ vdcBackupQuotaRefusal: (...a: unknown[]) => backupRefusalMock(...a) }))

const params = { id: 'conn-1', node: 'pve1' }

function libraryScope() {
  return {
    kind: 'iaas',
    vdcScope: {
      connectionIds: new Set(['conn-1']),
      nodesByConnection: new Map([['conn-1', new Set(['pve1'])]]),
      poolsByConnection: new Map([['conn-1', new Set(['p1'])]]),
      storagesByConnection: new Map([['conn-1', new Set(['ceph', 'isolib'])]]),
      writableStoragesByConnection: new Map([['conn-1', new Set(['ceph'])]]),
      isoLibrariesByConnection: new Map([['conn-1', new Set(['isolib'])]]),
    },
  }
}

// vmid 100 lives in the vDC pool p1; a stranger (vmid 999) does not.
const clusterResources = [{ vmid: 100, type: 'qemu', node: 'pve1', pool: 'p1' }]

beforeEach(() => {
  vi.clearAllMocks()
  checkPermissionMock.mockResolvedValue(null)
  getCurrentTenantIdMock.mockResolvedValue('tenant-1')
  getInfraMock.mockResolvedValue(libraryScope())
  getConnectionByIdMock.mockResolvedValue({ id: 'conn-1' })
  backupRefusalMock.mockResolvedValue(null)
  pveFetchMock.mockImplementation(async (_conn: unknown, path: string) =>
    String(path).includes('/cluster/resources') ? clusterResources : 'UPID:pve1:vzdump:1')
})

describe('POST vzdump: read-only ISO library destination (#894)', () => {
  it('403: a library storage is refused as backup destination and PVE is never called', async () => {
    const { POST } = await import('./route')
    const res = await callRoute(POST as Parameters<typeof callRoute>[0], {
      method: 'POST', params, body: { vmid: 100, storage: 'isolib' },
    })
    expect(res.status).toBe(403)
    expect(((await res.json()) as { error: string }).error).toMatch(/read-only ISO library/)
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  it('403: a storage outside the scope keeps the generic refusal', async () => {
    const { POST } = await import('./route')
    const res = await callRoute(POST as Parameters<typeof callRoute>[0], {
      method: 'POST', params, body: { vmid: 100, storage: 'elsewhere' },
    })
    expect(res.status).toBe(403)
    expect(((await res.json()) as { error: string }).error).toMatch(/not authorised/)
  })

  it('the writable storage next to the library reaches the PVE vzdump call', async () => {
    const { POST } = await import('./route')
    const res = await callRoute(POST as Parameters<typeof callRoute>[0], {
      method: 'POST', params, body: { vmid: 100, storage: 'ceph' },
    })
    expect(res.status).toBe(200)
    expect(pveFetchMock).toHaveBeenCalled()
  })

  it('a scope without the writable map keeps every visible storage writable (legacy fixture)', async () => {
    getInfraMock.mockResolvedValue({
      kind: 'iaas',
      vdcScope: {
        connectionIds: new Set(['conn-1']),
        nodesByConnection: new Map([['conn-1', new Set(['pve1'])]]),
        poolsByConnection: new Map([['conn-1', new Set(['p1'])]]),
        storagesByConnection: new Map([['conn-1', new Set(['ceph', 'isolib'])]]),
      },
    })
    const { POST } = await import('./route')
    const res = await callRoute(POST as Parameters<typeof callRoute>[0], {
      method: 'POST', params, body: { vmid: 100, storage: 'isolib' },
    })
    expect(res.status).toBe(200)
  })
})

describe('POST vzdump: destination judged on the storage (#921)', () => {
  it('checks vm.backup on the node AND on the storage, refusing a destination outside the grant', async () => {
    getInfraMock.mockResolvedValue({ kind: 'provider' })
    checkPermissionMock.mockImplementation(async (_p: string, type: string, id: string) =>
      type === 'storage' && id !== 'conn-1:pbs' ? Response.json({ error: 'Permission denied: vm.backup' }, { status: 403 }) : null)
    const { POST } = await import('./route')

    const refused = await callRoute(POST as any, { params, method: 'POST', body: { vmid: 100, storage: 'local' } })
    expect(refused.status).toBe(403)
    expect(pveFetchMock).not.toHaveBeenCalled()

    const allowed = await callRoute(POST as any, { params, method: 'POST', body: { vmid: 100, storage: 'pbs' } })
    expect(allowed.status).toBe(200)
    expect(checkPermissionMock).toHaveBeenCalledWith('vm.backup', 'node', 'conn-1:pve1')
    expect(checkPermissionMock).toHaveBeenCalledWith('vm.backup', 'storage', 'conn-1:pbs')
  })
})

describe('POST vzdump: guest ownership (tenant may only back up its own guests)', () => {
  it('404: a vmid outside the vDC pool is refused and PVE is never called', async () => {
    const { POST } = await import('./route')
    const res = await callRoute(POST as Parameters<typeof callRoute>[0], {
      method: 'POST', params, body: { vmid: 999, storage: 'ceph' },
    })
    expect(res.status).toBe(404)
    expect(((await res.json()) as { error: string }).error).toMatch(/Guest not found/)
    expect(pveFetchMock).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining('/vzdump'), expect.anything())
  })

  it('403: "all" is never a tenant backup request', async () => {
    const { POST } = await import('./route')
    const res = await callRoute(POST as Parameters<typeof callRoute>[0], {
      method: 'POST', params, body: { vmid: 100, storage: 'ceph', all: 1 },
    })
    expect(res.status).toBe(403)
    expect(((await res.json()) as { error: string }).error).toMatch(/all/)
  })

  it('200: a vmid inside the vDC pool reaches the PVE vzdump call', async () => {
    const { POST } = await import('./route')
    const res = await callRoute(POST as Parameters<typeof callRoute>[0], {
      method: 'POST', params, body: { vmid: 100, storage: 'ceph' },
    })
    expect(res.status).toBe(200)
  })
})

// Proxmox takes the request and fails the task at once: a failure to report,
// to the provider too, for a request that could never work.
describe('POST vzdump: a storage that takes no backup', () => {
  const answers = (backup: unknown) =>
    pveFetchMock.mockImplementation(async (_conn: unknown, path: string) => {
      if (String(path).includes('/cluster/resources')) return clusterResources
      return String(path).endsWith('/nodes/pve1/storage?content=backup') ? backup : 'UPID:pve1:vzdump:1'
    })
  const backup = async () => callRoute((await import('./route')).POST as Parameters<typeof callRoute>[0], { method: 'POST', params, body: { vmid: 100, storage: 'ceph' } })
  const posted = () => pveFetchMock.mock.calls.some(([, path]) => String(path).endsWith('/vzdump'))

  it('is refused before Proxmox starts a task', async () => {
    answers([{ storage: 'pbs', content: 'backup' }])
    const res = await backup()
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toBe('Storage "ceph" does not take backups on this node.')
    expect(posted()).toBe(false)
  })

  it('a storage of the list is used', async () => {
    answers([{ storage: 'pbs' }, { storage: 'ceph' }])
    expect((await backup()).status).toBe(200)
    expect(posted()).toBe(true)
  })
})

describe('POST vzdump: vDC backup quota (maxBackups)', () => {
  const resources = [100, 101, 102].map(vmid => ({ vmid, type: 'qemu', node: 'pve1', pool: 'p1' }))
  const post = async () => (await import('./route')).POST as Parameters<typeof callRoute>[0]
  const vzdumpPosted = () => pveFetchMock.mock.calls.some(([, path]) => String(path).endsWith('/vzdump'))

  beforeEach(() => {
    pveFetchMock.mockImplementation(async (_conn: unknown, path: string) =>
      String(path).includes('/cluster/resources') ? resources : 'UPID:pve1:vzdump:1')
  })

  it('counts every guest of the request and stops at the quota refusal', async () => {
    const { NextResponse } = await import('next/server')
    backupRefusalMock.mockResolvedValue(NextResponse.json({ error: 'Quota exceeded', violations: ['Backups: 8/10 used, +3 requested exceeds quota'] }, { status: 409 }))

    const res = await callRoute(await post(), { method: 'POST', params, body: { vmid: '100,101,102', storage: 'ceph' } })

    expect(res.status).toBe(409)
    expect(backupRefusalMock).toHaveBeenCalledWith('tenant-1', 'conn-1', { id: 'conn-1' }, 3, 'ceph')
    expect(vzdumpPosted()).toBe(false)
  })

  it('starts the backup when the quota lets it through', async () => {
    const res = await callRoute(await post(), { method: 'POST', params, body: { vmid: '100', storage: 'ceph' } })

    expect(res.status).toBe(200)
    expect(backupRefusalMock).toHaveBeenCalledWith('tenant-1', 'conn-1', { id: 'conn-1' }, 1, 'ceph')
    expect(vzdumpPosted()).toBe(true)
  })

  // Proxmox backs a guest up once per mention ("vzdump 100 100" = two
  // backups, seen on PVE 9.2): the list is sent without repeats, so the
  // count and what Proxmox does agree.
  it('counts a guest named twice once, and sends it to Proxmox once', async () => {
    await callRoute(await post(), { method: 'POST', params, body: { vmid: '100,100, 101', storage: 'ceph' } })

    expect(backupRefusalMock).toHaveBeenCalledWith('tenant-1', 'conn-1', { id: 'conn-1' }, 2, 'ceph')
    const vzdump = pveFetchMock.mock.calls.find(([, path]) => String(path).endsWith('/vzdump'))
    expect(new URLSearchParams(String(vzdump?.[2]?.body)).get('vmid')).toBe('100,101')
  })

  it('sends a provider list without repeats too', async () => {
    getCurrentTenantIdMock.mockResolvedValue('default')

    await callRoute(await post(), { method: 'POST', params, body: { vmid: '100,100', storage: 'ceph' } })

    const vzdump = pveFetchMock.mock.calls.find(([, path]) => String(path).endsWith('/vzdump'))
    expect(new URLSearchParams(String(vzdump?.[2]?.body)).get('vmid')).toBe('100')
  })

  it('does not meter a provider backup', async () => {
    getCurrentTenantIdMock.mockResolvedValue('default')

    const res = await callRoute(await post(), { method: 'POST', params, body: { vmid: '100', storage: 'ceph' } })

    expect(res.status).toBe(200)
    expect(backupRefusalMock).not.toHaveBeenCalled()
  })
})

describe('POST vzdump: a guest whose CPU settings are being put back', () => {
  it('waits for them with 409 and starts no backup', async () => {
    const { keepGuestCpu, resetCpuHolds } = await import('@/lib/vdc/cpuKeep')
    const { POST } = await import('./route')
    const target = { conn: {} as any, connectionId: 'conn-1', vmid: 100, taskNode: 'pve1', configPath: '/c' }
    void keepGuestCpu({ cpulimit: '1' }, target, () => new Promise(() => {}))

    const backup = () => callRoute(POST as Parameters<typeof callRoute>[0], { method: 'POST', params, body: { vmid: 100, storage: 'ceph' } })
    const res = await backup()
    expect(res.status).toBe(409)
    expect(((await res.json()) as { code: string }).code).toBe('CPU_BUSY')
    expect(pveFetchMock.mock.calls.some(([, path]) => String(path).endsWith('/vzdump'))).toBe(false)

    resetCpuHolds()
    expect((await backup()).status).toBe(200)
  })
})
