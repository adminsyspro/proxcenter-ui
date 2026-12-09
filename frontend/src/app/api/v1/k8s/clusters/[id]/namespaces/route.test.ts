import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const permMock = vi.fn()
const tenantMock = vi.fn()
const getWithCredMock = vi.fn()
const createMock = vi.fn()
const auditMock = vi.fn()

vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sPermission: (...a: any[]) => permMock(...a), requireK8sClusterPermission: (p: unknown) => permMock(p), requireK8sTenantPermission: (...a: any[]) => permMock(...a), requireK8sSharedPermission: (...a: any[]) => permMock(...a), k8sClusterPerimeter: async () => ({ all: true }), inPerimeter: () => true }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_MANAGE: 'k8s.manage', K8S_VIEW: 'k8s.view' } }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: (...a: any[]) => tenantMock(...a) }))
vi.mock('@/lib/k8s/repository', () => ({ getClusterWithCredential: (...a: any[]) => getWithCredMock(...a) }))
vi.mock('@/lib/k8s/orchestrator', () => ({ credToInput: (a: any) => ({ clusterId: a.clusterId }) }))
vi.mock('@/lib/k8s/server/namespaceOps', () => ({ createNamespace: (...a: any[]) => createMock(...a) }))
vi.mock('@/lib/audit', () => ({ audit: (...a: any[]) => auditMock(...a) }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_s: unknown, h: any) => h }))

const params = { id: 'c1' }
const post = async (b: unknown) => callRoute((await import('./route')).POST, { params, body: b as Record<string, unknown> })

beforeEach(() => {
  permMock.mockReset().mockResolvedValue(null)
  tenantMock.mockReset().mockResolvedValue({ ok: true, tenantId: 't1' })
  getWithCredMock.mockReset().mockResolvedValue({ row: { id: 'c1', name: 'prod', credentialVersion: 3 }, credential: {} })
  createMock.mockReset().mockResolvedValue({ ok: true, value: { quotaError: null } })
  auditMock.mockReset().mockResolvedValue('a1')
})

describe('POST namespaces', () => {
  it('creates the namespace with k8s.manage, and audits it', async () => {
    const res = await post({ name: 'shop', labels: { team: 'web' }, podSecurity: 'baseline', quota: { cpu: '2', memory: '4Gi', pods: 20 } })
    expect(res.status).toBe(201)
    expect(await readJson(res)).toEqual({ name: 'shop', quotaError: null })
    expect(permMock).toHaveBeenCalledWith('k8s.manage')
    expect(createMock).toHaveBeenCalledWith({ clusterId: 'c1' }, { name: 'shop', labels: { team: 'web' }, annotations: {}, podSecurity: 'baseline', quota: { cpu: '2', memory: '4Gi', pods: 20 } })
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'create', resourceType: 'kubernetesNamespace', resourceId: 'c1/shop', status: 'success' }))
  })

  it('says why a request is refused before reaching the cluster', async () => {
    const res = await post({ name: 'Shop' })
    expect(res.status).toBe(400)
    expect(await readJson(res)).toEqual({ error: 'invalid_name' })
    expect(createMock).not.toHaveBeenCalled()
  })

  it('409 for an existing namespace, audited as a failure; 404 for a cluster of another tenant', async () => {
    createMock.mockResolvedValue({ ok: false, errorCode: 'conflict' })
    const res = await post({ name: 'shop' })
    expect(res.status).toBe(409)
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'failure', details: expect.objectContaining({ error: 'conflict' }) }))
    getWithCredMock.mockResolvedValue(null)
    expect((await post({ name: 'shop' })).status).toBe(404)
  })

  it('refuses without the permission', async () => {
    permMock.mockResolvedValue(new Response(null, { status: 403 }))
    expect((await post({ name: 'shop' })).status).toBe(403)
    expect(createMock).not.toHaveBeenCalled()
  })
})
