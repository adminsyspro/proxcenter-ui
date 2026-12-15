import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const { featureMock, permMock, tenantMock, getWithCredMock, listClustersMock, auditMock, viewMock, listAccMock, acceptMock, revokeMock, rbacMock, fwMock } = vi.hoisted(() => ({
  featureMock: vi.fn(), permMock: vi.fn(), tenantMock: vi.fn(), getWithCredMock: vi.fn(), listClustersMock: vi.fn(),
  auditMock: vi.fn(), viewMock: vi.fn(), listAccMock: vi.fn(), acceptMock: vi.fn(), revokeMock: vi.fn(), rbacMock: vi.fn(), fwMock: vi.fn(),
}))
vi.mock('@/lib/auth/requireEnterprise', () => ({ requireFeature: (...a: any[]) => featureMock(...a) }))
vi.mock('@/lib/rbac', () => ({ checkPermission: (...a: any[]) => permMock(...a), getRBACContext: () => rbacMock(), PERMISSIONS: { ADMIN_COMPLIANCE: 'admin.compliance' } }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: () => tenantMock() }))
vi.mock('@/lib/k8s/repository', () => ({ getClusterWithCredential: (...a: any[]) => getWithCredMock(...a), listClusters: (...a: any[]) => listClustersMock(...a) }))
vi.mock('@/lib/k8s/orchestrator', () => ({ credToInput: (a: any) => ({ clusterId: a.clusterId, credentialVersion: a.credentialVersion }) }))
vi.mock('@/lib/k8s/audit/service', () => ({
  auditCluster: (...a: any[]) => auditMock(...a), auditView: (...a: any[]) => viewMock(...a),
  listClusterAcceptances: (...a: any[]) => listAccMock(...a), acceptClusterRisk: (...a: any[]) => acceptMock(...a), revokeClusterRisk: (...a: any[]) => revokeMock(...a),
  frameworkAssessments: (...a: any[]) => fwMock(...a),
}))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_s: unknown, h: any) => h }))
const enforcedMock = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => ['disallow-latest', 'pod-security']))
vi.mock('@/lib/k8s/policies/settings', () => ({ enforcedRules: (...a: any[]) => enforcedMock(...a) }))

beforeEach(() => {
  featureMock.mockReset().mockResolvedValue(null)
  permMock.mockReset().mockResolvedValue(null)
  tenantMock.mockReset().mockResolvedValue({ ok: true, tenantId: 't1' })
  getWithCredMock.mockReset().mockResolvedValue({ row: { name: 'lab', credentialVersion: 3 }, credential: {} })
  listClustersMock.mockReset().mockResolvedValue([{ id: 'c1', name: 'lab', version: 'v1.37', distro: 'k3s', apiServerUrl: 'https://secret' }])
  auditMock.mockReset().mockResolvedValue({ checks: [], truncated: [], collectedAt: 1 })
  viewMock.mockReset().mockReturnValue({ checks: [], summary: { score: 80 } })
  listAccMock.mockReset().mockResolvedValue([])
  acceptMock.mockReset().mockResolvedValue({ checkId: 'k8s_rbac_wildcards', justification: 'because of k3s', acceptedBy: 'a@b', acceptedAt: new Date('2026-11-29T10:00:00Z'), expiresAt: null })
  revokeMock.mockReset().mockResolvedValue(true)
  rbacMock.mockReset().mockResolvedValue({ principal: { userEmail: 'a@b' } })
})

describe('GET /compliance/kubernetes', () => {
  it('lists the tenant clusters without their address, behind both features and admin.compliance', async () => {
    const { GET } = await import('./route')
    const res = await callRoute(GET, {})
    expect(await readJson(res)).toEqual({ clusters: [{ id: 'c1', name: 'lab', version: 'v1.37', distro: 'k3s' }] })
    expect(featureMock.mock.calls.map(c => c[0])).toEqual(['compliance', 'kubernetes'])
    expect(permMock).toHaveBeenCalledWith('admin.compliance')
    featureMock.mockResolvedValueOnce(new Response('x', { status: 403 }))
    expect((await callRoute(GET, {})).status).toBe(403)
    permMock.mockResolvedValueOnce(new Response('x', { status: 403 }))
    expect((await callRoute(GET, {})).status).toBe(403)
    tenantMock.mockResolvedValueOnce({ ok: false, response: new Response('x', { status: 400 }) })
    expect((await callRoute(GET, {})).status).toBe(400)
  })
})

