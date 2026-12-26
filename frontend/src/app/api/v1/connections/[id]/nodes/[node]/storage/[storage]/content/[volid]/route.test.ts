import { describe, it, expect, vi, beforeEach } from 'vitest'

// The API token guard is covered by routeGuard.test.ts and writeContract.test.ts:
// pass-through so this file keeps testing the handler, as for a session caller.
vi.mock('@/lib/api-tokens/routeGuard', () => ({
  withPublicApiGuard: (_entryId: string, handler: any) => handler,
}))

import { callRoute, readJson } from '@/__tests__/setup/route-test'

vi.mock('@/lib/rbac', () => ({
  // Storage-scope helpers (#921): the id builder is the real shape, the
  // perimeter is unrestricted unless a test overrides it.
  buildStorageResourceId: (id: string, storage: string) => `${id}:${storage}`,
  getRequestStorageGrantPerimeter: async () => null,
  filterStoragesByGrant: (items: any[], p: any, of: (i: any) => string) => (p?.restricted ? items.filter((i: any) => p.storages.has(of(i))) : items),
  checkPermission: vi.fn<(...args: any[]) => Promise<Response | null>>(),
  PERMISSIONS: {
    CONNECTION_VIEW: 'connection.view',
    STORAGE_DELETE: 'storage.delete',
  },
}))

// Keep the real ownership helpers (loadTenantSlugs, resolveUploadOwner: they
// run on the prisma mock below); only the write guard is stubbed.
vi.mock('@/lib/vdc/scope', async (io) => {
  const actual = await io<typeof import('@/lib/vdc/scope')>()
  return {
    ...actual,
    guardTenantStorageWrite: vi.fn<(connId: string, storage: string, opts?: { filename?: string | null }) => Promise<Response | null>>(),
  }
})

vi.mock('@/lib/connections/getConnection', () => ({
  getConnectionById: vi.fn<(id: string) => Promise<any>>(),
}))

vi.mock('@/lib/proxmox/client', () => ({
  pveFetch: vi.fn<(...args: any[]) => Promise<any>>(),
}))

vi.mock('@/lib/tenant/infraScope', () => ({
  getTenantInfrastructureScope: vi.fn<(tenantId: string) => Promise<any>>(),
  maskingScope: vi.fn<(infra: any) => any>(),
}))

vi.mock('@/lib/tenant', () => ({
  getCurrentTenantId: vi.fn<() => Promise<string>>(),
}))

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    tenant: {
      findUnique: vi.fn<(args: any) => Promise<any>>(),
      findMany: vi.fn<(args: any) => Promise<any>>(),
    },
  },
}))

vi.mock('@/lib/audit', () => ({
  audit: vi.fn<(...args: any[]) => Promise<void>>(),
}))

import { DELETE } from './route'
import { checkPermission } from '@/lib/rbac'
import { guardTenantStorageWrite } from '@/lib/vdc/scope'
import { getConnectionById } from '@/lib/connections/getConnection'
import { pveFetch } from '@/lib/proxmox/client'
import { maskingScope, getTenantInfrastructureScope } from '@/lib/tenant/infraScope'
import { getCurrentTenantId } from '@/lib/tenant'
import { prisma } from '@/lib/db/prisma'
import { audit } from '@/lib/audit'

const checkPermissionMock = checkPermission as any
const guardTenantStorageWriteMock = guardTenantStorageWrite as any
const getConnectionByIdMock = getConnectionById as any
const pveFetchMock = pveFetch as any
const maskingScopeMock = maskingScope as any
const getTenantInfrastructureScopeMock = getTenantInfrastructureScope as any
const getCurrentTenantIdMock = getCurrentTenantId as any
// Ownership now goes through loadTenantSlugs (prisma.tenant.findMany):
// `mine` is the caller's row, and the longest matching slug owns a file.
const tenantFindManyMock = prisma.tenant.findMany as any
const auditMock = audit as any

