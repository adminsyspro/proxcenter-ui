import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const permMock = vi.fn()
const getWithCredMock = vi.fn()
const certMock = vi.fn()

vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sPermission: (...a: any[]) => permMock(...a), requireK8sClusterPermission: (p: unknown) => permMock(p), requireK8sTenantPermission: (...a: any[]) => permMock(...a), requireK8sSharedPermission: (...a: any[]) => permMock(...a), k8sClusterPerimeter: async () => ({ all: true }), inPerimeter: () => true }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view', K8S_MANAGE: 'k8s.manage' } }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: async () => ({ ok: true, tenantId: 't1' }) }))
vi.mock('@/lib/k8s/repository', () => ({ getClusterWithCredential: (...a: any[]) => getWithCredMock(...a) }))
vi.mock('@/lib/k8s/orchestrator', () => ({ credToInput: (a: any) => ({ clusterId: a.clusterId, credentialVersion: a.credentialVersion }) }))
vi.mock('@/lib/k8s/server/certificates', () => ({ readClusterCertificates: (...a: any[]) => certMock(...a) }))

const BODY = { certificates: [{ id: 'ca', subject: 'CN=k3s-server-ca', notAfter: '2036-01-01T00:00:00.000Z' }], apiServerError: 'unreachable' }

beforeEach(() => {
  permMock.mockReset().mockResolvedValue(null)
  getWithCredMock.mockReset().mockResolvedValue({ row: { id: 'c1', name: 'prod', credentialVersion: 3 }, credential: {} })
  certMock.mockReset().mockResolvedValue(BODY)
})

describe('GET certificates', () => {
  it('gives the expiry of the cluster certificates, with k8s.view', async () => {
    const res = await callRoute((await import('./route')).GET, { params: { id: 'c1' } })
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual(BODY)
    expect(permMock).toHaveBeenCalledWith('k8s.view')
    expect(certMock).toHaveBeenCalledWith({ clusterId: 'c1', credentialVersion: 3 })
  })

  it('stops at the permission, before any handshake', async () => {
    permMock.mockResolvedValue(new Response(null, { status: 403 }))
    expect((await callRoute((await import('./route')).GET, { params: { id: 'c1' } })).status).toBe(403)
    expect(certMock).not.toHaveBeenCalled()
  })

  it('answers 404 for a cluster of another tenant', async () => {
    getWithCredMock.mockResolvedValue(null)
    expect((await callRoute((await import('./route')).GET, { params: { id: 'c1' } })).status).toBe(404)
    expect(certMock).not.toHaveBeenCalled()
  })
})
