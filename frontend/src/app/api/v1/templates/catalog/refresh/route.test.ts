import { describe, it, expect, vi, beforeEach } from 'vitest'

const requireAdminMock = vi.fn<() => Promise<any>>()
const getCurrentTenantIdMock = vi.fn<() => Promise<string>>()
const refreshRemoteCatalogMock = vi.fn<() => Promise<any>>()
const getEffectiveCatalogMock = vi.fn<() => Promise<any>>()
const auditMock = vi.fn<(...a: any[]) => Promise<string>>()

vi.mock('@/lib/rbac', () => ({ requireAdmin: () => requireAdminMock() }))
vi.mock('@/lib/tenant', () => ({
  getCurrentTenantId: () => getCurrentTenantIdMock(),
  DEFAULT_TENANT_ID: 'default',
}))
vi.mock('@/lib/templates/catalogStore', () => ({
  refreshRemoteCatalog: () => refreshRemoteCatalogMock(),
  getEffectiveCatalog: () => getEffectiveCatalogMock(),
}))
vi.mock('@/lib/audit', async () => {
  // audit() flips the request's audit scope so withAudit() adds no row of its
  // own (#1105); the stand-in must do the same or every explicit row doubles.
  const { markAuditExplicit } = await vi.importActual<typeof import('@/lib/audit/scope')>('@/lib/audit/scope')
  return { audit: (...a: any[]) => { markAuditExplicit(); return auditMock(...a) } }
})

import { POST } from './route'
import { callRoute } from '@/__tests__/setup/route-test'

// The handler ignores its request, but withAudit() reads it.
const refresh = () => callRoute(POST, { method: 'POST', url: 'http://test/api/v1/templates/catalog/refresh' })

const meta = { source: 'remote', catalogUpdatedAt: '2026-10-01', fetchedAt: 'x', lastCheckedAt: 'y', lastResult: 'updated', lastError: null, url: 'u', autoUpdate: true }

beforeEach(() => {
  requireAdminMock.mockReset().mockResolvedValue(null)
  getCurrentTenantIdMock.mockReset().mockResolvedValue('default')
  refreshRemoteCatalogMock.mockReset().mockResolvedValue({ result: 'updated', added: ['ubuntu-2610'], updated: [], removed: [], error: null })
  getEffectiveCatalogMock.mockReset().mockResolvedValue({ images: [], vendors: [], meta })
  auditMock.mockReset().mockResolvedValue('audit-id')
})

describe('POST /api/v1/templates/catalog/refresh', () => {
  it('refreshes, audits and returns the outcome with the fresh meta', async () => {
    const res = await refresh()
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data).toEqual({ result: 'updated', added: ['ubuntu-2610'], updated: [], removed: [], error: null, meta })
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({
      action: 'update', category: 'templates', resourceType: 'image_catalog', status: 'success',
      details: expect.objectContaining({ result: 'updated', added: 1, updated: 0, removed: 0 }),
    }))
  })

  it('still answers 200 with result error when the fetch failed, and audits a failure', async () => {
    refreshRemoteCatalogMock.mockResolvedValue({ result: 'error', added: [], updated: [], removed: [], error: 'HTTP 503' })
    const res = await refresh()
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.result).toBe('error')
    expect(body.data.error).toBe('HTTP 503')
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'failure', errorMessage: 'HTTP 503' }))
  })

  it('returns the admin denial untouched and never refreshes', async () => {
    requireAdminMock.mockResolvedValue(new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 }))
    const res = await refresh()
    expect(res.status).toBe(403)
    expect(refreshRemoteCatalogMock).not.toHaveBeenCalled()
  })

  it('refuses a non-provider tenant with 403 and never refreshes', async () => {
    getCurrentTenantIdMock.mockResolvedValue('acme')
    const res = await refresh()
    expect(res.status).toBe(403)
    expect(refreshRemoteCatalogMock).not.toHaveBeenCalled()
    // The route never reached its own audit(): the refusal row is withAudit()'s.
    expect(auditMock).toHaveBeenCalledTimes(1)
    expect(auditMock.mock.calls[0][0]).toMatchObject({
      category: 'templates', action: 'sync', resourceType: 'catalog', status: 'failure',
      errorMessage: 'Only the provider can refresh the image catalog',
      details: expect.objectContaining({ route: '/api/v1/templates/catalog/refresh', method: 'POST', httpStatus: 403 }),
    })
  })

  it('answers 500 when something unexpected throws', async () => {
    getEffectiveCatalogMock.mockRejectedValue(new Error('db down'))
    const res = await refresh()
    expect(res.status).toBe(500)
    expect((await res.json()).error).toBe('db down')
  })
})
