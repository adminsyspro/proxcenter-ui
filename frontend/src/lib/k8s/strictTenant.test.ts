import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'

const getPrincipalMock = vi.fn()
const findUniqueTenantMock = vi.fn()
const userHasAccessMock = vi.fn()

vi.mock('@/lib/auth/principal', () => ({
  getPrincipal: (...a: any[]) => getPrincipalMock(...a),
  rejectionToResponse: (r: any) => NextResponse.json(r.body, { status: r.status }),
}))
vi.mock('@/lib/db/prisma', () => ({ prisma: { tenant: { findUnique: (...a: any[]) => findUniqueTenantMock(...a) } } }))
vi.mock('@/lib/tenant', () => ({
  userHasAccessToTenant: (...a: any[]) => userHasAccessMock(...a),
  DEFAULT_TENANT_ID: 'default',
}))

import { resolveStrictTenant } from './strictTenant'

const session = (over: Record<string, unknown> = {}) => ({ ok: true, principal: { kind: 'session', userId: 'u1', tenantId: 't1', connectionIds: null, ...over } })

beforeEach(() => {
  getPrincipalMock.mockReset()
  findUniqueTenantMock.mockReset().mockResolvedValue({ enabled: true })
  userHasAccessMock.mockReset().mockResolvedValue(true)
})

describe('resolveStrictTenant', () => {
  it('401 when no session user', async () => {
    getPrincipalMock.mockResolvedValue({ ok: true })
    const r = await resolveStrictTenant()
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.response.status).toBe(401)
  })
  it('403 when the session names no tenant', async () => {
    getPrincipalMock.mockResolvedValue(session({ tenantId: '' }))
    const r = await resolveStrictTenant()
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.response.status).toBe(403)
  })
  it('403 when tenant disabled', async () => {
    getPrincipalMock.mockResolvedValue(session())
    findUniqueTenantMock.mockResolvedValue({ enabled: false })
    const r = await resolveStrictTenant()
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.response.status).toBe(403)
  })
  it('403 when user not a member', async () => {
    getPrincipalMock.mockResolvedValue(session())
    userHasAccessMock.mockResolvedValue(false)
    const r = await resolveStrictTenant()
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.response.status).toBe(403)
  })
  it('ok with tenantId when valid', async () => {
    getPrincipalMock.mockResolvedValue(session())
    const r = await resolveStrictTenant()
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.tenantId).toBe('t1')
  })
  it('an API token gets the tenant it was minted for, checked by getPrincipal', async () => {
    getPrincipalMock.mockResolvedValue({ ok: true, principal: { kind: 'token', tenantId: 't2', tokenId: 'tok', connectionIds: null } })
    const r = await resolveStrictTenant()
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.tenantId).toBe('t2')
    expect(findUniqueTenantMock).not.toHaveBeenCalled()
    expect(userHasAccessMock).not.toHaveBeenCalled()
  })
  it('a refused token answers its refusal', async () => {
    getPrincipalMock.mockResolvedValue({ ok: false, rejection: { status: 401, body: { error: 'Invalid or expired API token' } } })
    const r = await resolveStrictTenant()
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.response.status).toBe(401)
  })
})
