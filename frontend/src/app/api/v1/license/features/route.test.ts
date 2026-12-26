import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { checkPermissionMock, requireProviderTenantMock } = vi.hoisted(() => ({
  checkPermissionMock: vi.fn<(...a: any[]) => Promise<Response | null>>(),
  requireProviderTenantMock: vi.fn<() => Promise<Response | null>>(),
}))

vi.mock('@/lib/rbac', () => ({ checkPermission: checkPermissionMock, PERMISSIONS: { ADMIN_SETTINGS: 'admin.settings' } }))
vi.mock('@/lib/tenant', () => ({ requireProviderTenant: requireProviderTenantMock }))
vi.mock('@/lib/orchestrator/headers', () => ({ orchestratorServiceHeaders: () => ({}) }))

import { GET } from './route'

beforeEach(() => {
  checkPermissionMock.mockReset().mockResolvedValue(null)
  requireProviderTenantMock.mockReset().mockResolvedValue(null)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('GET /api/v1/license/features and the K8S add-on quantity', () => {
  const features = { edition: 'enterprise', features: [], options: ['kubernetes'], option_quantities: { kubernetes: 40 } }

  it('keeps option_quantities for the provider side', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(features), { status: 200 })))
    expect((await (await GET()).json()).option_quantities).toEqual({ kubernetes: 40 })
  })

  it('strips them for a tenant caller', async () => {
    requireProviderTenantMock.mockResolvedValue(new Response('no', { status: 403 }))
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(features), { status: 200 })))
    const body = await (await GET()).json()
    expect(body).not.toHaveProperty('option_quantities')
    expect(body.options).toEqual(['kubernetes'])
  })
})
