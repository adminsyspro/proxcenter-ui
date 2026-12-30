import { describe, it, expect, vi, beforeEach } from 'vitest'

const checkPermissionMock = vi.fn<(...a: any[]) => Promise<any>>()
const getCurrentTenantIdMock = vi.fn<() => Promise<string>>()
const findManyMock = vi.fn<(...a: any[]) => Promise<any[]>>()
const getEffectiveCatalogMock = vi.fn<() => Promise<any>>()
const rbacScopeMock = vi.fn<() => Promise<any>>()
const isBuiltInCatalogHiddenMock = vi.fn<(tenantId: string) => Promise<boolean>>()

vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/rbac', () => ({
  checkPermission: (...a: any[]) => checkPermissionMock(...a),
  getCurrentRbacInfraScope: () => rbacScopeMock(),
  mayHaveVisibleGuests: (scope: any, id: string) => scope.fullConnections.has(id),
  PERMISSIONS: { VM_VIEW: 'vm.view', VM_CREATE: 'vm.create' },
}))
vi.mock('@/lib/tenant', () => ({
  getCurrentTenantId: () => getCurrentTenantIdMock(),
  getTenantConnectionIds: async () => new Set(['prod', 'dr']),
  DEFAULT_TENANT_ID: 'default',
}))
vi.mock('@/lib/db/prisma', () => ({
  prisma: { customImage: { findMany: (...a: any[]) => findManyMock(...a) } },
}))
vi.mock('@/lib/templates/catalogStore', () => ({
  getEffectiveCatalog: () => getEffectiveCatalogMock(),
}))

// A tenant's custom rows go through its vDC grants first; none here.
vi.mock('@/lib/templates/catalogGrants', async (io) => ({
  ...(await io<typeof import('@/lib/templates/catalogGrants')>()),
  granteeVdcIds: async () => [],
}))
vi.mock('@/lib/templates/builtInCatalogAccess', () => ({
  isBuiltInCatalogHidden: (tenantId: string) => isBuiltInCatalogHiddenMock(tenantId),
}))

import { GET } from './route'

const meta = {
  source: 'remote', catalogUpdatedAt: '2026-10-01', fetchedAt: '2026-09-05T10:00:00.000Z',
  lastCheckedAt: '2026-09-05T10:00:00.000Z', lastResult: 'updated', lastError: null,
  url: 'https://raw.githubusercontent.com/x', autoUpdate: true,
}
const img = (slug: string, vendor: string) => ({
  slug, name: slug, vendor, version: '1', arch: 'amd64', format: 'qcow2',
  downloadUrl: 'https://img.test/a.qcow2', checksumUrl: null, defaultDiskSize: '20G',
  minMemory: 512, recommendedMemory: 2048, minCores: 1, recommendedCores: 2, ostype: 'l26', tags: [], logoIcon: 'ri-cloud-line',
})

beforeEach(() => {
  checkPermissionMock.mockReset().mockResolvedValue(null)
  getCurrentTenantIdMock.mockReset().mockResolvedValue('default')
  rbacScopeMock.mockReset().mockResolvedValue(null)
  findManyMock.mockReset().mockResolvedValue([])
  isBuiltInCatalogHiddenMock.mockReset().mockResolvedValue(false)
  getEffectiveCatalogMock.mockReset().mockResolvedValue({
    images: [img('ubuntu-2404', 'ubuntu'), img('debian-13', 'debian')],
    vendors: [{ id: 'ubuntu', name: 'Ubuntu', icon: 'ri-ubuntu-fill' }, { id: 'debian', name: 'Debian', icon: 'ri-debian-fill' }],
    meta,
  })
})