// Next hands the handler its dynamic segments decoded once, %2F included:
// a request for .../content/local%3Aiso%2Fubuntu-22.04.iso gets this volid.
const BASE_PARAMS = {
  id: 'conn-1',
  node: 'pve-node-01',
  storage: 'local',
  volid: 'local:iso/ubuntu-22.04.iso',
}

beforeEach(() => {
  vi.clearAllMocks()
  checkPermissionMock.mockResolvedValue(null)
  guardTenantStorageWriteMock.mockResolvedValue(null)
  getConnectionByIdMock.mockResolvedValue({ id: 'conn-1' })
  pveFetchMock.mockResolvedValue(null)
  maskingScopeMock.mockReturnValue(null) // provider: no tenant restriction
  getTenantInfrastructureScopeMock.mockResolvedValue({ kind: 'provider' })
  getCurrentTenantIdMock.mockResolvedValue('provider-tenant')
  tenantFindManyMock.mockResolvedValue([])
  auditMock.mockResolvedValue(undefined)
})

describe('DELETE /api/v1/connections/[id]/nodes/[node]/storage/[storage]/content/[volid]', () => {
  it('returns 200 and calls pveFetch with the decoded volid path', async () => {
    const res = await callRoute(DELETE as any, {
      method: 'DELETE',
      params: BASE_PARAMS,
    })

    expect(res.status).toBe(200)
    const body = await readJson<any>(res)
    expect(body.success).toBe(true)

    // The volid Next decoded is re-encoded once for the PVE URL segment, and
    // PVE is asked to wait for its deletion task (#1495).
    expect(pveFetchMock).toHaveBeenCalledWith(
      { id: 'conn-1' },
      '/nodes/pve-node-01/storage/local/content/local%3Aiso%2Fubuntu-22.04.iso?delay=20',
      { method: 'DELETE' },
      { timeoutMs: 30_000 },
    )
    expect(body).toEqual({ success: true })
  })

  it.each([
    // Requested as .../content/local%3Aiso%2Fa%2520b.iso: the file is literally "a%20b.iso".
    ['local:iso/a%20b.iso', 'local%3Aiso%2Fa%2520b.iso'],
    // A bare "%" is a valid file name too, not a malformed escape (no 500).
    ['local:iso/100%.iso', 'local%3Aiso%2F100%25.iso'],
  ])('addresses %s as is, its name never decoded a second time', async (volid, sent) => {
    const res = await callRoute(DELETE as any, { method: 'DELETE', params: { ...BASE_PARAMS, volid } })

    expect(res.status).toBe(200)
    expect(pveFetchMock).toHaveBeenCalledWith({ id: 'conn-1' }, `/nodes/pve-node-01/storage/local/content/${sent}?delay=20`, { method: 'DELETE' }, { timeoutMs: 30_000 })
    expect(guardTenantStorageWriteMock).toHaveBeenCalledWith('conn-1', 'local', { filename: volid.split('/')[1] })
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ volid }) }))
  })

  it('403 when checkPermission denies', async () => {
    const denied = new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 })
    checkPermissionMock.mockResolvedValue(denied)

    const res = await callRoute(DELETE as any, {
      method: 'DELETE',
      params: BASE_PARAMS,
    })

    expect(res.status).toBe(403)
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  // Issue #920: connection.view used to be enough to delete a volume.
  it('gates the delete on storage.delete for the connection', async () => {
    const res = await callRoute(DELETE as any, { method: 'DELETE', params: BASE_PARAMS })

    expect(res.status).toBe(200)
    expect(checkPermissionMock).toHaveBeenCalledWith('storage.delete', 'storage', 'conn-1:local')
  })

  it('403 when guardTenantStorageWrite blocks', async () => {
    const blocked = new Response(JSON.stringify({ error: 'Storage not accessible' }), { status: 403 })
    guardTenantStorageWriteMock.mockResolvedValue(blocked)

    const res = await callRoute(DELETE as any, {
      method: 'DELETE',
      params: BASE_PARAMS,
    })

    expect(res.status).toBe(403)
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  it('403 when tenant tries to delete an ISO not prefixed with their slug', async () => {
    maskingScopeMock.mockReturnValue({ something: 'non-null' }) // non-null scope = tenant
    getTenantInfrastructureScopeMock.mockResolvedValue({ kind: 'iaas', vdcScope: {} })
    getCurrentTenantIdMock.mockResolvedValue('tenant-abc')
    tenantFindManyMock.mockResolvedValue([{ id: 'tenant-abc', slug: 'acme' }])

    // volid: "local:iso/ubuntu-22.04.iso" — no custom-acme- prefix
    const res = await callRoute(DELETE as any, {
      method: 'DELETE',
      params: {
        ...BASE_PARAMS,
        volid: 'local:iso/ubuntu-22.04.iso',
      },
    })

    expect(res.status).toBe(403)
    const body = await readJson<any>(res)
    expect(body.error).toBe('Volume not accessible')
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  it('200 when tenant deletes an ISO with matching slug prefix', async () => {
    maskingScopeMock.mockReturnValue({ something: 'non-null' })
    getTenantInfrastructureScopeMock.mockResolvedValue({ kind: 'iaas', vdcScope: {} })
    getCurrentTenantIdMock.mockResolvedValue('tenant-abc')
    tenantFindManyMock.mockResolvedValue([{ id: 'tenant-abc', slug: 'acme' }])

    const res = await callRoute(DELETE as any, {
      method: 'DELETE',
      params: {
        ...BASE_PARAMS,
        volid: 'local:iso/custom-acme-my.iso',
      },
    })

    expect(res.status).toBe(200)
    expect(pveFetchMock).toHaveBeenCalled()
  })

  describe('a vDC tenant and the volumes of guests', () => {
    const scope = {
      connectionIds: new Set(['conn-1']),
      nodesByConnection: new Map([['conn-1', new Set(['pve-node-01'])]]),
      poolsByConnection: new Map([['conn-1', new Set(['pool-acme'])]]),
    }
    const META = 'creation-qemu=9.0.2,ctime=1700000000'
    let backupMeta = META

    beforeEach(() => {
      backupMeta = META
      maskingScopeMock.mockReturnValue(scope)
      getTenantInfrastructureScopeMock.mockResolvedValue({ kind: 'iaas', vdcScope: scope })
      getCurrentTenantIdMock.mockResolvedValue('tenant-abc')
      tenantFindManyMock.mockResolvedValue([{ id: 'tenant-abc', slug: 'acme' }, { id: 't2', slug: 'other' }])
      pveFetchMock.mockImplementation(async (_c: any, path: string) => {
        if (path.startsWith('/cluster/resources')) {
          return [
            { type: 'qemu', vmid: 100, node: 'pve-node-01', pool: 'pool-acme' },
            { type: 'qemu', vmid: 200, node: 'pve-node-01', pool: 'pool-other' },
          ]
        }
        if (path.includes('extractconfig')) return `meta: ${backupMeta}\n`
        if (path.endsWith('/config')) return { meta: META }
        return null
      })
    })

    const del = async (volid: string, over: Record<string, string> = {}) =>
      (await callRoute(DELETE as any, { method: 'DELETE', params: { ...BASE_PARAMS, volid, ...over } })).status
    const deletions = () => pveFetchMock.mock.calls.filter((c: any[]) => c[2]?.method === 'DELETE').length

    it.each([
      'local:vm-100-disk-0', 'local:100/vm-100-disk-0.qcow2', 'local:base-200-disk-0/vm-100-disk-0',
      'local:backup/vzdump-qemu-100-2024_01_01-00_00_00.vma.zst', 'local:vztmpl/custom-acme-base.tar.zst',
    ])('deletes %s, its own', async (volid) => {
      expect(await del(volid)).toBe(200)
      expect(deletions()).toBe(1)
    })

    it.each([
      'local:vm-200-disk-0', 'local:200/vm-100-disk-0.qcow2', 'local:base-100-disk-0/vm-200-disk-0', 'local:vm-300-disk-0', 'local:lun0',
      'local:backup/vzdump-qemu-200-2024_01_01-00_00_00.vma.zst', 'local:backup/other.vma.zst',
      'local:vztmpl/debian-13.tar.zst', 'local:snippets/user.yaml', 'elsewhere:vm-100-disk-0', 'vm-100-disk-0',
    ])('refuses %s', async (volid) => {
      expect(await del(volid)).toBe(403)
      expect(deletions()).toBe(0)
    })

    it('refuses the backup of an earlier guest of the same VMID', async () => {
      backupMeta = 'creation-qemu=9.0.2,ctime=1500000000'
      expect(await del('local:backup/vzdump-qemu-100-2024_01_01-00_00_00.vma.zst')).toBe(403)
    })

    it('refuses a node outside the vDC', async () => {
      expect(await del('local:vm-100-disk-0', { node: 'pve-node-09' })).toBe(403)
      expect(deletions()).toBe(0)
    })
  })

  it('falls back to tenantId as slug when tenant row not found', async () => {
    maskingScopeMock.mockReturnValue({ something: 'non-null' })
    getTenantInfrastructureScopeMock.mockResolvedValue({ kind: 'iaas', vdcScope: {} })
    getCurrentTenantIdMock.mockResolvedValue('acme123')
    tenantFindManyMock.mockResolvedValue([]) // no slug row

    // filename with matching slug derived from tenantId
    const res = await callRoute(DELETE as any, {
      method: 'DELETE',
      params: {
        ...BASE_PARAMS,
        volid: 'local:iso/custom-acme123-test.iso',
      },
    })

    expect(res.status).toBe(200)
  })

  it('calls audit after successful delete', async () => {
    await callRoute(DELETE as any, {
      method: 'DELETE',
      params: BASE_PARAMS,
    })

    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'delete',
        category: 'storage',
        resourceType: 'storage',
        resourceId: 'local',
        details: expect.objectContaining({ node: 'pve-node-01', connectionId: 'conn-1' }),
      }),
    )
  })

  it('500 on pveFetch throw', async () => {
    pveFetchMock.mockRejectedValue(new Error('PVE unreachable'))

    const res = await callRoute(DELETE as any, {
      method: 'DELETE',
      params: BASE_PARAMS,
    })

    expect(res.status).toBe(500)
    const body = await readJson<any>(res)
    expect(body.error).toContain('PVE unreachable')
  })

  // #1495: PVE deletes in a background task. Its failure used to come back as
  // a success; with `delay` PVE throws it, and the route returns its sentence.
  it('returns the failure of the PVE deletion task, readable, audited as a failure only', async () => {
    pveFetchMock.mockRejectedValue(new Error(
      'PVE 500 /nodes/pve-node-01/storage/pbs/content/pbs%3Abackup%2Fct%2F101%2F2026-12-01T18%3A57%3A55Z?delay=20: '
      + '{"data":null,"message":"proxmox-backup-client failed: Error: permission check failed - missing Datastore.Modify|Datastore.Prune on /datastore/ds\\n"}',
    ))

    const res = await callRoute(DELETE as any, {
      method: 'DELETE',
      params: { ...BASE_PARAMS, storage: 'pbs', volid: 'pbs:backup/ct/101/2026-12-01T18:57:55Z' },
    })

    expect(res.status).toBe(500)
    expect(await readJson<any>(res)).toEqual({
      error: 'proxmox-backup-client failed: Error: permission check failed - missing Datastore.Modify|Datastore.Prune on /datastore/ds',
    })
    // The wrapper records the failed attempt with Proxmox's sentence; the
    // route's own "deleted" entry (resourceType storage) is never written.
    expect(auditMock).toHaveBeenCalledTimes(1)
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({
      resourceType: 'content',
      errorMessage: expect.stringContaining('missing Datastore.Modify'),
    }))
    expect(auditMock).not.toHaveBeenCalledWith(expect.objectContaining({ resourceType: 'storage' }))
  })

  it('answers pending with the UPID when the task outlives the wait', async () => {
    const upid = 'UPID:pve-node-01:0000ABCD:0001:65A0:imgdel:local\\:backup/vzdump-qemu-100.vma.zst:root@pam!pxc:'
    pveFetchMock.mockResolvedValue(upid)

    const res = await callRoute(DELETE as any, {
      method: 'DELETE',
      params: { ...BASE_PARAMS, volid: 'local:backup/vzdump-qemu-100.vma.zst' },
    })

    expect(res.status).toBe(200)
    expect(await readJson<any>(res)).toEqual({ success: true, pending: true, upid })
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ upid }) }))
  })
})

