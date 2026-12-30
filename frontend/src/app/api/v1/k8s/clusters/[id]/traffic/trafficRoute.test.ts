import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const permMock = vi.fn()
const getWithCredMock = vi.fn()
const trafficMock = vi.fn()

vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sPermission: (...a: any[]) => permMock(...a), requireK8sClusterPermission: (p: unknown) => permMock(p), requireK8sTenantPermission: (...a: any[]) => permMock(...a), requireK8sSharedPermission: (...a: any[]) => permMock(...a), k8sClusterPerimeter: async () => ({ all: true }), inPerimeter: () => true }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view', K8S_MANAGE: 'k8s.manage' } }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: async () => ({ ok: true, tenantId: 't1' }) }))
vi.mock('@/lib/k8s/repository', () => ({ getClusterWithCredential: (...a: any[]) => getWithCredMock(...a) }))
vi.mock('@/lib/k8s/orchestrator', () => ({ credToInput: (a: any) => ({ clusterId: a.clusterId, credentialVersion: a.credentialVersion }) }))
vi.mock('@/lib/k8s/server/traffic', () => ({ getTraffic: (...a: any[]) => trafficMock(...a) }))

beforeEach(() => {
  permMock.mockReset().mockResolvedValue(null)
  getWithCredMock.mockReset().mockResolvedValue({ row: { id: 'c1', name: 'prod', credentialVersion: 3 }, credential: {} })
  trafficMock.mockReset().mockResolvedValue({ ok: true, value: { source: 'hubble', flows: 2, nodes: [], edges: [] } })
})

describe('GET traffic', () => {
  it('reads the whole cluster or one namespace, with k8s.view', async () => {
    const route = await import('./route')
    const res = await callRoute(route.GET, { params: { id: 'c1' } })
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ source: 'hubble', flows: 2, nodes: [], edges: [] })
    expect(trafficMock).toHaveBeenCalledWith({ clusterId: 'c1', credentialVersion: 3 }, undefined, '15m')
    expect(permMock).toHaveBeenCalledWith('k8s.view')
    await callRoute(route.GET, { params: { id: 'c1' }, searchParams: { namespace: 'pxc-shop', window: '24h' } })
    expect(trafficMock).toHaveBeenLastCalledWith(expect.anything(), 'pxc-shop', '24h')
  })
  it('refuses an invalid namespace or window before reading anything', async () => {
    const res = await callRoute((await import('./route')).GET, { params: { id: 'c1' }, searchParams: { namespace: 'Bad_NS' } })
    expect(res.status).toBe(400)
    expect((await callRoute((await import('./route')).GET, { params: { id: 'c1' }, searchParams: { window: '7d' } })).status).toBe(400)
    expect(permMock).not.toHaveBeenCalled()
  })
  it('answers 404 without Hubble Relay, 502 when the relay fails, and stops at the permission', async () => {
    const route = await import('./route')
    trafficMock.mockResolvedValue({ ok: false, errorCode: 'not_found' })
    expect((await callRoute(route.GET, { params: { id: 'c1' } })).status).toBe(404)
    trafficMock.mockResolvedValue({ ok: false, errorCode: 'relay' })
    const relay = await callRoute(route.GET, { params: { id: 'c1' } })
    expect(relay.status).toBe(502)
    expect(await readJson(relay)).toEqual({ error: 'relay' })
    permMock.mockResolvedValue(new Response(null, { status: 403 }))
    expect((await callRoute(route.GET, { params: { id: 'c1' } })).status).toBe(403)
  })
})
