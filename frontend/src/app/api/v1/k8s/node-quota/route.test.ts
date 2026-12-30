import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const requireK8sPermissionMock = vi.fn()
const figuresMock = vi.fn()
const providerMock = vi.fn()

vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sPermission: (...a: any[]) => requireK8sPermissionMock(...a) }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view', ADMIN_SETTINGS: 'admin.settings' }, checkPermission: async () => null }))
vi.mock('@/lib/tenant', () => ({ requireProviderTenant: (...a: any[]) => providerMock(...a) }))
vi.mock('@/lib/k8s/license/nodeUsage', () => ({ k8sNodeQuotaFigures: (...a: any[]) => figuresMock(...a) }))

beforeEach(() => {
  requireK8sPermissionMock.mockReset().mockResolvedValue(null)
  figuresMock.mockReset().mockResolvedValue({ licensed: 50, used: 42 })
  providerMock.mockReset().mockResolvedValue(null)
})

describe('GET /api/v1/k8s/node-quota', () => {
  it('is gated like every Kubernetes read (option and k8s.view)', async () => {
    requireK8sPermissionMock.mockResolvedValue(new Response('no', { status: 403 }))
    const { GET } = await import('./route')
    expect((await callRoute(GET)).status).toBe(403)
    expect(requireK8sPermissionMock).toHaveBeenCalledWith('k8s.view')
    expect(figuresMock).not.toHaveBeenCalled()
  })
  it('answers the quantity and the nodes in use to the provider side', async () => {
    const { GET } = await import('./route')
    const res = await callRoute(GET)
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ licensed: 50, used: 42 })
  })
  it('answers a tenant only whether the licence is full, no figures', async () => {
    providerMock.mockResolvedValue(new Response('no', { status: 403 }))
    const { GET } = await import('./route')
    expect(await readJson(await callRoute(GET))).toEqual({ full: false })
    figuresMock.mockResolvedValue({ licensed: 50, used: 50 })
    expect(await readJson(await callRoute(GET))).toEqual({ full: true })
  })
  it('answers 503 when the nodes in use cannot be counted', async () => {
    figuresMock.mockRejectedValue(new Error('db down'))
    const { GET } = await import('./route')
    const res = await callRoute(GET)
    expect(res.status).toBe(503)
    expect(await readJson(res)).toEqual({ error: 'k8s_node_count_unavailable' })
  })
})
