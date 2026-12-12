import { beforeEach, describe, expect, it, vi } from 'vitest'

const clusterPerm = vi.fn()
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sClusterPermission: (...a: unknown[]) => clusterPerm(...a) }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: async () => ({ ok: true, tenantId: 't1' }) }))
vi.mock('@/lib/k8s/repository', () => ({ getClusterWithCredential: async () => ({ row: { id: 'cl-a', name: 'prod', credentialVersion: 1 }, credential: { apiServerUrl: 'https://10.0.0.1:6443', credentialType: 'token', credential: 't' } }) }))
vi.mock('@/lib/k8s/podAccess/settings', () => ({ isPodAccessEnabled: async () => true }))

import { requireK8sViewCluster } from './requireK8sViewCluster'
import { requireHelmCluster } from './helm/routeAccess'
import { requirePodAccess } from './podAccess/gate'

beforeEach(() => { clusterPerm.mockReset().mockResolvedValue(null) })

describe('the shared guards of the cluster routes', () => {
  it('check the permission on the cluster of the route', async () => {
    expect((await requireK8sViewCluster('cl-a')).ok).toBe(true)
    expect(clusterPerm).toHaveBeenLastCalledWith('k8s.view', 'cl-a')
    expect((await requireHelmCluster('cl-a', 'k8s.manage')).ok).toBe(true)
    expect(clusterPerm).toHaveBeenLastCalledWith('k8s.manage', 'cl-a')
    expect((await requirePodAccess('cl-a', 'shop')).ok).toBe(true)
    expect(clusterPerm).toHaveBeenLastCalledWith('k8s.exec', 'cl-a')
  })

  it('stop at the refusal of the cluster check', async () => {
    clusterPerm.mockResolvedValue(new Response(null, { status: 403 }))
    for (const r of [await requireK8sViewCluster('cl-b'), await requireHelmCluster('cl-b', 'k8s.view'), await requirePodAccess('cl-b', 'shop')]) {
      expect(r.ok).toBe(false)
      expect(r.response?.status).toBe(403)
    }
  })
})
