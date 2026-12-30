import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const m = vi.hoisted(() => ({ perm: vi.fn(), tenant: vi.fn(), cluster: vi.fn(), read: vi.fn() }))

vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sPermission: (...a: any[]) => m.perm(...a), requireK8sClusterPermission: (p: unknown) => m.perm(p), requireK8sTenantPermission: (...a: any[]) => m.perm(...a), requireK8sSharedPermission: (...a: any[]) => m.perm(...a), k8sClusterPerimeter: async () => ({ all: true }), inPerimeter: () => true }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view', K8S_MANAGE: 'k8s.manage' } }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: (...a: any[]) => m.tenant(...a) }))
vi.mock('@/lib/k8s/repository', () => ({ getClusterWithCredential: (...a: any[]) => m.cluster(...a) }))
vi.mock('@/lib/k8s/orchestrator', () => ({ credToInput: (a: any) => ({ clusterId: a.clusterId }) }))
vi.mock('@/lib/k8s/helm/releaseProgress', () => ({ readReleaseProgress: (...a: any[]) => m.read(...a) }))

import { GET } from './route'

const target = { id: 'c1', namespace: 'default', name: 'uptime-kuma' }
const VIEW = {
  pods: [{ name: 'uptime-kuma-6f9c-x', phase: 'Pending', ready: 0, total: 1, reason: 'ContainerCreating' }],
  volumes: [{ name: 'uptime-kuma', size: '4Gi', storageClass: 'ceph', phase: 'Bound' }],
  events: [],
}

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.perm.mockResolvedValue(null)
  m.tenant.mockResolvedValue({ ok: true, tenantId: 't1' })
  m.cluster.mockResolvedValue({ row: { id: 'c1', name: 'prod', credentialVersion: 1 }, credential: {} })
  m.read.mockResolvedValue(VIEW)
})

describe('GET helm release progress', () => {
  it('the pods, volumes and events of the release, with k8s.view', async () => {
    const res = await callRoute(GET, { params: target })
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual(VIEW)
    expect(m.perm).toHaveBeenCalledWith('k8s.view')
    expect(m.read).toHaveBeenCalledWith({ clusterId: 'c1' }, 'default', 'uptime-kuma')
  })

  it('a release not written yet: empty lists, not an error', async () => {
    m.read.mockResolvedValueOnce({ pods: [], volumes: [], events: [] })
    const res = await callRoute(GET, { params: target })
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ pods: [], volumes: [], events: [] })
  })

  it('a cluster that cannot be read: 502 unreachable, nothing of the error', async () => {
    m.read.mockRejectedValueOnce(new Error('connect ECONNREFUSED 10.42.0.85:6443'))
    const res = await callRoute(GET, { params: target })
    expect(res.status).toBe(502)
    expect(await readJson(res)).toEqual({ error: 'unreachable' })
  })

  it('a bad name: 400 before anything; no right: 403', async () => {
    expect((await callRoute(GET, { params: { ...target, name: 'Bad_Name' } })).status).toBe(400)
    m.perm.mockResolvedValueOnce(new Response('no', { status: 403 }))
    expect((await callRoute(GET, { params: target })).status).toBe(403)
    expect(m.read).not.toHaveBeenCalled()
  })
})
