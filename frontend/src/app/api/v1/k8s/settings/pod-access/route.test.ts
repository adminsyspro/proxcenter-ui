import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const permMock = vi.fn()
const tenantMock = vi.fn()
const enabledMock = vi.fn()
const setMock = vi.fn()
const auditMock = vi.fn()
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { ADMIN_SETTINGS: 'admin.settings', ADMIN_SETTINGS_VIEW: 'admin.settings.view' } }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sPermission: (...a: any[]) => permMock(...a), requireK8sClusterPermission: (p: unknown) => permMock(p), requireK8sTenantPermission: (...a: any[]) => permMock(...a), requireK8sSharedPermission: (...a: any[]) => permMock(...a), k8sClusterPerimeter: async () => ({ all: true }), inPerimeter: () => true }))
vi.mock('@/lib/tenant', () => ({ DEFAULT_TENANT_ID: 'default', getCurrentTenantId: () => tenantMock() }))
vi.mock('@/lib/k8s/podAccess/settings', () => ({ isPodAccessEnabled: () => enabledMock(), setPodAccessEnabled: (...a: any[]) => setMock(...a) }))
vi.mock('@/lib/audit', () => ({ audit: (...a: any[]) => auditMock(...a) }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_s: unknown, h: any) => h }))

beforeEach(() => {
  permMock.mockReset().mockResolvedValue(null)
  tenantMock.mockReset().mockResolvedValue('default')
  enabledMock.mockReset().mockResolvedValue(true)
  setMock.mockReset()
  auditMock.mockReset()
})

describe('pod access setting', () => {
  it('reads with admin.settings.view, writes with admin.settings, audited', async () => {
    const { GET, PUT } = await import('./route')
    expect(await readJson(await callRoute(GET, {}))).toEqual({ enabled: true })
    expect(permMock).toHaveBeenLastCalledWith('admin.settings.view')
    const res = await callRoute(PUT, { body: { enabled: false } })
    expect(await readJson(res)).toEqual({ enabled: false })
    expect(permMock).toHaveBeenLastCalledWith('admin.settings')
    expect(setMock).toHaveBeenCalledWith(false)
    expect(auditMock.mock.calls[0][0]).toMatchObject({ resourceId: 'podAccess', details: { from: true, to: false } })
  })
  it('provider tenant only, a boolean only', async () => {
    const { GET, PUT } = await import('./route')
    tenantMock.mockResolvedValueOnce('t2')
    expect((await callRoute(GET, {})).status).toBe(404)
    expect((await callRoute(PUT, { body: { enabled: 'yes' } })).status).toBe(400)
    permMock.mockResolvedValueOnce(new Response('no', { status: 403 }))
    expect((await callRoute(PUT, { body: { enabled: true } })).status).toBe(403)
    expect(setMock).not.toHaveBeenCalled()
  })
})
