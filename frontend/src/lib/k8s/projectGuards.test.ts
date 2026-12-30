import { beforeEach, describe, expect, it, vi } from 'vitest'

const clusterPerm = vi.fn()
const nsScope = vi.fn()
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sClusterPermission: (...a: unknown[]) => clusterPerm(...a) }))
vi.mock('@/lib/k8s/namespaceScope', () => ({
  requireK8sNamespaceScope: (...a: unknown[]) => nsScope(...a),
  namespaceInScope: (s: any, ns: string) => s.all || s.namespaces.has(ns),
}))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: async () => ({ ok: true, tenantId: 't1' }) }))
vi.mock('@/lib/k8s/repository', () => ({ getClusterWithCredential: async () => ({ row: { id: 'cl-a', name: 'prod', credentialVersion: 1 }, credential: { apiServerUrl: 'https://10.0.0.1:6443', credentialType: 'token', credential: 't' } }) }))
vi.mock('@/lib/k8s/podAccess/settings', () => ({ isPodAccessEnabled: async () => true }))

import { requireK8sViewCluster } from './requireK8sViewCluster'
import { requireHelmCluster, requireHelmRelease } from './helm/routeAccess'
import { requirePodAccess } from './podAccess/gate'

const member = { all: false, namespaces: new Set(['web-prod']), projects: [{ id: 'p1', name: 'web' }] }
const denied = new Response(null, { status: 403 })

beforeEach(() => {
  clusterPerm.mockReset().mockResolvedValue(denied)
  nsScope.mockReset().mockResolvedValue({ scope: member })
})

describe('the shared guards and a project member', () => {
  it('stay closed to it unless the route asks for projects', async () => {
    expect((await requireK8sViewCluster('cl-a')).ok).toBe(false)
    expect((await requireHelmCluster('cl-a', 'k8s.view')).ok).toBe(false)
    expect(nsScope).not.toHaveBeenCalled()
  })

  it('give the route its scope when it asks for projects', async () => {
    const view = await requireK8sViewCluster('cl-a', { projects: true })
    expect(view.ok && view.scope).toBe(member)
    expect(nsScope).toHaveBeenLastCalledWith('k8s.view', 'cl-a')
    const helm = await requireHelmCluster('cl-a', 'k8s.view', { projects: true })
    expect(helm.ok && helm.scope).toBe(member)
  })

  it('read a release in its namespaces only, and only read', async () => {
    expect((await requireHelmRelease('cl-a', 'web-prod')).ok).toBe(true)
    expect(nsScope).toHaveBeenLastCalledWith('k8s.view', 'cl-a')
    const other = await requireHelmRelease('cl-a', 'kube-system')
    expect(other.ok).toBe(false)
    expect(other.response?.status).toBe(403)
    nsScope.mockResolvedValue({ response: denied })
    expect((await requireHelmRelease('cl-a', 'web-prod')).response).toBe(denied)
  })

  it('open a pod terminal in its namespaces only', async () => {
    expect((await requirePodAccess('cl-a', 'web-prod')).ok).toBe(true)
    expect(nsScope).toHaveBeenLastCalledWith('k8s.exec', 'cl-a')
    const other = await requirePodAccess('cl-a', 'kube-system')
    expect(other.ok).toBe(false)
    expect(other.response?.status).toBe(403)
  })
})