describe('GET /compliance/kubernetes/[clusterId]', () => {
  it('serves the view of the audit with the cluster acceptances', async () => {
    const { GET } = await import('./[clusterId]/route')
    const res = await callRoute(GET, { params: { clusterId: 'c1' }, url: 'http://localhost/x?refresh=1' })
    // The checks a Kyverno rule in Enforce guards: a rule without a check (pod-security) names none.
    expect(await readJson(res)).toEqual({ cluster: { id: 'c1', name: 'lab' }, checks: [], summary: { score: 80 }, enforcedBy: { k8s_image_tags: 'disallow-latest' } })
    expect(enforcedMock).toHaveBeenCalledWith('t1', 'c1')
    expect(auditMock).toHaveBeenCalledWith('t1', { clusterId: 'c1', credentialVersion: 3 }, true)
    expect(listAccMock).toHaveBeenCalledWith('t1', 'c1')
  })
  it('404 on another tenant cluster, the cluster code when it cannot be read', async () => {
    const { GET } = await import('./[clusterId]/route')
    getWithCredMock.mockResolvedValueOnce(null)
    expect((await callRoute(GET, { params: { clusterId: 'c9' } })).status).toBe(404)
    auditMock.mockResolvedValueOnce({ errorCode: 'forbidden' })
    const res = await callRoute(GET, { params: { clusterId: 'c1' } })
    expect(res.status).toBe(403)
    expect(await readJson(res)).toEqual({ error: 'forbidden' })
    auditMock.mockResolvedValueOnce({ errorCode: 'weird' })
    expect((await callRoute(GET, { params: { clusterId: 'c1' } })).status).toBe(502)
  })
})

describe('acceptances', () => {
  it('lists, accepts a Kubernetes check in the signed-in name, revokes it', async () => {
    const { GET, POST, DELETE } = await import('./[clusterId]/acceptances/route')
    expect(await readJson(await callRoute(GET, { params: { clusterId: 'c1' } }))).toEqual({ data: [] })
    const res = await callRoute(POST, { params: { clusterId: 'c1' }, body: { check_id: 'k8s_rbac_wildcards', justification: 'because of k3s' } })
    expect(res.status).toBe(200)
    expect(acceptMock).toHaveBeenCalledWith('t1', 'c1', { checkId: 'k8s_rbac_wildcards', justification: 'because of k3s', expiresAt: null }, 'a@b')
    expect((await callRoute(DELETE, { params: { clusterId: 'c1' }, url: 'http://localhost/x?checkId=k8s_rbac_wildcards' })).status).toBe(200)
    revokeMock.mockResolvedValueOnce(false)
    expect((await callRoute(DELETE, { params: { clusterId: 'c1' }, url: 'http://localhost/x?checkId=k8s_rbac_wildcards' })).status).toBe(404)
  })
  it('refuses a Proxmox check, a short justification, an unknown check to revoke, a token named by its id', async () => {
    const { POST, DELETE } = await import('./[clusterId]/acceptances/route')
    expect((await callRoute(POST, { params: { clusterId: 'c1' }, body: { check_id: 'cluster_fw_enabled', justification: 'long enough text' } })).status).toBe(400)
    expect((await callRoute(POST, { params: { clusterId: 'c1' }, body: { check_id: 'k8s_rbac_wildcards', justification: 'short' } })).status).toBe(400)
    expect((await callRoute(DELETE, { params: { clusterId: 'c1' }, url: 'http://localhost/x?checkId=nope' })).status).toBe(400)
    rbacMock.mockResolvedValueOnce({ principal: { tokenId: 'tk1' } })
    await callRoute(POST, { params: { clusterId: 'c1' }, body: { check_id: 'k8s_rbac_wildcards', justification: 'because of k3s' } })
    expect(acceptMock.mock.calls.at(-1)![3]).toBe('API token tk1')
    rbacMock.mockResolvedValueOnce(null)
    await callRoute(POST, { params: { clusterId: 'c1' }, body: { check_id: 'k8s_rbac_wildcards', justification: 'because of k3s' } })
    expect(acceptMock.mock.calls.at(-1)![3]).toBe('unknown')
    getWithCredMock.mockResolvedValueOnce(null)
    expect((await callRoute(POST, { params: { clusterId: 'c1' }, body: {} })).status).toBe(404)
  })
})

describe('GET /compliance/kubernetes/[clusterId]/frameworks', () => {
  it('serves each framework assessment of the cluster, no nodes part', async () => {
    const { GET } = await import('./[clusterId]/frameworks/route')
    fwMock.mockReturnValue([{ frameworkId: 'cis-kubernetes', score: 40 }])
    const res = await callRoute(GET, { params: { clusterId: 'c1' } })
    expect(await readJson(res)).toEqual({ data: [{ frameworkId: 'cis-kubernetes', score: 40 }], nodes: [] })
    expect(auditMock).toHaveBeenCalledWith('t1', { clusterId: 'c1', credentialVersion: 3 })
    expect(fwMock).toHaveBeenCalledWith({ checks: [], truncated: [], collectedAt: 1 }, [])
  })
  it('404 on another tenant cluster, 403 or 502 when the cluster cannot be read', async () => {
    const { GET } = await import('./[clusterId]/frameworks/route')
    getWithCredMock.mockResolvedValueOnce(null)
    expect((await callRoute(GET, { params: { clusterId: 'c9' } })).status).toBe(404)
    auditMock.mockResolvedValueOnce({ errorCode: 'forbidden' })
    expect((await callRoute(GET, { params: { clusterId: 'c1' } })).status).toBe(403)
    auditMock.mockResolvedValueOnce({ errorCode: 'unreachable' })
    expect((await callRoute(GET, { params: { clusterId: 'c1' } })).status).toBe(502)
  })
})
