import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'
import { FRAMEWORK_IDS } from '@/lib/compliance/frameworks/types'

// ---------------------------------------------------------------------------
// Hoisted mocks
// ---------------------------------------------------------------------------

const findUniqueMock = vi.fn<(args: any) => Promise<any>>()
const checkPermissionMock = vi.fn<(...args: any[]) => Promise<Response | null>>()
const getConnectionByIdMock = vi.fn<(id: string) => Promise<any>>()
const verifyConnectionOwnershipMock = vi.fn<(id: string) => Promise<Response | null>>()
const collectHardeningDataMock = vi.fn<(opts: any) => Promise<any>>()
const requireEnterpriseMock = vi.fn<() => Promise<Response | null>>()

// roadmap#224: the IaaS gate is covered by lib/tenant/iaasGuard.complianceRoutes.test.ts;
// here the caller is a provider or MSP tenant.
vi.mock('@/lib/tenant/iaasGuard', () => ({ denyIaasTenant: vi.fn(async () => null) }))
// Whose client is picked is covered by lib/connections/ownerPrisma.routes.db.test.ts.
vi.mock('@/lib/connections/ownerPrisma', async () => ({ getConnectionOwnerPrisma: (await import('@/lib/tenant')).getSessionPrisma }))
vi.mock('@/lib/tenant', () => ({
  getSessionPrisma: async () => ({
    connection: { findUnique: findUniqueMock },
  }),
  verifyConnectionOwnership: verifyConnectionOwnershipMock,
  getCurrentTenantId: vi.fn(async () => 'tenant-1'),
}))

vi.mock('@/lib/rbac', () => ({
  checkPermission: checkPermissionMock,
  PERMISSIONS: { ADMIN_COMPLIANCE: 'admin.compliance' },
}))

vi.mock('@/lib/connections/getConnection', () => ({
  getConnectionById: getConnectionByIdMock,
}))

vi.mock('@/lib/compliance/collectHardeningData', () => ({
  collectHardeningData: collectHardeningDataMock,
}))

vi.mock('@/lib/auth/requireEnterprise', () => ({
  requireEnterprise: requireEnterpriseMock,
}))

const listRiskAcceptancesMock = vi.fn<(tenantId: string, connectionId: string) => Promise<any[]>>(async () => [])
vi.mock('@/lib/compliance/riskAcceptance', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/compliance/riskAcceptance')>()),
  listRiskAcceptances: listRiskAcceptancesMock,
}))

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('GET /api/v1/compliance/frameworks', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    // The collection cache is process-wide: every test starts from an empty one.
    ;(await import('@/lib/compliance/collectionCache')).resetCollectionCache()
    // Default: enterprise permitted, RBAC permitted, ownership OK
    requireEnterpriseMock.mockResolvedValue(null)
    checkPermissionMock.mockResolvedValue(null)
    verifyConnectionOwnershipMock.mockResolvedValue(null)
    getConnectionByIdMock.mockResolvedValue({ id: 'conn-1', name: 'Test Cluster' })
    findUniqueMock.mockResolvedValue({ sshEnabled: false })
    // collectHardeningData returns minimal HardeningData with one node so nodes[] is populated
    collectHardeningDataMock.mockResolvedValue({
      nodes: [{ node: 'pve1', status: 'online' }],
    })
  })

  it('returns 200 with assessments for all registered frameworks (enterprise + permitted)', async () => {
    const { GET } = await import('./route')

    const res = await callRoute(GET, { searchParams: { connectionId: 'conn-1' } })

    expect(res.status).toBe(200)
    const body = await readJson<any>(res)
    expect(body.data).toHaveLength(FRAMEWORK_IDS.length)
    expect(body.data[0]).toHaveProperty('score')
    expect(body.data[0]).toHaveProperty('frameworkId')
    expect(body.data[0]).toHaveProperty('controls')
    // Every registered framework ID is present
    const ids = body.data.map((a: any) => a.frameworkId)
    for (const id of FRAMEWORK_IDS) expect(ids).toContain(id)
    // Per-node breakdown: nodes array present with one entry per node in hardeningData
    expect(Array.isArray(body.nodes)).toBe(true)
    expect(body.nodes).toHaveLength(1)
    expect(body.nodes[0]).toHaveProperty('node', 'pve1')
    // When the data was collected, for the screen to show.
    expect(Number.isNaN(Date.parse(body.collectedAt))).toBe(false)
    expect(Array.isArray(body.nodes[0].checks)).toBe(true)
  })

  it('names an accepted risk on the check line and keeps judging the control on what the check found', async () => {
    const { GET } = await import('./route')
    const controlsOf = (body: any) => body.data.flatMap((a: any) => a.controls).filter((c: any) => c.checks.some((ch: any) => ch.id === 'node_firewalls'))

    const before = controlsOf(await readJson<any>(await callRoute(GET, { searchParams: { connectionId: 'conn-1' } })))
    expect(before.length).toBeGreaterThan(0)
    expect(before[0].checks.find((ch: any) => ch.id === 'node_firewalls').status).toBe('fail')

    listRiskAcceptancesMock.mockResolvedValue([
      { checkId: 'node_firewalls', justification: 'Handled by firewalld', acceptedBy: 'admin@example.test', acceptedAt: new Date('2026-11-25T10:00:00Z'), expiresAt: null },
    ])
    const after = controlsOf(await readJson<any>(await callRoute(GET, { searchParams: { connectionId: 'conn-1' } })))
    expect(listRiskAcceptancesMock).toHaveBeenLastCalledWith('tenant-1', 'conn-1')
    expect(after.map((c: any) => c.status)).toEqual(before.map((c: any) => c.status))
    const line = after[0].checks.find((ch: any) => ch.id === 'node_firewalls')
    expect(line.status).toBe('accepted')
    expect(line.details).toMatch(/^Accepted by admin@example\.test on 2026-11-25: Handled by firewalld/)
  })

  it('returns 400 when connectionId is missing', async () => {
    const { GET } = await import('./route')

    const res = await callRoute(GET, {})

    expect(res.status).toBe(400)
  })

  it('returns 403 when requireEnterprise denies', async () => {
    const { NextResponse } = await import('next/server')
    requireEnterpriseMock.mockResolvedValue(
      NextResponse.json({ error: 'Enterprise feature' }, { status: 403 })
    )

    const { GET } = await import('./route')

    const res = await callRoute(GET, { searchParams: { connectionId: 'conn-1' } })

    expect(res.status).toBe(403)
  })

  it('returns 403 when RBAC checkPermission denies', async () => {
    const { NextResponse } = await import('next/server')
    checkPermissionMock.mockResolvedValue(
      NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    )

    const { GET } = await import('./route')

    const res = await callRoute(GET, { searchParams: { connectionId: 'conn-1' } })

    expect(res.status).toBe(403)
  })

  it('returns ownership error when verifyConnectionOwnership denies', async () => {
    const { NextResponse } = await import('next/server')
    verifyConnectionOwnershipMock.mockResolvedValue(
      NextResponse.json({ error: 'Not found' }, { status: 404 })
    )

    const { GET } = await import('./route')

    const res = await callRoute(GET, { searchParams: { connectionId: 'conn-1' } })

    expect(res.status).toBe(404)
  })

  it('passes sshEnabled from prisma to collectHardeningData', async () => {
    findUniqueMock.mockResolvedValue({ sshEnabled: true })

    const { GET } = await import('./route')

    await callRoute(GET, { searchParams: { connectionId: 'conn-1' } })

    expect(collectHardeningDataMock).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: 'conn-1',
        sshEnabled: true,
      })
    )
  })
})
