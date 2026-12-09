import { beforeEach, describe, expect, it, vi } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const permissionMock = vi.fn()
const tenantMock = vi.fn()
const getMock = vi.fn()
const setMock = vi.fn()
const clearMock = vi.fn()
const auditMock = vi.fn()

vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sPermission: (...a: unknown[]) => permissionMock(...a), requireK8sClusterPermission: (p: unknown) => permissionMock(p), requireK8sTenantPermission: (...a: unknown[]) => permissionMock(...a), requireK8sSharedPermission: (...a: unknown[]) => permissionMock(...a), k8sClusterPerimeter: async () => ({ all: true }), inPerimeter: () => true }))
vi.mock('@/lib/tenant', () => ({ DEFAULT_TENANT_ID: 'default', getCurrentTenantId: (...a: unknown[]) => tenantMock(...a) }))
vi.mock('@/lib/db/settings', () => ({ getSetting: (...a: unknown[]) => getMock(...a), setSetting: (...a: unknown[]) => setMock(...a) }))
vi.mock('@/lib/k8s/audit/service', () => ({ clearAuditCache: (...a: unknown[]) => clearMock(...a) }))
vi.mock('@/lib/audit', () => ({ audit: (...a: unknown[]) => auditMock(...a) }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_o: unknown, h: unknown) => h }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { ADMIN_SETTINGS: 'admin.settings', ADMIN_SETTINGS_VIEW: 'admin.settings.view' } }))

import { GET, PUT } from './route'

beforeEach(() => {
  permissionMock.mockReset().mockResolvedValue(null)
  tenantMock.mockReset().mockResolvedValue('default')
  getMock.mockReset().mockResolvedValue(null)
  setMock.mockReset().mockResolvedValue(undefined)
  clearMock.mockReset()
  auditMock.mockReset()
})

describe('GET /api/v1/k8s/settings/audit', () => {
  it('reads admin.settings.view, off by default', async () => {
    const res = await callRoute(GET as any, {})
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ nodeRestrictionProbe: false })
    expect(permissionMock).toHaveBeenCalledWith('admin.settings.view')
    expect(getMock).toHaveBeenCalledWith('k8s.audit.nodeRestrictionProbe')
  })

  it('is the provider own: another tenant gets a 404, a refusal is passed on', async () => {
    tenantMock.mockResolvedValue('t2')
    expect((await callRoute(GET as any, {})).status).toBe(404)
    permissionMock.mockResolvedValue(new Response('no', { status: 403 }))
    expect((await callRoute(GET as any, {})).status).toBe(403)
  })
})

describe('PUT /api/v1/k8s/settings/audit', () => {
  it('stores the choice for the provider, forgets the cached audits and audits the change', async () => {
    getMock.mockResolvedValue(false)
    const res = await callRoute(PUT as any, { method: 'PUT', body: { nodeRestrictionProbe: true } })
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ nodeRestrictionProbe: true })
    expect(permissionMock).toHaveBeenCalledWith('admin.settings')
    expect(setMock).toHaveBeenCalledWith('k8s.audit.nodeRestrictionProbe', 'default', true)
    expect(clearMock).toHaveBeenCalled()
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'update', category: 'k8s', resourceId: 'audit', details: { from: false, to: true } }))
  })

  it('refuses what is not a yes or no', async () => {
    expect((await callRoute(PUT as any, { method: 'PUT', body: { nodeRestrictionProbe: 'yes' } })).status).toBe(400)
    expect(setMock).not.toHaveBeenCalled()
  })
})
