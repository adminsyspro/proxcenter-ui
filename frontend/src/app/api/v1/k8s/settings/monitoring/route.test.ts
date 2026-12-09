import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const permissionMock = vi.fn()
const tenantMock = vi.fn()
const getMock = vi.fn()
const saveMock = vi.fn()
const auditMock = vi.fn()

vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sPermission: (...a: unknown[]) => permissionMock(...a), requireK8sClusterPermission: (p: unknown) => permissionMock(p), requireK8sTenantPermission: (...a: unknown[]) => permissionMock(...a), requireK8sSharedPermission: (...a: unknown[]) => permissionMock(...a), k8sClusterPerimeter: async () => ({ all: true }), inPerimeter: () => true }))
vi.mock('@/lib/tenant', () => ({ DEFAULT_TENANT_ID: 'default', getCurrentTenantId: (...a: unknown[]) => tenantMock(...a) }))
vi.mock('@/lib/k8s/fleet', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/k8s/fleet')>()),
  getMonitoringSettings: (...a: unknown[]) => getMock(...a),
  saveMonitoringSettings: (...a: unknown[]) => saveMock(...a),
}))
vi.mock('@/lib/audit', () => ({ audit: (...a: unknown[]) => auditMock(...a) }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_o: unknown, h: unknown) => h }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { ADMIN_SETTINGS: 'admin.settings', ADMIN_SETTINGS_VIEW: 'admin.settings.view' } }))

const SETTINGS = { enabled: true, intervalMinutes: 2, alertsEnabled: true, minSeverity: 'warning', waitMinutes: 10, certWarnDays: 30, certCritDays: 7 }

beforeEach(() => {
  permissionMock.mockReset().mockResolvedValue(null)
  tenantMock.mockReset().mockResolvedValue('default')
  getMock.mockReset().mockResolvedValue({ ok: true, value: SETTINGS })
  saveMock.mockReset().mockImplementation(async (s: unknown) => ({ ok: true, value: s }))
  auditMock.mockReset()
})

const get = async () => callRoute((await import('./route')).GET, {})
const put = async (body: Record<string, unknown>) => callRoute((await import('./route')).PUT, { method: 'PUT', body })

describe('k8s monitoring settings', () => {
  it('reads the settings with admin.settings.view', async () => {
    const res = await get()
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual(SETTINGS)
    expect(permissionMock).toHaveBeenCalledWith('admin.settings.view')
  })

  it('saves settings within bounds with admin.settings, and audits the change', async () => {
    const res = await put({ ...SETTINGS, intervalMinutes: 5 })
    expect(res.status).toBe(200)
    expect(saveMock).toHaveBeenCalledWith({ ...SETTINGS, intervalMinutes: 5 })
    expect(permissionMock).toHaveBeenCalledWith('admin.settings')
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ resourceType: 'kubernetesSettings', resourceId: 'monitoring', status: 'success' }))
  })

  it.each([
    ['interval 0', { intervalMinutes: 0 }], ['interval 16', { intervalMinutes: 16 }], ['severity info', { minSeverity: 'info' }],
    ['wait 1', { waitMinutes: 1 }], ['wait 121', { waitMinutes: 121 }], ['warn not above crit', { certWarnDays: 7, certCritDays: 7 }],
    ['crit 0', { certCritDays: 0 }], ['warn 181', { certWarnDays: 181 }], ['enabled not boolean', { enabled: 'yes' }],
  ])('refuses %s without asking the orchestrator', async (_n, change) => {
    expect((await put({ ...SETTINGS, ...change })).status).toBe(400)
    expect(saveMock).not.toHaveBeenCalled()
  })

  it('is unknown to another tenant', async () => {
    tenantMock.mockResolvedValue('t2')
    expect((await get()).status).toBe(404)
    expect((await put(SETTINGS)).status).toBe(404)
  })

  it('answers 502 when the orchestrator cannot be read', async () => {
    getMock.mockResolvedValue({ ok: false })
    expect((await get()).status).toBe(502)
  })
})