describe('GET /api/v1/templates/catalog', () => {
  it('names the clusters holding a volume image among those of the caller only', async () => {
    findManyMock.mockResolvedValue([{
      ...img('golden', 'custom'), id: 'i1', tenantId: 'default', tags: null, sourceType: 'volume', volumeId: 'local:import/golden.qcow2',
      sourceConnectionId: 'prod', extraLocations: [{ connectionId: 'dr' }, { connectionId: 'elsewhere' }],
    }, { ...img('by-url', 'custom'), id: 'i2', tenantId: 'default', tags: null, sourceType: 'url' }])
    const cards = async () => (await (await GET(new Request('http://localhost/api/v1/templates/catalog?vendor=custom'))).json()).data.images

    expect((await cards()).map((i: any) => i.connectionIds)).toEqual([['prod', 'dr'], undefined])
    rbacScopeMock.mockResolvedValue({ fullConnections: new Set(['dr']) })
    expect((await cards())[0].connectionIds).toEqual(['dr'])
  })

  it('names the volume of an image to those who deploy only', async () => {
    findManyMock.mockResolvedValue([{ id: 'c1', slug: 'golden', name: 'Golden', vendor: 'custom', tenantId: 'default', sourceType: 'volume', volumeId: 'ceph:vm-9000-disk-0', sourceConnectionId: 'prod', extraLocations: [], tags: null }])
    const volume = async () => (await (await GET(new Request('http://x/api/v1/templates/catalog?vendor=custom'))).json()).data.images[0].volumeId
    expect(await volume()).toBe('ceph:vm-9000-disk-0')
    checkPermissionMock.mockImplementation(async permission => (permission === 'vm.create' ? new Response(null, { status: 403 }) : null))
    expect(await volume()).toBeNull()
  })

  it('serves the effective catalog with its meta block and built-in flags', async () => {
    const res = await GET(new Request('http://localhost/api/v1/templates/catalog'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.meta).toEqual(meta)
    expect(body.data.images.map((i: any) => i.slug)).toEqual(['ubuntu-2404', 'debian-13'])
    expect(body.data.images[0]).toMatchObject({ isCustom: false, isShared: true })
    expect(body.data.vendors.map((v: any) => v.id)).toEqual(['ubuntu', 'debian'])
  })

  it('filters built-in images by vendor and still returns meta', async () => {
    const res = await GET(new Request('http://localhost/api/v1/templates/catalog?vendor=debian'))
    const body = await res.json()
    expect(body.data.images.map((i: any) => i.slug)).toEqual(['debian-13'])
    expect(body.data.meta.source).toBe('remote')
  })

  it('appends custom vendors missing from the effective vendor list', async () => {
    findManyMock.mockResolvedValue([{
      slug: 'custom-x', name: 'X', vendor: 'acme', version: '', arch: 'amd64', format: 'qcow2', sourceType: 'url',
      downloadUrl: 'https://img.test/x.qcow2', checksumUrl: null, volumeId: null, defaultDiskSize: '20G',
      minMemory: 512, recommendedMemory: 2048, minCores: 1, recommendedCores: 2, ostype: 'l26', tags: null, isShared: false,
    }])
    const res = await GET(new Request('http://localhost/api/v1/templates/catalog'))
    const body = await res.json()
    expect(body.data.vendors.map((v: any) => v.id)).toEqual(['ubuntu', 'debian', 'acme'])
    expect(body.data.images.at(-1)).toMatchObject({ slug: 'custom-x', isCustom: true })
  })

  it('redacts the mirror URL and the raw error for a tenant, keeps them for the provider', async () => {
    getEffectiveCatalogMock.mockResolvedValue({
      images: [img('ubuntu-2404', 'ubuntu')],
      vendors: [{ id: 'ubuntu', name: 'Ubuntu', icon: 'ri-ubuntu-fill' }],
      meta: { ...meta, lastResult: 'error', lastError: 'HTTP 404 from https://mirror.internal/catalog.json?token=s3cret' },
    })

    getCurrentTenantIdMock.mockResolvedValue('acme')
    const tenant = await (await GET(new Request('http://localhost/api/v1/templates/catalog'))).json()
    expect(tenant.data.meta.url).toBeNull()
    expect(tenant.data.meta.lastError).toBeNull()
    // The tenant still learns that the last refresh failed, just not where.
    expect(tenant.data.meta.lastResult).toBe('error')
    expect(JSON.stringify(tenant)).not.toContain('s3cret')

    getCurrentTenantIdMock.mockResolvedValue('default')
    const provider = await (await GET(new Request('http://localhost/api/v1/templates/catalog'))).json()
    expect(provider.data.meta.url).toBe(meta.url)
    expect(provider.data.meta.lastError).toContain('mirror.internal')
  })

  it('returns the permission denial untouched', async () => {
    const denied = new Response(JSON.stringify({ error: 'nope' }), { status: 403 })
    checkPermissionMock.mockResolvedValue(denied)
    const res = await GET(new Request('http://localhost/api/v1/templates/catalog'))
    expect(res.status).toBe(403)
  })
})

describe('GET /api/v1/templates/catalog: built-in catalogue turned off for a tenant', () => {
  const customRow = {
    slug: 'custom-fortigate', name: 'Fortigate', vendor: 'debian', version: '', arch: 'amd64', format: 'qcow2', sourceType: 'volume',
    downloadUrl: '', checksumUrl: null, volumeId: 'nfs:import/fortios.qcow2', defaultDiskSize: '20G',
    minMemory: 512, recommendedMemory: 2048, minCores: 1, recommendedCores: 2, ostype: 'l26', tags: null, isShared: true, tenantId: 'default',
  }

  it('lists only the provider and tenant images, with their vendors and no catalogue meta', async () => {
    getCurrentTenantIdMock.mockResolvedValue('tenant-1')
    isBuiltInCatalogHiddenMock.mockResolvedValue(true)
    findManyMock.mockResolvedValue([customRow, { ...customRow, slug: 'custom-win', vendor: 'windows', tenantId: 'tenant-1' }])
    const body = await (await GET(new Request('http://localhost/api/v1/templates/catalog'))).json()
    expect(isBuiltInCatalogHiddenMock).toHaveBeenCalledWith('tenant-1')
    expect(body.data.images.map((i: any) => i.slug)).toEqual(['custom-fortigate', 'custom-win'])
    // debian survives as the vendor of a custom image, ubuntu is gone, windows is appended.
    expect(body.data.vendors.map((v: any) => v.id)).toEqual(['debian', 'windows'])
    expect(body.data.meta).toBeNull()
  })

  it('keeps the catalogue for a tenant where it is on', async () => {
    getCurrentTenantIdMock.mockResolvedValue('tenant-1')
    const body = await (await GET(new Request('http://localhost/api/v1/templates/catalog'))).json()
    expect(body.data.images.map((i: any) => i.slug)).toEqual(['ubuntu-2404', 'debian-13'])
    expect(body.data.meta).not.toBeNull()
  })
})
