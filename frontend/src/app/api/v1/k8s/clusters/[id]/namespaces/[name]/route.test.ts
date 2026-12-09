import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const permMock = vi.fn()
const tenantMock = vi.fn()
const getWithCredMock = vi.fn()
const readMock = vi.fn()
const updateMock = vi.fn()
const deleteMock = vi.fn()
const bricksMock = vi.fn()
const auditMock = vi.fn()

vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sPermission: (...a: any[]) => permMock(...a), requireK8sClusterPermission: (p: unknown) => permMock(p), requireK8sTenantPermission: (...a: any[]) => permMock(...a), requireK8sSharedPermission: (...a: any[]) => permMock(...a), k8sClusterPerimeter: async () => ({ all: true }), inPerimeter: () => true }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_MANAGE: 'k8s.manage', K8S_VIEW: 'k8s.view' } }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: (...a: any[]) => tenantMock(...a) }))
vi.mock('@/lib/k8s/repository', () => ({ getClusterWithCredential: (...a: any[]) => getWithCredMock(...a) }))
vi.mock('@/lib/k8s/orchestrator', () => ({ credToInput: (a: any) => ({ clusterId: a.clusterId }) }))
vi.mock('@/lib/k8s/infra/repo', () => ({ getBricks: (...a: any[]) => bricksMock(...a) }))
vi.mock('@/lib/k8s/server/namespaceOps', () => ({
  readNamespaceState: (...a: any[]) => readMock(...a),
  updateNamespace: (...a: any[]) => updateMock(...a),
  deleteNamespace: (...a: any[]) => deleteMock(...a),
}))
vi.mock('@/lib/audit', () => ({ audit: (...a: any[]) => auditMock(...a) }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_s: unknown, h: any) => h }))

const call = async (method: 'GET' | 'PATCH' | 'DELETE', name: string, body?: unknown) =>
  callRoute((await import('./route'))[method], { params: { id: 'c1', name }, body: body as Record<string, unknown> | undefined })

beforeEach(() => {
  permMock.mockReset().mockResolvedValue(null)
  tenantMock.mockReset().mockResolvedValue({ ok: true, tenantId: 't1' })
  getWithCredMock.mockReset().mockResolvedValue({ row: { id: 'c1', name: 'prod', credentialVersion: 3 }, credential: {} })
  readMock.mockReset().mockResolvedValue({ ok: true, value: { name: 'metallb-system', protected: false } })
  updateMock.mockReset().mockResolvedValue({ ok: true, value: { updated: true } })
  deleteMock.mockReset().mockResolvedValue({ ok: true, value: { deleted: true } })
  bricksMock.mockReset().mockResolvedValue([{ brick: 'metallb', status: 'installed' }])
  auditMock.mockReset().mockResolvedValue('a1')
})

describe('GET a namespace', () => {
  it('reads it with k8s.view and names the ProxCenter brick installed in it', async () => {
    const res = await call('GET', 'metallb-system')
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ name: 'metallb-system', protected: false, brick: 'metallb' })
    expect(permMock).toHaveBeenCalledWith('k8s.view')
    bricksMock.mockResolvedValue([])
    expect(((await readJson(await call('GET', 'metallb-system'))) as { brick: unknown }).brick).toBeNull()
  })

  it('404 for a missing namespace, 400 for a name that is none', async () => {
    readMock.mockResolvedValue({ ok: false, errorCode: 'not_found' })
    expect((await call('GET', 'gone')).status).toBe(404)
    expect((await call('GET', 'Not_A_Name')).status).toBe(400)
  })
})

describe('PATCH a namespace', () => {
  it('changes its settings with k8s.manage, and audits it', async () => {
    const res = await call('PATCH', 'shop', { labels: { team: 'api' }, podSecurity: 'restricted', quota: null })
    expect(res.status).toBe(200)
    expect(permMock).toHaveBeenCalledWith('k8s.manage')
    expect(updateMock).toHaveBeenCalledWith({ clusterId: 'c1' }, 'shop', { labels: { team: 'api' }, annotations: {}, podSecurity: 'restricted', quota: null })
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'update', resourceId: 'c1/shop', status: 'success' }))
  })

  it('refuses a reserved label without touching the cluster', async () => {
    const res = await call('PATCH', 'shop', { labels: { 'kubernetes.io/metadata.name': 'x' } })
    expect(res.status).toBe(400)
    expect(await readJson(res)).toEqual({ error: 'invalid_labels' })
    expect(updateMock).not.toHaveBeenCalled()
  })
})

describe('DELETE a namespace', () => {
  it('deletes it with k8s.manage, and audits it', async () => {
    const res = await call('DELETE', 'shop')
    expect(res.status).toBe(200)
    expect(deleteMock).toHaveBeenCalledWith({ clusterId: 'c1' }, 'shop')
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'delete', resourceId: 'c1/shop', status: 'success' }))
  })

  it('409 protected for Kubernetes\' own namespaces, without calling the cluster', async () => {
    const res = await call('DELETE', 'kube-system')
    expect(res.status).toBe(409)
    expect(await readJson(res)).toEqual({ error: 'protected' })
    expect(deleteMock).not.toHaveBeenCalled()
  })

  it('refuses without the permission, and 404 for a cluster of another tenant', async () => {
    permMock.mockResolvedValue(new Response(null, { status: 403 }))
    expect((await call('DELETE', 'shop')).status).toBe(403)
    permMock.mockResolvedValue(null)
    getWithCredMock.mockResolvedValue(null)
    expect((await call('DELETE', 'shop')).status).toBe(404)
    expect(deleteMock).not.toHaveBeenCalled()
  })
})
