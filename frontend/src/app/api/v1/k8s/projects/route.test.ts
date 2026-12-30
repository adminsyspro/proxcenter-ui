import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ perm: vi.fn(), tenant: vi.fn(), perimeter: vi.fn(), list: vi.fn() }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view' } }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({
  requireK8sPermission: (...a: unknown[]) => m.perm(...a),
  k8sClusterPerimeter: (...a: unknown[]) => m.perimeter(...a),
  inPerimeter: (p: any, id: string) => p.all || p.clusters.has(id),
}))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: () => m.tenant() }))
vi.mock('@/lib/k8s/projects/repository', () => ({ listTenantProjects: (...a: unknown[]) => m.list(...a) }))

import { GET } from './route'

beforeEach(() => {
  m.perm.mockReset().mockResolvedValue(null)
  m.tenant.mockReset().mockResolvedValue({ ok: true, tenantId: 't1' })
  m.perimeter.mockReset().mockResolvedValue({ all: false, clusters: new Set(['c1']) })
  m.list.mockReset().mockResolvedValue([
    { id: 'p1', name: 'web', clusterId: 'c1', clusterName: 'prod', namespaces: 1 },
    { id: 'p2', name: 'api', clusterId: 'c2', clusterName: 'lab', namespaces: 0 },
  ])
})

describe('GET the projects of the tenant', () => {
  it('keeps the projects of the clusters the caller views whole', async () => {
    const res = await GET()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ projects: [{ id: 'p1', name: 'web', clusterId: 'c1', clusterName: 'prod', namespaces: 1 }] })
    // Never the clusters of its own projects: a project member does not hand projects out.
    expect(m.perimeter).toHaveBeenCalledWith('k8s.view')
  })

  it('stops at a refusal', async () => {
    const denied = new Response(null, { status: 403 })
    m.perm.mockResolvedValue(denied)
    expect(await GET()).toBe(denied)
    m.perm.mockResolvedValue(null)
    m.perimeter.mockResolvedValue({ response: denied })
    expect(await GET()).toBe(denied)
  })
})
