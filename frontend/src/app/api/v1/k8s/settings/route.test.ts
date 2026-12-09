import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const permissionMock = vi.fn()
const tenantMock = vi.fn()
const getMock = vi.fn()
const saveMock = vi.fn()
const auditMock = vi.fn()

vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sPermission: (...a: any[]) => permissionMock(...a), requireK8sClusterPermission: (p: unknown) => permissionMock(p), requireK8sTenantPermission: (...a: any[]) => permissionMock(...a), requireK8sSharedPermission: (...a: any[]) => permissionMock(...a), k8sClusterPerimeter: async () => ({ all: true }), inPerimeter: () => true }))
vi.mock('@/lib/tenant', () => ({ DEFAULT_TENANT_ID: 'default', getCurrentTenantId: (...a: any[]) => tenantMock(...a) }))
vi.mock('@/lib/k8s/provisionOrchestrator', () => ({
  getProvisionSettings: (...a: any[]) => getMock(...a),
  saveProvisionSettings: (...a: any[]) => saveMock(...a),
}))
vi.mock('@/lib/audit', () => ({ audit: (...a: any[]) => auditMock(...a) }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { ADMIN_SETTINGS: 'admin.settings', ADMIN_SETTINGS_VIEW: 'admin.settings.view' } }))

const tuning = { parallelism: 2, applyTimeoutMinutes: 60, destroyTimeoutMinutes: 30 }
const settings = (s = tuning) => ({ settings: s, defaults: tuning, min: { parallelism: 1, applyTimeoutMinutes: 15, destroyTimeoutMinutes: 10 }, max: { parallelism: 5, applyTimeoutMinutes: 240, destroyTimeoutMinutes: 120 } })

beforeEach(() => {
  permissionMock.mockReset().mockResolvedValue(null)
  tenantMock.mockReset().mockResolvedValue('default')
  getMock.mockReset().mockResolvedValue({ ok: true, value: settings() })
  saveMock.mockReset().mockImplementation(async (t: any) => ({ ok: true, value: settings(t) }))
  auditMock.mockReset().mockResolvedValue('a1')
})

const get = async () => callRoute((await import('./route')).GET, {})
const put = async (body: any) => callRoute((await import('./route')).PUT, { body })

describe('GET /api/v1/k8s/settings', () => {
  it('answers the tuning, its defaults and bounds', async () => {
    const res = await get()
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual(settings())
    expect(permissionMock).toHaveBeenCalledWith('admin.settings.view')
  })
  it('is for the provider only', async () => {
    tenantMock.mockResolvedValue('t2')
    expect((await get()).status).toBe(404)
  })
  it('needs the permission', async () => {
    permissionMock.mockResolvedValue(new Response(null, { status: 403 }))
    expect((await get()).status).toBe(403)
  })
  it('passes an orchestrator failure on', async () => {
    getMock.mockResolvedValue({ ok: false, error: 'fetch failed' })
    expect(await readJson(await get())).toEqual({ error: 'unavailable' })
  })
})

describe('PUT /api/v1/k8s/settings', () => {
  it('saves and audits the change', async () => {
    const next = { parallelism: 1, applyTimeoutMinutes: 90, destroyTimeoutMinutes: 15 }
    const res = await put(next)
    expect(res.status).toBe(200)
    expect(saveMock).toHaveBeenCalledWith(next)
    expect(permissionMock).toHaveBeenCalledWith('admin.settings')
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'update', category: 'k8s', status: 'success', details: { from: tuning, to: next } }))
  })
  it('refuses a body without three whole numbers', async () => {
    expect((await put({ parallelism: 1.5, applyTimeoutMinutes: 90, destroyTimeoutMinutes: 15 })).status).toBe(400)
    expect((await put({ parallelism: 1 })).status).toBe(400)
    expect((await put('nope')).status).toBe(400)
    expect(saveMock).not.toHaveBeenCalled()
  })
  it('passes the orchestrator refusal on, and audits it', async () => {
    saveMock.mockResolvedValue({ ok: false, error: 'Orchestrator 400: {"error":"parallelism must be between 1 and 5","code":"invalid_settings"}' })
    const res = await put({ parallelism: 9, applyTimeoutMinutes: 90, destroyTimeoutMinutes: 15 })
    expect(res.status).toBe(400)
    expect(await readJson(res)).toMatchObject({ error: 'invalid_settings' })
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'failure' }))
  })
  it('is for the provider only', async () => {
    tenantMock.mockResolvedValue('t2')
    expect((await put(tuning)).status).toBe(404)
    expect(saveMock).not.toHaveBeenCalled()
  })
})
