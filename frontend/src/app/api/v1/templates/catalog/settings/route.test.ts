import { describe, it, expect, vi, beforeEach } from 'vitest'

const requireAdminMock = vi.fn<() => Promise<any>>()
const getCurrentTenantIdMock = vi.fn<() => Promise<string>>()
const getMock = vi.fn<() => Promise<boolean>>()
const setMock = vi.fn<(v: boolean) => Promise<void>>()
const auditMock = vi.fn<(...a: any[]) => Promise<string>>()

vi.mock('@/lib/rbac', () => ({ requireAdmin: () => requireAdminMock() }))
vi.mock('@/lib/tenant', () => ({
  getCurrentTenantId: () => getCurrentTenantIdMock(),
  DEFAULT_TENANT_ID: 'default',
}))
vi.mock('@/lib/templates/catalogStore', () => ({
  getCatalogNodeTlsVerify: () => getMock(),
  setCatalogNodeTlsVerify: (v: boolean) => setMock(v),
}))
vi.mock('@/lib/audit', async () => {
  const { markAuditExplicit } = await vi.importActual<typeof import('@/lib/audit/scope')>('@/lib/audit/scope')
  return { audit: (...a: any[]) => { markAuditExplicit(); return auditMock(...a) } }
})

import { PUT } from './route'

const put = (body: unknown) => PUT(new Request('http://test/api/v1/templates/catalog/settings', {
  method: 'PUT',
  headers: { 'content-type': 'application/json' },
  body: typeof body === 'string' ? body : JSON.stringify(body),
}))

beforeEach(() => {
  requireAdminMock.mockReset().mockResolvedValue(null)
  getCurrentTenantIdMock.mockReset().mockResolvedValue('default')
  getMock.mockReset().mockResolvedValue(true)
  setMock.mockReset().mockResolvedValue(undefined)
  auditMock.mockReset().mockResolvedValue('audit-id')
})

describe('PUT /api/v1/templates/catalog/settings', () => {
  it('saves the setting and audits the change with its previous value', async () => {
    const res = await put({ nodeTlsVerify: false })
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({ nodeTlsVerify: false })
    expect(setMock).toHaveBeenCalledWith(false)
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({
      action: 'update', resourceType: 'image_catalog', status: 'success',
      details: { setting: 'nodeTlsVerify', from: true, to: false },
    }))
  })

  it('is refused to a non-admin, before anything is read or written', async () => {
    const { NextResponse } = await import('next/server')
    requireAdminMock.mockResolvedValue(NextResponse.json({ error: 'Forbidden' }, { status: 403 }))
    const res = await put({ nodeTlsVerify: false })
    expect(res.status).toBe(403)
    expect(setMock).not.toHaveBeenCalled()
  })

  it('is refused to the administrator of a tenant: the catalog is the provider\'s', async () => {
    getCurrentTenantIdMock.mockResolvedValue('acme')
    const res = await put({ nodeTlsVerify: false })
    expect(res.status).toBe(403)
    expect(setMock).not.toHaveBeenCalled()
  })

  it.each([[{}], [{ nodeTlsVerify: 'false' }], [{ nodeTlsVerify: 0 }], [{ nodeTlsVerify: null }], ['not json']])('400s on %j without writing', async (body) => {
    const res = await put(body)
    expect(res.status).toBe(400)
    expect(setMock).not.toHaveBeenCalled()
  })
})
