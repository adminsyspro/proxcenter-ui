import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const permissionMock = vi.fn()
const tenantMock = vi.fn()
const getMock = vi.fn()
const saveMock = vi.fn()
const auditMock = vi.fn()

vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sPermission: (...a: any[]) => permissionMock(...a), requireK8sClusterPermission: (p: unknown) => permissionMock(p), requireK8sTenantPermission: (...a: any[]) => permissionMock(...a), requireK8sSharedPermission: (...a: any[]) => permissionMock(...a), k8sClusterPerimeter: async () => ({ all: true }), inPerimeter: () => true }))
vi.mock('@/lib/tenant', () => ({ DEFAULT_TENANT_ID: 'default', getCurrentTenantId: (...a: any[]) => tenantMock(...a) }))
vi.mock('@/lib/k8s/storedEvents', () => ({ getEventSettings: (...a: any[]) => getMock(...a), saveEventSettings: (...a: any[]) => saveMock(...a) }))
vi.mock('@/lib/audit', () => ({ audit: (...a: any[]) => auditMock(...a) }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_o: unknown, h: any) => h }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { ADMIN_SETTINGS: 'admin.settings', ADMIN_SETTINGS_VIEW: 'admin.settings.view' } }))

beforeEach(() => {
  permissionMock.mockReset().mockResolvedValue(null)
  tenantMock.mockReset().mockResolvedValue('default')
  getMock.mockReset().mockResolvedValue({ ok: true, value: { retentionDays: 14 } })
  saveMock.mockReset().mockResolvedValue({ ok: true, value: { retentionDays: 30 } })
  auditMock.mockReset()
})

const get = async () => callRoute((await import('./route')).GET, {})
const put = async (body: Record<string, number>) => callRoute((await import('./route')).PUT, { method: 'PUT', body })

describe('k8s event history settings', () => {
  it('reads the retention with admin.settings.view', async () => {
    const res = await get()
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ retentionDays: 14 })
    expect(permissionMock).toHaveBeenCalledWith('admin.settings.view')
  })

  it('saves a retention within 1 and 90 days with admin.settings, and audits it', async () => {
    const res = await put({ retentionDays: 30 })
    expect(res.status).toBe(200)
    expect(saveMock).toHaveBeenCalledWith(30)
    expect(permissionMock).toHaveBeenCalledWith('admin.settings')
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'update', resourceId: 'events', status: 'success', details: { from: 14, to: 30 } }))
    for (const bad of [{ retentionDays: 0 }, { retentionDays: 91 }, { retentionDays: 1.5 }, {}] as Record<string, number>[]) {
      expect((await put(bad)).status).toBe(400)
    }
  })

  it('is the provider tenant setting only, and says when the orchestrator does not answer', async () => {
    tenantMock.mockResolvedValue('t2')
    expect((await get()).status).toBe(404)
    tenantMock.mockResolvedValue('default')
    getMock.mockResolvedValue({ ok: false })
    expect((await get()).status).toBe(502)
    saveMock.mockResolvedValue({ ok: false })
    expect((await put({ retentionDays: 30 })).status).toBe(502)
  })
})
