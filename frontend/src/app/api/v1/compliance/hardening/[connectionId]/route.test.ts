import { describe, it, expect, vi, beforeEach } from 'vitest'

import { callRoute, readJson } from '@/__tests__/setup/route-test'

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const findUniqueMock = vi.fn<(args: any) => Promise<any>>()
const checkPermissionMock = vi.fn<(...args: any[]) => Promise<Response | null>>()
const getConnectionByIdMock = vi.fn<(id: string) => Promise<any>>()
const pveFetchMock = vi.fn<(...args: any[]) => Promise<any>>()
const verifyConnectionOwnershipMock = vi.fn<(id: string) => Promise<Response | null>>()
const getCurrentTenantIdMock = vi.fn<() => Promise<string>>()
const getActiveProfileMock = vi.fn<(connId: string, tenantId: string) => Promise<any>>()
const getProfileMock = vi.fn<(id: string, tenantId: string) => Promise<any>>()
const getProfileChecksMock = vi.fn<(id: string, tenantId: string) => Promise<any[]>>()
const executeSSHMock = vi.fn<(connId: string, ip: string, cmd: string) => Promise<any>>()
const getNodeIpMock = vi.fn<(conn: any, node: string) => Promise<string>>()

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
  getCurrentTenantId: getCurrentTenantIdMock,
}))

vi.mock('@/lib/rbac', () => ({
  checkPermission: checkPermissionMock,
  PERMISSIONS: { ADMIN_COMPLIANCE: 'admin.compliance' },
}))

vi.mock('@/lib/connections/getConnection', () => ({
  getConnectionById: getConnectionByIdMock,
}))

vi.mock('@/lib/proxmox/client', () => ({
  pveFetch: pveFetchMock,
}))

vi.mock('@/lib/compliance/profiles', () => ({
  getProfile: getProfileMock,
  getProfileChecks: getProfileChecksMock,
  getActiveProfile: getActiveProfileMock,
}))

vi.mock('@/lib/demo/demo-api', () => ({
  demoResponse: () => null,
}))

const listRiskAcceptancesMock = vi.fn<(tenantId: string, connectionId: string) => Promise<any[]>>(async () => [])
vi.mock('@/lib/compliance/riskAcceptance', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/compliance/riskAcceptance')>()),
  listRiskAcceptances: listRiskAcceptancesMock,
}))

vi.mock('@/lib/ssh/exec', () => ({
  executeSSH: executeSSHMock,
}))

vi.mock('@/lib/ssh/node-ip', () => ({
  getNodeIp: getNodeIpMock,
}))

