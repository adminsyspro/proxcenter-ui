import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const permMock = vi.fn()
const tenantMock = vi.fn()
const getWithCredMock = vi.fn()
const createMock = vi.fn()
const auditMock = vi.fn()
const scopeMock = vi.fn()
const getProjectMock = vi.fn()
const addNsMock = vi.fn()
const forgetMock = vi.fn()
const resyncMock = vi.fn(async (..._a: any[]) => [] as unknown[])
vi.mock('@/lib/k8s/projects/network', () => ({ resyncProject: (...a: any[]) => resyncMock(...a) }))

vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sPermission: (...a: any[]) => permMock(...a), requireK8sClusterPermission: (p: unknown) => permMock(p), requireK8sTenantPermission: (...a: any[]) => permMock(...a), requireK8sSharedPermission: (...a: any[]) => permMock(...a), k8sClusterPerimeter: async () => ({ all: true }), inPerimeter: () => true }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_MANAGE: 'k8s.manage', K8S_VIEW: 'k8s.view', K8S_NAMESPACES: 'k8s.namespaces' } }))
vi.mock('@/lib/k8s/namespaceScope', () => ({ requireK8sNamespaceScope: (...a: any[]) => scopeMock(...a) }))
vi.mock('@/lib/k8s/projects/repository', () => ({
  getProject: (...a: any[]) => getProjectMock(...a),
  addProjectNamespace: (...a: any[]) => addNsMock(...a),
  forgetNamespace: (...a: any[]) => forgetMock(...a),
}))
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
  scopeMock.mockReset().mockResolvedValue({ response: new Response(null, { status: 403 }) })
  getProjectMock.mockReset().mockResolvedValue({ id: 'p1', name: 'web', quota: { cpu: '4', memory: '8Gi', pods: 50 }, namespaces: [] })
  addNsMock.mockReset().mockResolvedValue({ ok: true })
  forgetMock.mockReset().mockResolvedValue(undefined)
})

describe('POST namespaces', () => {
  it('creates the namespace with k8s.manage, and audits it', async () => {
    const res = await post({ name: 'shop', labels: { team: 'web' }, podSecurity: 'baseline', quota: { cpu: '2', memory: '4Gi', pods: 20 } })
    expect(res.status).toBe(201)
    expect(await readJson(res)).toEqual({ name: 'shop', quotaError: null, networkErrors: [] })
    expect(permMock).toHaveBeenCalledWith('k8s.manage')
    expect(createMock).toHaveBeenCalledWith({ clusterId: 'c1' }, { name: 'shop', labels: { team: 'web' }, annotations: {}, podSecurity: 'baseline', quota: { cpu: '2', memory: '4Gi', pods: 20 } }, {})
    // A namespace just created belongs to no project: a row left by one deleted outside ProxCenter goes.
    expect(forgetMock).toHaveBeenCalledWith('c1', 'shop')
    expect(addNsMock).not.toHaveBeenCalled()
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

  it('an administrator creates it in a project: its label, its quota unless another is given', async () => {
    expect((await post({ name: 'shop', project: 'p1' })).status).toBe(201)
    expect(getProjectMock).toHaveBeenCalledWith('t1', 'c1', 'p1')
    expect(createMock).toHaveBeenLastCalledWith({ clusterId: 'c1' }, expect.objectContaining({ quota: { cpu: '4', memory: '8Gi', pods: 50 } }), { project: 'web' })
    expect(addNsMock).toHaveBeenCalledWith('p1', 'c1', 'shop')
    // Isolated at once when the project is, the others letting it in.
    expect(resyncMock).toHaveBeenCalledWith('t1', 'c1', 'p1', { clusterId: 'c1' }, { membershipChanged: true })
    resyncMock.mockResolvedValueOnce([{ namespace: 'shop2', error: 'forbidden' }])
    const refused = await post({ name: 'shop2', project: 'p1', quota: { cpu: '1', memory: '1Gi', pods: 5 } })
    expect((await readJson(refused) as { networkErrors: unknown[] }).networkErrors).toEqual([{ namespace: 'shop2', error: 'forbidden' }])
    expect(createMock).toHaveBeenLastCalledWith({ clusterId: 'c1' }, expect.objectContaining({ quota: { cpu: '1', memory: '1Gi', pods: 5 } }), { project: 'web' })
    getProjectMock.mockResolvedValue(null)
    expect((await post({ name: 'shop3', project: 'gone' })).status).toBe(404)
  })

  it('an administrator gives a project namespace baseline by default and never privileged', async () => {
    expect((await post({ name: 'shop4', project: 'p1' })).status).toBe(201)
    expect(createMock).toHaveBeenLastCalledWith({ clusterId: 'c1' }, expect.objectContaining({ podSecurity: 'baseline' }), { project: 'web' })
    createMock.mockClear()
    const res = await post({ name: 'shop5', project: 'p1', podSecurity: 'privileged' })
    expect(res.status).toBe(400)
    expect(await readJson(res)).toEqual({ error: 'invalid_pod_security' })
    expect(createMock).not.toHaveBeenCalled()
    // Outside a project, the level stays the administrator's choice.
    expect((await post({ name: 'debug', podSecurity: 'privileged' })).status).toBe(201)
  })
})

describe('POST namespaces by a project owner', () => {
  beforeEach(() => {
    permMock.mockResolvedValue(new Response(null, { status: 403 }))
    scopeMock.mockResolvedValue({ scope: { all: false, namespaces: new Set(['web-prod']), projects: [{ id: 'p1', name: 'web' }] } })
  })

  it('creates in its project, with the project quota and baseline by default, never privileged', async () => {
    const res = await post({ name: 'web-dev', project: 'p1', quota: { cpu: '64', memory: '256Gi', pods: 5000 } })
    expect(res.status).toBe(201)
    expect(scopeMock).toHaveBeenCalledWith('k8s.namespaces', 'c1')
    expect(createMock).toHaveBeenCalledWith(
      { clusterId: 'c1' },
      expect.objectContaining({ name: 'web-dev', podSecurity: 'baseline', quota: { cpu: '4', memory: '8Gi', pods: 50 } }),
      { project: 'web' },
    )
    expect(addNsMock).toHaveBeenCalledWith('p1', 'c1', 'web-dev')
    createMock.mockClear()
    const privileged = await post({ name: 'web-root', project: 'p1', podSecurity: 'privileged' })
    expect(privileged.status).toBe(400)
    expect(await readJson(privileged)).toEqual({ error: 'invalid_pod_security' })
    expect(createMock).not.toHaveBeenCalled()
  })

  it('refuses outside its projects, without a project, and with no project at all', async () => {
    expect((await post({ name: 'x', project: 'p2' })).status).toBe(403)
    expect((await post({ name: 'x' })).status).toBe(403)
    scopeMock.mockResolvedValue({ response: new Response(null, { status: 403 }) })
    expect((await post({ name: 'x', project: 'p1' })).status).toBe(403)
    // The right on the whole cluster under another name is no project's.
    scopeMock.mockResolvedValue({ scope: { all: true } })
    expect((await post({ name: 'x', project: 'p1' })).status).toBe(403)
    expect(createMock).not.toHaveBeenCalled()
  })
})

describe('POST namespaces and the reserved names', () => {
  it('never creates Kubernetes\' own namespaces nor the one of the personal kubectl accesses', async () => {
    for (const name of ['kube-system', 'proxcenter-users']) {
      const res = await post({ name, project: 'p1' })
      expect(res.status).toBe(400)
      expect(await readJson(res)).toEqual({ error: 'invalid_name' })
    }
    expect(createMock).not.toHaveBeenCalled()
  })
})
