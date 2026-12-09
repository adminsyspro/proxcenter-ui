import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const permMock = vi.fn()
const tenantMock = vi.fn()
const getWithCredMock = vi.fn()
const listMock = vi.fn()
const getMock = vi.fn()
const actionMock = vi.fn()
const auditMock = vi.fn()

vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sPermission: (...a: any[]) => permMock(...a), requireK8sClusterPermission: (p: unknown) => permMock(p), requireK8sTenantPermission: (...a: any[]) => permMock(...a), requireK8sSharedPermission: (...a: any[]) => permMock(...a), k8sClusterPerimeter: async () => ({ all: true }), inPerimeter: () => true }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view', K8S_MANAGE: 'k8s.manage' } }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: (...a: any[]) => tenantMock(...a) }))
vi.mock('@/lib/k8s/repository', () => ({ getClusterWithCredential: (...a: any[]) => getWithCredMock(...a) }))
vi.mock('@/lib/k8s/orchestrator', () => ({ credToInput: (a: any) => ({ clusterId: a.clusterId, credentialVersion: a.credentialVersion }) }))
vi.mock('@/lib/k8s/server/gitops', () => ({
  listGitOps: (...a: any[]) => listMock(...a),
  getGitOpsObject: (...a: any[]) => getMock(...a),
  runGitOpsAction: (...a: any[]) => actionMock(...a),
}))
vi.mock('@/lib/audit', () => ({ audit: (...a: any[]) => auditMock(...a) }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_s: unknown, h: any) => h }))

const cred = { apiServerUrl: 'https://k:6443', credential: 'tok' }
const target = { id: 'c1', kind: 'Application', namespace: 'argocd', name: 'guestbook' }
const post = async (body: Record<string, string>, params: Record<string, string> = target) =>
  callRoute((await import('./[kind]/[namespace]/[name]/route')).POST, { method: 'POST', body, params })

beforeEach(() => {
  permMock.mockReset().mockResolvedValue(null)
  tenantMock.mockReset().mockResolvedValue({ ok: true, tenantId: 't1' })
  getWithCredMock.mockReset().mockResolvedValue({ row: { id: 'c1', name: 'prod', credentialVersion: 3 }, credential: cred })
  listMock.mockReset().mockResolvedValue({ ok: true, value: { argocd: true, flux: false, rows: [{ name: 'guestbook' }], truncated: false, failed: [] } })
  getMock.mockReset().mockResolvedValue({ ok: true, value: { row: { name: 'guestbook' }, conditions: [], resources: [], history: [] } })
  actionMock.mockReset().mockResolvedValue({ ok: true, value: {} })
  auditMock.mockReset().mockResolvedValue('a1')
})

describe('GET gitops list and object', () => {
  it('lists with k8s.view on the tenant cluster', async () => {
    const res = await callRoute((await import('./route')).GET, { params: { id: 'c1' } })
    expect(res.status).toBe(200)
    expect(((await readJson(res)) as { rows: unknown }).rows).toEqual([{ name: 'guestbook' }])
    expect(permMock).toHaveBeenCalledWith('k8s.view')
    expect(listMock).toHaveBeenCalledWith({ clusterId: 'c1', credentialVersion: 3 })
  })
  it('answers a cluster read failure and a cluster of another tenant', async () => {
    listMock.mockResolvedValue({ ok: false, errorCode: 'forbidden' })
    expect((await callRoute((await import('./route')).GET, { params: { id: 'c1' } })).status).toBe(403)
    getWithCredMock.mockResolvedValue(null)
    expect((await callRoute((await import('./route')).GET, { params: { id: 'c1' } })).status).toBe(404)
  })
  it('reads one object, after checking the path', async () => {
    const route = await import('./[kind]/[namespace]/[name]/route')
    const res = await callRoute(route.GET, { params: target })
    expect(res.status).toBe(200)
    expect(getMock).toHaveBeenCalledWith({ clusterId: 'c1', credentialVersion: 3 }, 'Application', 'argocd', 'guestbook')
    expect((await callRoute(route.GET, { params: { ...target, kind: 'Secret' } })).status).toBe(400)
    expect((await callRoute(route.GET, { params: { ...target, namespace: 'Bad_NS' } })).status).toBe(400)
    getMock.mockResolvedValue({ ok: false, errorCode: 'not_found' })
    expect((await callRoute(route.GET, { params: target })).status).toBe(404)
  })
  it('stops at the permission', async () => {
    permMock.mockResolvedValue(new Response(null, { status: 403 }))
    expect((await callRoute((await import('./route')).GET, { params: { id: 'c1' } })).status).toBe(403)
    expect(listMock).not.toHaveBeenCalled()
  })
})

describe('POST gitops action', () => {
  it('runs the action with k8s.manage and audits it', async () => {
    actionMock.mockResolvedValue({ ok: true, value: { requestedAt: '2026-11-29T20:00:00.000Z' } })
    const res = await post({ action: 'sync' })
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ requestedAt: '2026-11-29T20:00:00.000Z' })
    expect(permMock).toHaveBeenCalledWith('k8s.manage')
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({
      action: 'update', resourceType: 'kubernetesGitOps', resourceId: 'c1/argocd/Application/guestbook', status: 'success',
      details: { cluster: 'prod', kind: 'Application', namespace: 'argocd', operation: 'sync' },
    }))
  })
  it('refuses an unknown action or target before touching the cluster', async () => {
    expect((await post({ action: 'delete' })).status).toBe(400)
    expect((await post({ action: 'sync' }, { ...target, name: '../x' })).status).toBe(400)
    expect(actionMock).not.toHaveBeenCalled()
    expect(auditMock).not.toHaveBeenCalled()
  })
  it('answers 409 for a refused or conflicting action, audited as a failure', async () => {
    for (const code of ['busy', 'not_allowed', 'conflict']) {
      actionMock.mockResolvedValueOnce({ ok: false, errorCode: code })
      const res = await post({ action: 'sync' })
      expect(res.status).toBe(409)
      expect(await readJson(res)).toEqual({ error: code })
    }
    expect(auditMock).toHaveBeenCalledTimes(3)
    expect(auditMock).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'failure' }))
  })
  it('does not audit an object that does not exist, and maps cluster failures', async () => {
    actionMock.mockResolvedValueOnce({ ok: false, errorCode: 'not_found' })
    expect((await post({ action: 'sync' })).status).toBe(404)
    expect(auditMock).not.toHaveBeenCalled()
    actionMock.mockResolvedValueOnce({ ok: false, errorCode: 'forbidden' })
    expect((await post({ action: 'sync' })).status).toBe(403)
    actionMock.mockResolvedValueOnce({ ok: false, errorCode: 'unreachable' })
    expect((await post({ action: 'sync' })).status).toBe(502)
  })
  it('stops at k8s.manage', async () => {
    permMock.mockResolvedValue(new Response(null, { status: 403 }))
    expect((await post({ action: 'sync' })).status).toBe(403)
    expect(actionMock).not.toHaveBeenCalled()
  })
})