vi.mock('@/lib/compliance/ssh-checks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/compliance/ssh-checks')>()
  return {
    ...actual,
    buildSSHAuditCommand: () => 'audit-cmd',
    parseSSHAuditOutput: () => ({}),
  }
})

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function stubPveFetch() {
  pveFetchMock.mockImplementation(async (_conn: any, path: string) => {
    if (path === '/cluster/firewall/options') return { enable: 1 }
    if (path === '/version') return { version: '8.1.0' }
    if (path === '/nodes') return [{ node: 'pve1', status: 'online' }]
    if (path === '/access/users?full=1') return []
    if (path === '/cluster/resources') return []
    if (path === '/cluster/backup') return []
    if (path === '/cluster/ha/resources') return []
    if (path === '/cluster/replication') return []
    if (path === '/pools') return []
    if (path === '/access/tfa') return []
    if (path.includes('/subscription')) return { status: 'active', level: 'standard' }
    if (path.includes('/apt/repositories')) return {}
    if (path.includes('/certificates/info')) return []
    if (path.includes('/firewall/options')) return {}
    return {}
  })
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('GET /api/v1/compliance/hardening/[connectionId]', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    // The collection cache is process-wide: every test starts from an empty one.
    ;(await import('@/lib/compliance/collectionCache')).resetCollectionCache()
    checkPermissionMock.mockResolvedValue(null)
    verifyConnectionOwnershipMock.mockResolvedValue(null)
    getConnectionByIdMock.mockResolvedValue({ id: 'conn-1', name: 'Test Cluster' })
    findUniqueMock.mockResolvedValue({ sshEnabled: false })
    getCurrentTenantIdMock.mockResolvedValue('tenant-1')
    getActiveProfileMock.mockResolvedValue(null)
    stubPveFetch()
  })

  it('returns 200 with checks and score (no profile)', async () => {
    const { GET } = await import('./route')

    const res = await callRoute(GET, {
      params: { connectionId: 'conn-1' },
    })

    expect(res.status).toBe(200)
    const body = await readJson<any>(res)
    expect(body).toMatchObject({
      connectionId: 'conn-1',
      connectionName: 'Test Cluster',
      profileId: null,
    })
    expect(Array.isArray(body.checks)).toBe(true)
    expect(typeof body.score).toBe('number')
    expect(body.sshStatus).toMatchObject({ enabled: false })
  })

  it('reports an accepted risk as accepted and takes it out of the score, with and without a profile', async () => {
    const { GET } = await import('./route')
    const before = await readJson<any>(await callRoute(GET, { params: { connectionId: 'conn-1' } }))
    const failing = before.checks.find((c: any) => c.status === 'fail')
    expect(failing).toBeDefined()

    listRiskAcceptancesMock.mockResolvedValue([
      { checkId: failing.id, justification: 'Handled elsewhere', acceptedBy: 'admin@example.test', acceptedAt: new Date('2026-11-25T10:00:00Z'), expiresAt: null },
    ])
    const after = await readJson<any>(await callRoute(GET, { params: { connectionId: 'conn-1' } }))
    expect(listRiskAcceptancesMock).toHaveBeenLastCalledWith('tenant-1', 'conn-1')
    expect(after.checks.find((c: any) => c.id === failing.id)).toMatchObject({
      status: 'accepted', rawStatus: 'fail', acceptance: { justification: 'Handled elsewhere', acceptedBy: 'admin@example.test' },
    })
    expect(after.summary).toMatchObject({ accepted: 1, failed: before.summary.failed - 1 })
    expect(after.summary.maxApplicable).toBe(before.summary.maxApplicable - failing.maxPoints)

    getActiveProfileMock.mockResolvedValue({ id: 'p1', checks: [{ check_id: failing.id, enabled: 1, weight: 2, control_ref: null, category: null }] })
    const weighted = await readJson<any>(await callRoute(GET, { params: { connectionId: 'conn-1' } }))
    expect(weighted.checks).toMatchObject([{ id: failing.id, status: 'accepted', weight: 2 }])
    expect(weighted.summary).toMatchObject({ accepted: 1, failed: 0, maxApplicable: 0 })
  })

  it('reuses the collection of a second read, and collects afresh on refresh=1', async () => {
    const { GET } = await import('./route')
    const collections = () => pveFetchMock.mock.calls.filter(c => c[1] === '/access/tfa').length

    const first = await readJson<any>(await callRoute(GET, { params: { connectionId: 'conn-1' } }))
    const second = await readJson<any>(await callRoute(GET, { params: { connectionId: 'conn-1' } }))
    expect(collections()).toBe(1)
    // The scan date is the date of the collection, not of the answer.
    expect(second.scannedAt).toBe(first.scannedAt)

    await callRoute(GET, { params: { connectionId: 'conn-1' }, searchParams: { refresh: '1' } })
    expect(collections()).toBe(2)
  })

  it('collects again for another tenant even when one is cached', async () => {
    const { GET } = await import('./route')
    const collections = () => pveFetchMock.mock.calls.filter(c => c[1] === '/access/tfa').length

    await callRoute(GET, { params: { connectionId: 'conn-1' } })
    getCurrentTenantIdMock.mockResolvedValue('tenant-2')
    await callRoute(GET, { params: { connectionId: 'conn-1' } })

    expect(collections()).toBe(2)
  })

  it('returns 403 when permission check fails', async () => {
    checkPermissionMock.mockResolvedValue(new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 }))
    const { GET } = await import('./route')

    const res = await callRoute(GET, {
      params: { connectionId: 'conn-1' },
    })

    expect(res.status).toBe(403)
  })

  it('filters checks to node scope when node param is set', async () => {
    const { GET } = await import('./route')

    const res = await callRoute(GET, {
      params: { connectionId: 'conn-1' },
      searchParams: { node: 'pve1' },
    })

    expect(res.status).toBe(200)
    const body = await readJson<any>(res)
    expect(body.node).toBe('pve1')
    // All returned checks should belong to node-scoped categories only
    const nodeCategories = ['node', 'vm', 'os', 'ssh', 'network', 'services', 'filesystem', 'logging']
    for (const check of body.checks) {
      expect(nodeCategories).toContain(check.category)
    }
  })

  it('uses explicit profileId when provided and profile is found', async () => {
    getProfileMock.mockResolvedValue({ id: 'prof-1', name: 'Strict' })
    getProfileChecksMock.mockResolvedValue([
      { check_id: 'firewall_enabled', enabled: 1, weight: 2, control_ref: 'SI-1', category: 'cluster' },
    ])
    const { GET } = await import('./route')

    const res = await callRoute(GET, {
      params: { connectionId: 'conn-1' },
      searchParams: { profileId: 'prof-1' },
    })

    expect(res.status).toBe(200)
    const body = await readJson<any>(res)
    expect(body.profileId).toBe('prof-1')
    expect(body.summary).toBeDefined()
  })

  it('falls through to default checks when explicit profileId is not found', async () => {
    getProfileMock.mockResolvedValue(null)
    const { GET } = await import('./route')

    const res = await callRoute(GET, {
      params: { connectionId: 'conn-1' },
      searchParams: { profileId: 'nonexistent-prof' },
    })

    expect(res.status).toBe(200)
    const body = await readJson<any>(res)
    // Profile not found -> falls through to default path (profileId null)
    expect(body.profileId).toBeNull()
  })

  it('uses active profile when no explicit profileId and an active profile exists', async () => {
    getActiveProfileMock.mockResolvedValue({
      id: 'active-prof-1',
      checks: [
        { check_id: 'firewall_enabled', enabled: 1, weight: 3, control_ref: null, category: 'cluster' },
      ],
    })
    const { GET } = await import('./route')

    const res = await callRoute(GET, {
      params: { connectionId: 'conn-1' },
    })

    expect(res.status).toBe(200)
    const body = await readJson<any>(res)
    expect(body.profileId).toBe('active-prof-1')
    expect(body.summary).toBeDefined()
  })

  it('includes sshStatus.enabled true when sshEnabled is set on the connection', async () => {
    findUniqueMock.mockResolvedValue({ sshEnabled: true })
    const { GET } = await import('./route')

    const res = await callRoute(GET, {
      params: { connectionId: 'conn-1' },
    })

    expect(res.status).toBe(200)
    const body = await readJson<any>(res)
    // sshEnabled true wires SSH collection; sshData may or may not populate
    // nodes but the flag itself must be reflected
    expect(body.sshStatus.enabled).toBe(true)
  })

  it('returns 404 when verifyConnectionOwnership denies', async () => {
    verifyConnectionOwnershipMock.mockResolvedValue(
      new Response(JSON.stringify({ error: 'Not found' }), { status: 404 })
    )
    const { GET } = await import('./route')

    const res = await callRoute(GET, {
      params: { connectionId: 'conn-other' },
    })

    expect(res.status).toBe(404)
  })

  it('returns 500 when an unexpected error is thrown', async () => {
    getConnectionByIdMock.mockRejectedValue(new Error('DB failure'))
    const { GET } = await import('./route')

    const res = await callRoute(GET, {
      params: { connectionId: 'conn-1' },
    })

    expect(res.status).toBe(500)
    const body = await readJson<any>(res)
    expect(body.error).toContain('DB failure')
  })

  it('uses active profile with profileId path and node filter applied together', async () => {
    getActiveProfileMock.mockResolvedValue({
      id: 'prof-node',
      checks: [
        { check_id: 'firewall_enabled', enabled: 1, weight: 1, control_ref: null, category: 'cluster' },
        { check_id: 'kernel_updates', enabled: 1, weight: 1, control_ref: null, category: 'node' },
      ],
    })
    const { GET } = await import('./route')

    const res = await callRoute(GET, {
      params: { connectionId: 'conn-1' },
      searchParams: { node: 'pve1' },
    })

    expect(res.status).toBe(200)
    const body = await readJson<any>(res)
    expect(body.node).toBe('pve1')
    expect(body.profileId).toBe('prof-node')
    const nodeCategories = ['node', 'vm', 'os', 'ssh', 'network', 'services', 'filesystem', 'logging']
    for (const check of body.checks) {
      expect(nodeCategories).toContain(check.category)
    }
  })
})
