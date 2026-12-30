import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const held = vi.hoisted(() => ({ terms: null as Record<string, { quantity: number; until: string }> | null }))
const { checkPermissionMock, requireProviderTenantMock } = vi.hoisted(() => ({
  checkPermissionMock: vi.fn<(...a: any[]) => Promise<Response | null>>(),
  requireProviderTenantMock: vi.fn<() => Promise<Response | null>>(),
}))

vi.mock('@/lib/rbac', () => ({ checkPermission: checkPermissionMock, PERMISSIONS: { ADMIN_SETTINGS: 'admin.settings' } }))
vi.mock('@/lib/tenant', () => ({ requireProviderTenant: requireProviderTenantMock }))

vi.mock('@/lib/license/heldTerms', () => ({ recallTerms: async () => held.terms }))

import { GET } from './route'

beforeEach(() => {
  checkPermissionMock.mockReset().mockResolvedValue(null)
  requireProviderTenantMock.mockReset().mockResolvedValue(null)
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('GET /api/v1/license/status carries the offline flag', () => {
  it('merges offline=true into the orchestrator payload', async () => {
    vi.stubEnv('PROXCENTER_OFFLINE', '1')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ licensed: true, edition: 'enterprise' }), { status: 200 })))
    const body = await (await GET()).json()
    expect(body).toMatchObject({ licensed: true, edition: 'enterprise', offline: true })
  })

  it('carries offline=false on the community fallback when the orchestrator is down', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('fetch failed')))
    const body = await (await GET()).json()
    expect(body).toMatchObject({ edition: 'community', offline: false })
  })

  it('still says that the VDI is held while the orchestrator is down', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('fetch failed')))
    held.terms = { vdi: { quantity: 50, until: '2027-12-29T00:00:00Z' } }
    expect(Object.keys((await (await GET()).json()).option_terms)).toEqual(['vdi'])
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 502 })))
    expect(await (await GET()).json()).toMatchObject({ error: 'HTTP 502', option_terms: { vdi: {} } })
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ edition: 'enterprise', option_terms: null })))
    expect(await (await GET()).json()).toMatchObject({ edition: 'enterprise', option_terms: { vdi: {} } })
    held.terms = null
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('fetch failed')))
    expect(await (await GET()).json()).not.toHaveProperty('option_terms')
  })

  it('carries offline on the orchestrator error answer', async () => {
    vi.stubEnv('PROXCENTER_OFFLINE', 'true')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 })))
    const res = await GET()
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: 'unauthorized', offline: true })
  })

  it('carries offline on the 500 answer of an unexpected failure', async () => {
    vi.stubEnv('PROXCENTER_OFFLINE', 'true')
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('boom')))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await GET()
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'boom', offline: true })
  })

  it('falls back to the HTTP status when the orchestrator error carries no message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 502 })))
    const res = await GET()
    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({ error: 'HTTP 502', offline: false })
  })

  it('names the failure itself when the thrown error has no message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue({}))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await GET()
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'Failed to fetch license status', offline: false })
  })
})

