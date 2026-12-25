/**
 * roadmap#285: gate of every VDI route. Session only (no API token in lot 1),
 * licence `vdi` before anything else (fail-closed, no RBAC or database read
 * without it), then vdi.manage over the whole tenant. Who really holds it so is
 * in app/api/v1/vdi/__tests__/wholeTenant.db.test.ts, on real grants.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  getPrincipal: vi.fn<(...a: any[]) => Promise<any>>(),
  hasServerFeature: vi.fn<(...a: any[]) => Promise<boolean>>(),
  checkPermission: vi.fn<(...a: any[]) => Promise<Response | null>>(),
  holdsBroadPermission: vi.fn<(...a: any[]) => Promise<boolean>>(),
  getCurrentTenantId: vi.fn<() => Promise<string>>(),
  findPool: vi.fn<(...a: any[]) => Promise<any>>(),
}))

vi.mock('@/lib/auth/principal', async (io) => ({ ...(await io<typeof import('@/lib/auth/principal')>()), getPrincipal: m.getPrincipal }))
vi.mock('@/lib/auth/requireEnterprise', () => ({ hasServerFeature: m.hasServerFeature }))
vi.mock('@/lib/rbac', () => ({ checkPermission: m.checkPermission, holdsBroadPermission: m.holdsBroadPermission, PERMISSIONS: { VDI_MANAGE: 'vdi.manage' } }))
vi.mock('@/lib/tenant', () => ({ getCurrentTenantId: m.getCurrentTenantId }))
vi.mock('@/lib/db/prisma', () => ({ prisma: { vdiPool: { findFirst: m.findPool } } }))

import { loadManagedPool, requireVdiManage } from './guard'

const session = { kind: 'session', tenantId: 't1', userId: 'u1', connectionIds: null }

beforeEach(() => {
  Object.values(m).forEach(f => f.mockReset())
  m.getPrincipal.mockResolvedValue({ ok: true, principal: session })
  m.hasServerFeature.mockResolvedValue(true)
  m.checkPermission.mockResolvedValue(null)
  m.holdsBroadPermission.mockResolvedValue(true)
  m.getCurrentTenantId.mockResolvedValue('t1')
})

describe('requireVdiManage', () => {
  it('lets a vdi.manage session through with its tenant', async () => {
    const a = await requireVdiManage()
    expect(a.denied).toBeNull()
    expect(a.user).toEqual({ id: 'u1', tenantId: 't1' })
    expect(m.checkPermission).toHaveBeenCalledWith('vdi.manage')
  })

  it('refuses without the vdi licence before reading any right or row', async () => {
    m.hasServerFeature.mockResolvedValue(false)
    const a = await requireVdiManage()
    expect(a.denied?.status).toBe(403)
    expect(await a.denied?.json()).toEqual({ error: 'feature_required' })
    expect(m.checkPermission).not.toHaveBeenCalled()
    expect(m.holdsBroadPermission).not.toHaveBeenCalled()
  })

  it('refuses a right narrower than the tenant of the caller, with a code of its own', async () => {
    m.holdsBroadPermission.mockResolvedValue(false)
    const a = await requireVdiManage()
    expect([a.denied?.status, await a.denied?.json(), a.user]).toEqual([403, { error: 'whole_tenant_required' }, undefined])
    expect(m.holdsBroadPermission).toHaveBeenCalledWith('u1', 't1', 'vdi.manage', null)
  })

  it('refuses an API token principal', async () => {
    m.getPrincipal.mockResolvedValue({ ok: true, principal: { ...session, kind: 'token', userId: undefined } })
    const a = await requireVdiManage()
    expect(a.denied?.status).toBe(403)
    expect(await a.denied?.json()).toEqual({ error: 'session_only' })
  })

  it('answers 401 without a session', async () => {
    m.getPrincipal.mockResolvedValue({ ok: true, principal: null })
    expect((await requireVdiManage()).denied?.status).toBe(401)
  })

  it('hands back the RBAC refusal as is', async () => {
    m.checkPermission.mockResolvedValue(new Response('{"error":"Forbidden"}', { status: 403 }))
    expect((await requireVdiManage()).denied?.status).toBe(403)
  })
})

describe('loadManagedPool', () => {
  it('only finds a pool of the caller tenant', async () => {
    m.findPool.mockResolvedValue(null)
    const r = await loadManagedPool({ id: 'u1', tenantId: 't1' }, 'pool-of-t2')
    expect(m.findPool).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'pool-of-t2', tenantId: 't1' } }))
    expect(r.pool).toBeNull()
    expect(r.denied?.status).toBe(404)
    expect(await r.denied?.json()).toEqual({ error: 'not_found' })
  })
})
