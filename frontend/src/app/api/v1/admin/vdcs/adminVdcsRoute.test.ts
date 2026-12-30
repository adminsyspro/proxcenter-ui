/**
 * GET + POST /api/v1/admin/vdcs — provider-only vDC listing and creation.
 * POST pins the request validation and the createVdc error mapping
 * (mapCreateVdcError kept REAL): business-rule rejections and P2002 races
 * surface as 409/400 instead of 500.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { callRoute } from '@/__tests__/setup/route-test'

const { requireProviderTenantMock, checkPermissionMock, listVdcsMock, createVdcMock, auditMock, pveFetchMock } = vi.hoisted(() => ({
  pveFetchMock: vi.fn(),
  requireProviderTenantMock: vi.fn(),
  checkPermissionMock: vi.fn(),
  listVdcsMock: vi.fn(),
  createVdcMock: vi.fn(),
  auditMock: vi.fn(),
}))

// API token guard: pass-through, these tests drive the session path (token
// paths: routeGuard.test.ts, tenancyTokenScope.test.ts).
vi.mock("@/lib/api-tokens/routeGuard", () => ({ withPublicApiGuard: (_entryId: string, handler: any) => handler }))
vi.mock("@/lib/auth/actingUser", async () => (await import("@/__tests__/fixtures/actingUserFromNextAuth")).actingUserFromNextAuth())
vi.mock('@/lib/tenant', () => ({
  requireProviderTenant: (...a: unknown[]) => requireProviderTenantMock(...a),
}))

vi.mock('@/lib/rbac', () => ({
  checkPermission: (...a: unknown[]) => checkPermissionMock(...a),
  PERMISSIONS: { ADMIN_SETTINGS: 'admin.settings' },
}))

vi.mock('@/lib/vdc', () => ({
  listVdcs: (...a: unknown[]) => listVdcsMock(...a),
  createVdc: (...a: unknown[]) => createVdcMock(...a),
}))

vi.mock('@/lib/audit', () => ({ audit: (...a: unknown[]) => auditMock(...a) }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: async (id: string) => ({ id }) }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: (...a: unknown[]) => pveFetchMock(...a) }))

vi.mock('next-auth', () => ({
  getServerSession: vi.fn().mockResolvedValue({ user: { id: 'admin-1' } }),
}))

vi.mock('@/lib/auth/config', () => ({ authOptions: {} }))

import { GET, POST } from './route'
import { NextResponse } from 'next/server'

const VALID_BODY = {
  tenantId: 't1',
  connectionId: 'c1',
  name: 'ACME — Paris',
  slug: 'vdc-acme-paris',
  nodes: ['pve1'],
  primaryStorage: ' shared-nfs ',
  sharedBridges: ['vmbr0'],
}

beforeEach(() => {
  vi.clearAllMocks()
  requireProviderTenantMock.mockResolvedValue(null)
  checkPermissionMock.mockResolvedValue(null)
  listVdcsMock.mockResolvedValue([{ id: 'vdc-1' }])
  createVdcMock.mockResolvedValue({ id: 'vdc-new', name: 'ACME — Paris' })
})

// The GET handler reads the query string from req.url.
const nextReq = (url: string) => new Request(url)

describe('GET /api/v1/admin/vdcs', () => {
  it('is provider-gated', async () => {
    requireProviderTenantMock.mockResolvedValue(NextResponse.json({ error: 'forbidden' }, { status: 403 }))

    const res = await GET(nextReq('http://test/api/v1/admin/vdcs'))
    expect(res.status).toBe(403)
    expect(listVdcsMock).not.toHaveBeenCalled()
  })

  it('lists vDCs, forwarding the optional tenantId filter', async () => {
    const res = await GET(nextReq('http://test/api/v1/admin/vdcs?tenantId=t1'))

    expect(res.status).toBe(200)
    expect(listVdcsMock).toHaveBeenCalledWith('t1')
    expect(await res.json()).toEqual({ data: [{ id: 'vdc-1' }] })
  })
})

describe('POST /api/v1/admin/vdcs', () => {
  it('400s when a required field is missing', async () => {
    const { slug: _slug, ...noSlug } = VALID_BODY

    const res = await callRoute(POST as Parameters<typeof callRoute>[0], { method: 'POST', body: noSlug })
    expect(res.status).toBe(400)
    expect(createVdcMock).not.toHaveBeenCalled()
  })

  it('400s on an invalid slug', async () => {
    const res = await callRoute(POST as Parameters<typeof callRoute>[0], {
      method: 'POST',
      body: { ...VALID_BODY, slug: 'Not A Slug!' },
    })
    expect(res.status).toBe(400)
  })

  it('400s on a missing primaryStorage', async () => {
    const resStorage = await callRoute(POST as Parameters<typeof callRoute>[0], {
      method: 'POST',
      body: { ...VALID_BODY, primaryStorage: '   ' },
    })
    expect(resStorage.status).toBe(400)
  })

  it('creates the vDC (trimmed primaryStorage, sharedBridges forwarded), audits, returns 201', async () => {
    const res = await callRoute(POST as Parameters<typeof callRoute>[0], { method: 'POST', body: VALID_BODY })

    expect(res.status).toBe(201)
    expect(createVdcMock).toHaveBeenCalledWith(
      expect.objectContaining({ primaryStorage: 'shared-nfs', sharedBridges: ['vmbr0'] }),
      'admin-1',
    )
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'create', resourceType: 'vdc' }))
    expect((await res.json()).data.id).toBe('vdc-new')
  })

  it('forwards a boolean allowBlankVms to createVdc (#1171)', async () => {
    const res = await callRoute(POST as Parameters<typeof callRoute>[0], {
      method: 'POST',
      body: { ...VALID_BODY, allowBlankVms: true },
    })

    expect(res.status).toBe(201)
    expect(createVdcMock).toHaveBeenCalledWith(expect.objectContaining({ allowBlankVms: true }), 'admin-1')
  })

  it('forwards vlanPools to createVdc', async () => {
    const vlanPools = [{ bridge: 'vmbr0', rangeStart: 100, rangeEnd: 199 }]
    const res = await callRoute(POST as Parameters<typeof callRoute>[0], {
      method: 'POST',
      body: { ...VALID_BODY, vlanPools },
    })

    expect(res.status).toBe(201)
    expect(createVdcMock).toHaveBeenCalledWith(expect.objectContaining({ vlanPools }), 'admin-1')
  })

  it('forwards storagePolicies to createVdc', async () => {
    const storagePolicies = [{ policyId: 'policy-1', quotaMb: 102400 }]
    const res = await callRoute(POST as Parameters<typeof callRoute>[0], {
      method: 'POST',
      body: { ...VALID_BODY, storagePolicies },
    })

    expect(res.status).toBe(201)
    expect(createVdcMock).toHaveBeenCalledWith(expect.objectContaining({ storagePolicies }), 'admin-1')
  })

  it('forwards object-shaped isoLibraries ({ storageId, allowUploads }) untouched to createVdc (#894)', async () => {
    const isoLibraries = [{ storageId: 'isolib', allowUploads: true }, 'ro-lib']
    const res = await callRoute(POST as Parameters<typeof callRoute>[0], {
      method: 'POST',
      body: { ...VALID_BODY, isoLibraries },
    })
    expect(res.status).toBe(201)
    expect(createVdcMock).toHaveBeenCalledWith(expect.objectContaining({ isoLibraries }), 'admin-1')
  })

  it('forwards isoLibraries to createVdc, and drops a non-array value (#894)', async () => {
    const isoLibraries = ['isolib']
    const res = await callRoute(POST as Parameters<typeof callRoute>[0], {
      method: 'POST',
      body: { ...VALID_BODY, isoLibraries },
    })
    expect(res.status).toBe(201)
    expect(createVdcMock).toHaveBeenCalledWith(expect.objectContaining({ isoLibraries }), 'admin-1')

    createVdcMock.mockClear()
    const bad = await callRoute(POST as Parameters<typeof callRoute>[0], {
      method: 'POST',
      body: { ...VALID_BODY, isoLibraries: 'isolib' },
    })
    expect(bad.status).toBe(201)
    expect(createVdcMock).toHaveBeenCalledWith(expect.objectContaining({ isoLibraries: undefined }), 'admin-1')
  })

  it('maps a storage-policy cross-connection rejection from createVdc to 400', async () => {
    createVdcMock.mockRejectedValue(
      new Error('Storage policy policy-1 does not belong to this connection')
    )

    const res = await callRoute(POST as Parameters<typeof callRoute>[0], {
      method: 'POST',
      body: { ...VALID_BODY, storagePolicies: [{ policyId: 'policy-1', quotaMb: null }] },
    })
    expect(res.status).toBe(400)
  })

  it('maps an invalid VLAN pool rejection from createVdc to 400', async () => {
    createVdcMock.mockRejectedValue(
      new Error('VLAN pool range 0-100 is invalid (bounds 1-4094, start <= end)')
    )

    const res = await callRoute(POST as Parameters<typeof callRoute>[0], {
      method: 'POST',
      body: { ...VALID_BODY, vlanPools: [{ bridge: 'vmbr0', rangeStart: 0, rangeEnd: 100 }] },
    })
    expect(res.status).toBe(400)
  })

  it('maps a VLAN pool shrink-safety rejection from createVdc to 409', async () => {
    createVdcMock.mockRejectedValue(
      new Error('Cannot shrink VLAN pools: VNet "prod-lan" uses tag 150 on bridge "vmbr0"')
    )

    const res = await callRoute(POST as Parameters<typeof callRoute>[0], { method: 'POST', body: VALID_BODY })
    expect(res.status).toBe(409)
  })

  it('maps a P2002 unique-constraint race to 409', async () => {
    createVdcMock.mockRejectedValue(Object.assign(new Error('unique violation'), { code: 'P2002' }))

    const res = await callRoute(POST as Parameters<typeof callRoute>[0], { method: 'POST', body: VALID_BODY })
    expect(res.status).toBe(409)
  })

  it('maps the one-vDC-per-cluster guard to 409 and pool violations to 400', async () => {
    createVdcMock.mockRejectedValue(new Error('Tenant already has a vDC on this cluster'))
    const res409 = await callRoute(POST as Parameters<typeof callRoute>[0], { method: 'POST', body: VALID_BODY })
    expect(res409.status).toBe(409)

    createVdcMock.mockRejectedValue(new Error('Connection is not in the provider pool'))
    const res400 = await callRoute(POST as Parameters<typeof callRoute>[0], { method: 'POST', body: VALID_BODY })
    expect(res400.status).toBe(400)
  })

  it('keeps unexpected errors as 500', async () => {
    createVdcMock.mockRejectedValue(new Error('database on fire'))

    const res = await callRoute(POST as Parameters<typeof callRoute>[0], { method: 'POST', body: VALID_BODY })
    expect(res.status).toBe(500)
  })
})

describe('POST /api/v1/admin/vdcs: ISO library validation errors are 400 (#894)', () => {
  it('maps an unknown / non-ISO storage rejection from createVdc to 400', async () => {
    createVdcMock.mockRejectedValue(new Error('Storage "nope" does not exist on this cluster or does not hold ISO content'))
    const res = await callRoute(POST as Parameters<typeof callRoute>[0], { method: 'POST', body: { ...VALID_BODY, isoLibraries: ['nope'] } })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/ISO content/)
  })

  it('maps a malformed ISO library id rejection from createVdc to 400', async () => {
    createVdcMock.mockRejectedValue(new Error('Invalid ISO library storage id "bad id"'))
    const res = await callRoute(POST as Parameters<typeof callRoute>[0], { method: 'POST', body: { ...VALID_BODY, isoLibraries: ['bad id'] } })
    expect(res.status).toBe(400)
  })
})

describe('POST /api/v1/admin/vdcs: nodes follow the cluster', () => {
  const post = (body: Record<string, unknown>) =>
    callRoute(POST as Parameters<typeof callRoute>[0], { method: 'POST', body })

  beforeEach(() => {
    pveFetchMock.mockReset().mockResolvedValue([{ node: 'n1' }, { node: 'n2' }, { node: '' }])
  })

  it('takes every node of the cluster when nodes is absent', async () => {
    const { nodes: _omit, ...body } = VALID_BODY

    const res = await post(body)

    expect(res.status).toBe(201)
    expect(pveFetchMock).toHaveBeenCalledWith({ id: 'c1' }, '/nodes')
    expect(createVdcMock).toHaveBeenCalledWith(expect.objectContaining({ nodes: ['n1', 'n2'] }), 'admin-1')
  })

  it('takes every node of the cluster when nodes is empty', async () => {
    const res = await post({ ...VALID_BODY, nodes: [] })

    expect(res.status).toBe(201)
    expect(createVdcMock).toHaveBeenCalledWith(expect.objectContaining({ nodes: ['n1', 'n2'] }), 'admin-1')
  })

  it('keeps an explicit list and does not read the cluster', async () => {
    const res = await post({ ...VALID_BODY, nodes: ['n1'] })

    expect(res.status).toBe(201)
    expect(pveFetchMock).not.toHaveBeenCalled()
    expect(createVdcMock).toHaveBeenCalledWith(expect.objectContaining({ nodes: ['n1'] }), 'admin-1')
  })

  it('502s when nodes is absent and the cluster nodes cannot be read', async () => {
    pveFetchMock.mockRejectedValue(new Error('connect ECONNREFUSED'))
    const { nodes: _omit, ...body } = VALID_BODY

    const res = await post(body)

    expect(res.status).toBe(502)
    expect((await res.json()).error).toBe('The cluster nodes could not be read. Retry, or send nodes explicitly.')
    expect(createVdcMock).not.toHaveBeenCalled()
  })
})