describe('GET /api/v1/license/status hides the pairing secrets from non-admins', () => {
  const connection = {
    available: true, status: 'pairing', portal_url: 'https://proxcenter.io',
    instance_id: 'inst-1', instance_name: 'lab', customer_name: 'ACME',
    user_code: 'ABCD-2345', verification_url: 'https://proxcenter.io/connect', pairing_expires_at: '2026-09-28T12:00:00Z',
    consecutive_failures: 0, lease_days_remaining: 29, held: [{ license_id: 'L1', lost: false }],
  }
  const upstream = { licensed: true, edition: 'enterprise', license_id: 'L1', lease_until: '2026-10-28T00:00:00Z', connection }
  const forbidden = () => Response.json({ error: 'forbidden' }, { status: 403 })

  function stubUpstream() {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(upstream), { status: 200 })))
  }

  function stripped() {
    const { user_code: _u, verification_url: _v, pairing_expires_at: _p, customer_name: _c, instance_id: _i, ...rest } = connection
    return rest
  }

  it('keeps the whole connection for a provider-tenant admin', async () => {
    stubUpstream()
    const res = await GET()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ...upstream, offline: false })
    expect(checkPermissionMock).toHaveBeenCalledWith('admin.settings')
  })

  it('strips the secrets, and only them, when admin.settings is missing, without a 403', async () => {
    checkPermissionMock.mockImplementation(async () => forbidden())
    stubUpstream()
    const res = await GET()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ...upstream, connection: stripped(), offline: false })
  })

  it('gives a tenant only what its interface needs: no licensee, usage, instance or portal of the provider', async () => {
    requireProviderTenantMock.mockImplementation(async () => forbidden())
    const full = {
      ...upstream,
      customer: { name: 'Trial', email: 'it@example.test' },
      features: ['dashboard', 'kubernetes'], options: ['api'], expired: false, expires_at: '2027-10-02T19:28:26Z', days_remaining: 294, expiration_warn: false,
      limits: { max_nodes: 10 }, node_status: { max_nodes: 10, current_nodes: 6, per_license: [{ license_id: 'L1', connections: ['c1', 'c2'] }] },
      install: { fingerprint: 'HKfo', can_sign: true }, effective_source: { row_id: 'r1', label: 'Trial' }, binding: 'floating', issued_at: '2026-10-02T19:28:26Z',
      primary_problem: null,
    }
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(full), { status: 200 })))
    const res = await GET()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      licensed: true, edition: 'enterprise', features: ['dashboard', 'kubernetes'], options: ['api'],
      expired: false, expires_at: '2027-10-02T19:28:26Z', days_remaining: 294, expiration_warn: false, offline: false,
    })
  })

  it('strips the secrets when the permission check itself throws', async () => {
    checkPermissionMock.mockRejectedValue(new Error('db down'))
    stubUpstream()
    const res = await GET()
    expect(res.status).toBe(200)
    expect((await res.json()).connection).toEqual(stripped())
  })

  it('does not check permissions when the answer carries no connection', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ licensed: false }), { status: 200 })))
    expect(await (await GET()).json()).toEqual({ licensed: false, offline: false })
    expect(checkPermissionMock).not.toHaveBeenCalled()
  })
})

describe('GET /api/v1/license/status and the K8S add-on quantity', () => {
  const status = { licensed: true, edition: 'enterprise', options: ['kubernetes'], option_quantities: { kubernetes: 40 } }

  it('keeps option_quantities for the provider side (who manages licences)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(status), { status: 200 })))
    const body = await (await GET()).json()
    expect(body.option_quantities).toEqual({ kubernetes: 40 })
  })

  it('strips them for a tenant caller, and for a provider user without that right', async () => {
    requireProviderTenantMock.mockResolvedValue(new Response('no', { status: 403 }))
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response(JSON.stringify(status), { status: 200 })))
    let body = await (await GET()).json()
    expect(body).not.toHaveProperty('option_quantities')
    expect(body.options).toEqual(['kubernetes'])
    requireProviderTenantMock.mockResolvedValue(null)
    checkPermissionMock.mockResolvedValue(new Response('no', { status: 403 }))
    body = await (await GET()).json()
    expect(body).not.toHaveProperty('option_quantities')
  })

  it('says to a tenant which options are held, ended or not, without their quantity nor their end', async () => {
    const terms = { vdi: { quantity: 50, until: '2027-12-29T00:00:00Z' } }
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response(JSON.stringify({ ...status, option_terms: terms }), { status: 200 })))
    expect((await (await GET()).json()).option_terms).toEqual(terms)
    requireProviderTenantMock.mockResolvedValue(new Response('no', { status: 403 }))
    expect((await (await GET()).json()).option_terms).toEqual({ vdi: {} })
  })
})
