import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const permMock = vi.fn()
const getWithCredMock = vi.fn()
const listMock = vi.fn()
const resolveMock = vi.fn()

vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sPermission: (...a: any[]) => permMock(...a), requireK8sClusterPermission: (p: unknown) => permMock(p), requireK8sTenantPermission: (...a: any[]) => permMock(...a), requireK8sSharedPermission: (...a: any[]) => permMock(...a), k8sClusterPerimeter: async () => ({ all: true }), inPerimeter: () => true }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view', K8S_MANAGE: 'k8s.manage' } }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: async () => ({ ok: true, tenantId: 't1' }) }))
vi.mock('@/lib/k8s/repository', () => ({ getClusterWithCredential: (...a: any[]) => getWithCredMock(...a) }))
vi.mock('@/lib/k8s/orchestrator', () => ({ credToInput: (a: any) => ({ clusterId: a.clusterId, credentialVersion: a.credentialVersion }) }))
vi.mock('@/lib/k8s/server/resources', () => ({ listResources: (...a: any[]) => listMock(...a) }))
vi.mock('@/lib/k8s/server/nodeVms', () => ({ resolveNodeVms: (...a: any[]) => resolveMock(...a) }))

beforeEach(() => {
  permMock.mockReset().mockResolvedValue(null)
  getWithCredMock.mockReset().mockResolvedValue({ row: { id: 'c1', name: 'prod', credentialVersion: 3 }, credential: {} })
  listMock.mockReset().mockResolvedValue({ ok: true, value: { items: [{ name: 'cp-1' }, { name: 'w-1' }], truncated: false } })
  resolveMock.mockReset().mockResolvedValue({ nodes: [{ node: 'cp-1', link: 'name', vmid: 101 }, { node: 'w-1', link: 'none', reason: 'no_match' }] })
})

describe('GET node-vms', () => {
  it('links the cluster nodes to their VMs, with k8s.view', async () => {
    const res = await callRoute((await import('./route')).GET, { params: { id: 'c1' } })
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ nodes: [{ node: 'cp-1', link: 'name', vmid: 101 }, { node: 'w-1', link: 'none', reason: 'no_match' }] })
    expect(permMock).toHaveBeenCalledWith('k8s.view')
    expect(listMock).toHaveBeenCalledWith({ clusterId: 'c1', credentialVersion: 3 }, 'node')
    expect(resolveMock).toHaveBeenCalledWith('t1', 'c1', ['cp-1', 'w-1'])
  })

  it('stops at the permission, before the cluster and Proxmox', async () => {
    permMock.mockResolvedValue(new Response(null, { status: 403 }))
    expect((await callRoute((await import('./route')).GET, { params: { id: 'c1' } })).status).toBe(403)
    expect(listMock).not.toHaveBeenCalled()
    expect(resolveMock).not.toHaveBeenCalled()
  })

  it('answers 404 for a cluster of another tenant', async () => {
    getWithCredMock.mockResolvedValue(null)
    expect((await callRoute((await import('./route')).GET, { params: { id: 'c1' } })).status).toBe(404)
    expect(resolveMock).not.toHaveBeenCalled()
  })

  it('answers 502 when the cluster cannot be read', async () => {
    listMock.mockResolvedValue({ ok: false, errorCode: 'unreachable' })
    expect((await callRoute((await import('./route')).GET, { params: { id: 'c1' } })).status).toBe(502)
    expect(resolveMock).not.toHaveBeenCalled()
  })
})
