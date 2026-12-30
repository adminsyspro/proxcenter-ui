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
const scopeMock = vi.fn()
const projectOfMock = vi.fn()
const forgetMock = vi.fn()
const resyncMock = vi.fn(async (..._a: any[]) => [] as unknown[])
vi.mock('@/lib/k8s/projects/network', () => ({ resyncProject: (...a: any[]) => resyncMock(...a) }))

vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sPermission: (...a: any[]) => permMock(...a), requireK8sClusterPermission: (p: unknown) => permMock(p), requireK8sTenantPermission: (...a: any[]) => permMock(...a), requireK8sSharedPermission: (...a: any[]) => permMock(...a), k8sClusterPerimeter: async () => ({ all: true }), inPerimeter: () => true }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_MANAGE: 'k8s.manage', K8S_VIEW: 'k8s.view', K8S_NAMESPACES: 'k8s.namespaces' } }))
vi.mock('@/lib/k8s/namespaceScope', () => ({
  requireK8sNamespaceScope: (...a: any[]) => scopeMock(...a),
  namespaceInScope: (scope: any, ns: string) => scope.all || scope.namespaces.has(ns),
}))
vi.mock('@/lib/k8s/projects/repository', () => ({
  projectOfNamespace: (...a: any[]) => projectOfMock(...a),
  forgetNamespace: (...a: any[]) => forgetMock(...a),
}))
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
  scopeMock.mockReset().mockResolvedValue({ response: new Response(null, { status: 403 }) })
  projectOfMock.mockReset().mockResolvedValue(null)
  forgetMock.mockReset().mockResolvedValue(undefined)
})

describe('GET a namespace', () => {
  it('reads it with k8s.view and names the ProxCenter brick installed in it', async () => {
    const res = await call('GET', 'metallb-system')
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ name: 'metallb-system', protected: false, brick: 'metallb', project: null })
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

  it('keeps a project namespace at baseline or restricted: privileged or no level is refused', async () => {
    projectOfMock.mockResolvedValue({ id: 'p1', name: 'web' })
    for (const podSecurity of ['privileged', null]) {
      const res = await call('PATCH', 'web-prod', { labels: {}, podSecurity, quota: null })
      expect(res.status, String(podSecurity)).toBe(409)
      expect(await readJson(res)).toEqual({ error: 'project_pod_security' })
    }
    expect(updateMock).not.toHaveBeenCalled()
    expect((await call('PATCH', 'web-prod', { labels: {}, podSecurity: 'restricted', quota: null })).status).toBe(200)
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
    // Out of its project with it.
    expect(forgetMock).toHaveBeenCalledWith('c1', 'shop')
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'delete', resourceId: 'c1/shop', status: 'success' }))
  })

  it('has the other namespaces of its project stop letting it in', async () => {
    projectOfMock.mockResolvedValue({ id: 'p1', name: 'web' })
    resyncMock.mockResolvedValueOnce([{ namespace: 'web-prod', error: 'forbidden' }])
    expect((await call('DELETE', 'shop')).status).toBe(200)
    expect(resyncMock).toHaveBeenCalledWith('t1', 'c1', 'p1', { clusterId: 'c1' }, { membershipChanged: true })
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ networkErrors: [{ namespace: 'web-prod', error: 'forbidden' }] }) }))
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

describe('a namespace and a project member', () => {
  const member = { scope: { all: false, namespaces: new Set(['web-prod']), projects: [{ id: 'p1', name: 'web' }] } }
  beforeEach(() => { permMock.mockResolvedValue(new Response(null, { status: 403 })) })

  it('reads a namespace of its projects with its project named, never another', async () => {
    scopeMock.mockResolvedValue(member)
    projectOfMock.mockResolvedValue({ id: 'p1', name: 'web' })
    const res = await call('GET', 'web-prod')
    expect(res.status).toBe(200)
    expect(((await readJson(res)) as { project: unknown }).project).toEqual({ id: 'p1', name: 'web' })
    expect(scopeMock).toHaveBeenCalledWith('k8s.view', 'c1')
    expect((await call('GET', 'kube-system')).status).toBe(403)
  })

  it('an owner deletes a namespace of its project; nobody but an administrator changes one', async () => {
    scopeMock.mockResolvedValue(member)
    expect((await call('DELETE', 'web-prod')).status).toBe(200)
    expect(scopeMock).toHaveBeenCalledWith('k8s.namespaces', 'c1')
    expect((await call('DELETE', 'other')).status).toBe(403)
    expect((await call('PATCH', 'web-prod', { labels: {} })).status).toBe(403)
    expect(updateMock).not.toHaveBeenCalled()
    // The right under another name on the whole cluster does not stand in for k8s.manage.
    scopeMock.mockResolvedValue({ scope: { all: true } })
    expect((await call('DELETE', 'web-prod')).status).toBe(403)
  })
})
