import { describe, it, expect, vi, beforeEach } from 'vitest'

const permMock = vi.fn()
const enabledMock = vi.fn()
const tenantMock = vi.fn()
const getWithCredMock = vi.fn()
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_EXEC: 'k8s.exec' } }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sPermission: (...a: any[]) => permMock(...a), requireK8sClusterPermission: (p: unknown) => permMock(p), requireK8sTenantPermission: (...a: any[]) => permMock(...a), requireK8sSharedPermission: (...a: any[]) => permMock(...a), k8sClusterPerimeter: async () => ({ all: true }), inPerimeter: () => true }))
vi.mock('./settings', () => ({ isPodAccessEnabled: () => enabledMock() }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: () => tenantMock() }))
vi.mock('@/lib/k8s/repository', () => ({ getClusterWithCredential: (...a: any[]) => getWithCredMock(...a) }))
vi.mock('@/lib/k8s/orchestrator', () => ({ credToInput: (a: any) => ({ clusterId: a.clusterId }) }))

import { requirePodAccess } from './gate'

beforeEach(() => {
  permMock.mockReset().mockResolvedValue(null)
  enabledMock.mockReset().mockResolvedValue(true)
  tenantMock.mockReset().mockResolvedValue({ ok: true, tenantId: 't1' })
  getWithCredMock.mockReset().mockResolvedValue({ row: { name: 'lab', credentialVersion: 2 }, credential: { credential: 'x' } })
})

describe('requirePodAccess', () => {
  it('needs k8s.exec, the switch on, the tenant and its cluster', async () => {
    const ok = await requirePodAccess('c1', 'default')
    expect(ok).toMatchObject({ ok: true, tenantId: 't1', clusterId: 'c1', clusterName: 'lab', input: { clusterId: 'c1' } })
    expect(permMock).toHaveBeenCalledWith('k8s.exec')
    permMock.mockResolvedValueOnce(new Response('no', { status: 403 }))
    expect((await requirePodAccess('c1', 'default')).ok).toBe(false)
    enabledMock.mockResolvedValueOnce(false)
    const off = await requirePodAccess('c1', 'default')
    expect(!off.ok && off.response.status).toBe(403)
    expect(!off.ok && (await off.response.json())).toEqual({ error: 'pod_access_disabled' })
    tenantMock.mockResolvedValueOnce({ ok: false, response: new Response('x', { status: 400 }) })
    expect((await requirePodAccess('c1', 'default')).ok).toBe(false)
    getWithCredMock.mockResolvedValueOnce(null)
    const gone = await requirePodAccess('c1', 'default')
    expect(!gone.ok && gone.response.status).toBe(404)
  })
})