// #894 allowUploads: the write guard judges the TARGET FILENAME (a tenant may
// delete its own `custom-<slug>-*` files on an ISO library that allows
// uploads), so the route must hand it the basename extracted from the volid,
// and a guard refusal must win before any PVE call.
describe('DELETE content: filename forwarded to guardTenantStorageWrite (#894)', () => {
  it('passes the basename of the volid as opts.filename', async () => {
    await callRoute(DELETE as any, { method: 'DELETE', params: BASE_PARAMS })
    expect(guardTenantStorageWriteMock).toHaveBeenCalledWith('conn-1', 'local', { filename: 'ubuntu-22.04.iso' })
  })

  it('a tenant deleting its own upload on an upload-enabled library reaches PVE', async () => {
    maskingScopeMock.mockReturnValue({ something: 'non-null' })
    getTenantInfrastructureScopeMock.mockResolvedValue({ kind: 'iaas', vdcScope: {} })
    getCurrentTenantIdMock.mockResolvedValue('tenant-abc')
    tenantFindManyMock.mockResolvedValue([{ id: 'tenant-abc', slug: 'acme' }])

    const res = await callRoute(DELETE as any, {
      method: 'DELETE',
      params: { ...BASE_PARAMS, storage: 'isolib', volid: 'isolib:iso/custom-acme-x.iso' },
    })

    expect(res.status).toBe(200)
    expect(guardTenantStorageWriteMock).toHaveBeenCalledWith('conn-1', 'isolib', { filename: 'custom-acme-x.iso' })
    expect(pveFetchMock).toHaveBeenCalledTimes(1)
  })

  it('resolves ownership on the LONGEST slug: acme cannot delete custom-acme-prod-x.iso, acme-prod can', async () => {
    maskingScopeMock.mockReturnValue({ something: 'non-null' })
    getTenantInfrastructureScopeMock.mockResolvedValue({ kind: 'iaas', vdcScope: {} })
    tenantFindManyMock.mockResolvedValue([{ id: 'tenant-acme', slug: 'acme' }, { id: 'tenant-prod', slug: 'acme-prod' }])
    const params = { ...BASE_PARAMS, storage: 'isolib', volid: 'isolib:iso/custom-acme-prod-x.iso' }

    getCurrentTenantIdMock.mockResolvedValue('tenant-acme')
    const refused = await callRoute(DELETE as any, { method: 'DELETE', params })
    expect(refused.status).toBe(403)
    expect(pveFetchMock).not.toHaveBeenCalled()

    getCurrentTenantIdMock.mockResolvedValue('tenant-prod')
    const allowed = await callRoute(DELETE as any, { method: 'DELETE', params })
    expect(allowed.status).toBe(200)
    expect(pveFetchMock).toHaveBeenCalledTimes(1)
  })

  it("a guard refusal for another tenant's file wins before the route's own prefix check", async () => {
    guardTenantStorageWriteMock.mockResolvedValue(
      new Response(JSON.stringify({ error: 'Files on this ISO library must be named custom-acme-<name> to be yours' }), { status: 403 }),
    )
    const res = await callRoute(DELETE as any, {
      method: 'DELETE',
      params: { ...BASE_PARAMS, storage: 'isolib', volid: 'isolib:iso/custom-other-x.iso' },
    })
    expect(res.status).toBe(403)
    expect((await readJson<any>(res)).error).toMatch(/custom-acme-/)
    expect(tenantFindManyMock).not.toHaveBeenCalled()
    expect(pveFetchMock).not.toHaveBeenCalled()
  })
})
