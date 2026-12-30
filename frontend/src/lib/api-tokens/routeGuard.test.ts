import { describe, expect, it, vi, beforeEach } from 'vitest'

const { headersMock, getServerSessionMock, resolveVisibleMock, creatorStillHoldsMock } = vi.hoisted(() => ({
  headersMock: vi.fn<() => Promise<Headers>>(),
  getServerSessionMock: vi.fn<() => Promise<any>>(),
  resolveVisibleMock: vi.fn<() => Promise<Set<string>>>(),
  creatorStillHoldsMock: vi.fn<(...args: any[]) => Promise<boolean>>(),
}))

vi.mock('next/headers', () => ({ headers: headersMock }))
vi.mock('next-auth', () => ({ getServerSession: getServerSessionMock }))
vi.mock('@/lib/auth/config', () => ({ authOptions: {} }))
vi.mock('./scope', () => ({ resolveVisibleConnectionIds: resolveVisibleMock }))
vi.mock('./creatorCheck', () => ({ creatorStillHolds: creatorStillHoldsMock }))

import { APP_VERSION } from '@/config/version'
import { NextResponse } from 'next/server'

import { prismaTest, truncate } from '@/__tests__/setup/prisma-test'
import {
  ENTERPRISE_WITH_API_ACCESS,
  seedApiToken,
  seedDefaultTenant,
  tokenHeaders,
} from '@/__tests__/setup/apiTokens'
import { _impl } from '@/lib/auth/requireEnterprise'
import { _resetLicenseVerdictCache } from '@/lib/api-tokens/licenseGate'
import { _resetRateLimitCounters } from '@/lib/api-tokens/rateLimit'
import * as allowlist from './allowlist'
import { withPublicApiGuard } from './routeGuard'

beforeEach(async () => {
  vi.clearAllMocks()
  vi.restoreAllMocks()
  _resetLicenseVerdictCache()
  _resetRateLimitCounters()
  vi.spyOn(_impl, 'getServerLicense').mockResolvedValue(ENTERPRISE_WITH_API_ACCESS)
  getServerSessionMock.mockResolvedValue(null)
  resolveVisibleMock.mockResolvedValue(new Set(['conn-a']))
  creatorStillHoldsMock.mockResolvedValue(true)
  await truncate(['audit_logs', 'api_tokens', 'tenants'])
  await seedDefaultTenant()
})

const okHandler = vi.fn(async () => NextResponse.json({ data: 'ok' }))

describe('withPublicApiGuard', () => {
  it('maps a rejection to the exact HTTP response', async () => {
    headersMock.mockResolvedValue(new Headers({ authorization: 'Bearer pxc_bogus-bogus' }))
    const guarded = withPublicApiGuard('vms-list', okHandler)
    const res = await guarded(new Request('http://t/_'), {})
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: 'Invalid or expired API token' })
    expect(res.headers.get('WWW-Authenticate')).toBe('Bearer realm="proxcenter"')
    expect(okHandler).not.toHaveBeenCalled()
  })

  it('never reaches the handler when the license verdict denies', async () => {
    vi.spyOn(_impl, 'getServerLicense').mockResolvedValue({
      ...ENTERPRISE_WITH_API_ACCESS, options: [],
    })
    _resetLicenseVerdictCache()
    const { secret } = await seedApiToken()
    headersMock.mockResolvedValue(tokenHeaders(secret, 'vms-list', '/api/v1/vms'))
    const guarded = withPublicApiGuard('vms-list', okHandler)
    const res = await guarded(new Request('http://t/_'), {})
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'Feature not licensed', feature: 'api_access' })
    expect(okHandler).not.toHaveBeenCalled()
  })

  it('fails closed (401, no handler) when the guard entry id is not in the allowlist', async () => {
    // A token principal resolved against 'vms-list' must never reach a
    // handler whose guard was registered under an unknown entry id.
    const { secret } = await seedApiToken()
    headersMock.mockResolvedValue(tokenHeaders(secret, 'vms-list', '/api/v1/vms'))
    const guarded = withPublicApiGuard('not-an-entry', okHandler)
    const res = await guarded(new Request('http://t/_'), {})
    expect(res.status).toBe(401)
    expect(okHandler).not.toHaveBeenCalled()
  })

  it('fails closed (401, no handler) when the forwarded entry disagrees with a segment-bearing guard', async () => {
    // Edge matched 'vms-list' but the handler is guarded as 'pbs-backups':
    // the entry pin refuses before any connection-segment extraction.
    const { secret } = await seedApiToken({ scopes: ['vms:read'] })
    headersMock.mockResolvedValue(tokenHeaders(secret, 'vms-list', '/api/v1/vms'))
    const guarded = withPublicApiGuard('pbs-backups', okHandler)
    const res = await guarded(new Request('http://t/_'), {})
    expect(res.status).toBe(401)
    expect(okHandler).not.toHaveBeenCalled()
  })

  it('pins the guard to its own entry: a token validated against another segment-less entry is refused', async () => {
    // The resolver admitted this token against 'public-health' (empty
    // requiredScopes). The handler is guarded under 'vms-list', also
    // segment-less: without the entry pin the guard would serve the route
    // on a scope verdict borrowed from another entry.
    const { secret } = await seedApiToken({ scopes: ['storage:read'] })
    headersMock.mockResolvedValue(tokenHeaders(secret, 'public-health', '/api/v1/public/health'))
    const guarded = withPublicApiGuard('vms-list', okHandler)
    const res = await guarded(new Request('http://t/_'), {})
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: 'Invalid or expired API token' })
    expect(okHandler).not.toHaveBeenCalled()
  })

  it('passes the token principal to the handler and sets RateLimit-* headers', async () => {
    const { id, secret } = await seedApiToken({ rateLimitPerMin: 600 })
    headersMock.mockResolvedValue(tokenHeaders(secret, 'vms-list', '/api/v1/vms'))
    const guarded = withPublicApiGuard('vms-list', async (req, ctx) => {
      expect(ctx.principal?.tokenId).toBe(id)
      return NextResponse.json({ data: 'ok' })
    })
    const res = await guarded(new Request('http://t/_'), {})
    expect(res.status).toBe(200)
    expect(res.headers.get('RateLimit-Limit')).toBe('600')
    expect(res.headers.get('RateLimit-Remaining')).toBe('599')
    // The provider checks the minimum ProxCenter version it needs from it (roadmap#265).
    expect(res.headers.get('ProxCenter-Version')).toBe(APP_VERSION)
    // RateLimit-Reset is DELAY-SECONDS until the window reopens (never a Unix
    // timestamp): always within the 60s fixed window.
    const reset = Number(res.headers.get('RateLimit-Reset'))
    expect(reset).toBeGreaterThan(0)
    expect(reset).toBeLessThanOrEqual(60)
    // D13 volume discipline: a successful ordinary call must NOT be journaled
    // (last_used_at/last_used_ip already carry that signal). Scoped to this
    // token's own id so it can't be satisfied by another test's rows sharing
    // the un-truncated-between-files audit_logs table.
    const auditRows = await prismaTest.auditLog.findMany({ where: { apiTokenId: id } })
    expect(auditRows).toHaveLength(0)
  })

  it('layer 1: rejects 403 when the declared connection segment is out of perimeter, BEFORE the handler', async () => {
    const { secret } = await seedApiToken({ scopes: ['backups:read'], connectionIds: ['conn-a'] })
    headersMock.mockResolvedValue(tokenHeaders(secret, 'pbs-backups', '/api/v1/pbs/conn-B/backups'))
    const guarded = withPublicApiGuard('pbs-backups', okHandler)
    const res = await guarded(new Request('http://t/_'), { params: Promise.resolve({ id: 'conn-B' }) })
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'Connection not in token scope', connection: 'conn-B' })
    expect(okHandler).not.toHaveBeenCalled()
    expect(res.headers.get('ProxCenter-Version')).toBe(APP_VERSION)
    // The perimeter verdict must be computed from THIS token's principal:
    // this call argument is the contract Task 9's tenant fix consumes.
    expect(resolveVisibleMock).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'default', connectionIds: ['conn-a'] }),
    )
  })

  it('layer 1: admits an in-perimeter connection segment', async () => {
    const { secret } = await seedApiToken({ scopes: ['backups:read'], connectionIds: ['conn-a'] })
    headersMock.mockResolvedValue(tokenHeaders(secret, 'pbs-backups', '/api/v1/pbs/conn-a/backups'))
    const guarded = withPublicApiGuard('pbs-backups', okHandler)
    const res = await guarded(new Request('http://t/_'), { params: Promise.resolve({ id: 'conn-a' }) })
    expect(res.status).toBe(200)
    expect(resolveVisibleMock).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'default', connectionIds: ['conn-a'] }),
    )
  })

  it('session callers pass through unchanged, no RateLimit headers', async () => {
    headersMock.mockResolvedValue(new Headers())
    getServerSessionMock.mockResolvedValue({ user: { id: 'u1', tenantId: 'default' } })
    const guarded = withPublicApiGuard('vms-list', okHandler)
    const res = await guarded(new Request('http://t/_'), {})
    expect(res.status).toBe(200)
    expect(res.headers.get('RateLimit-Limit')).toBeNull()
    expect(res.headers.get('ProxCenter-Version')).toBeNull()
  })

  it('session callers: an omitted ctx never reaches the handler as undefined', async () => {
    // `handler(req, ctx || {})`: a caller (Next's own dispatch, or a test)
    // that omits ctx entirely must not make the handler crash on `ctx.x`.
    headersMock.mockResolvedValue(new Headers())
    getServerSessionMock.mockResolvedValue({ user: { id: 'u1', tenantId: 'default' } })
    const guarded = withPublicApiGuard('vms-list', async (_req, ctx) => {
      // Reading a property off ctx would throw a TypeError if the guard ever
      // forwarded `undefined` verbatim instead of defaulting to `{}`.
      expect(ctx.principal).toBeUndefined()
      return NextResponse.json({ ok: true })
    })
    const res = await guarded(new Request('http://t/_'), undefined as any)
    expect(res.status).toBe(200)
  })

  it('layer 1 re-derives path params independently: a path that vanishes between verification and the guard re-check fails closed, even though the token itself validated', async () => {
    // getPrincipal (step 10) and the guard's own layer-1 check both derive
    // connection-id params from the SAME x-pxc-path header, but via two
    // separate headers() reads -- defence in depth means the guard never
    // trusts the earlier verification's params, it recomputes its own. This
    // models that recomputation failing (header vanished) after the token
    // otherwise validated, and proves the guard fails closed rather than
    // treating a missing/mismatched path as "no connection segment".
    const { secret } = await seedApiToken({ scopes: ['backups:read'], connectionIds: ['conn-a'] })
    headersMock
      .mockResolvedValueOnce(tokenHeaders(secret, 'pbs-backups', '/api/v1/pbs/conn-a/backups'))
      .mockResolvedValueOnce(new Headers({ 'x-pxc-entry': 'pbs-backups' }))
    const guarded = withPublicApiGuard('pbs-backups', okHandler)
    const res = await guarded(new Request('http://t/_'), { params: Promise.resolve({ id: 'conn-a' }) })
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: 'Invalid or expired API token' })
    expect(okHandler).not.toHaveBeenCalled()
    expect(resolveVisibleMock).not.toHaveBeenCalled()
  })

  it('D13: a denial audit never carries a token prefix it could not itself re-derive', async () => {
    // The prefix in the audit row comes from auditTokenDenied's OWN,
    // independent re-parse of the Authorization header (never borrowed from
    // getPrincipal's internal state) -- so a secret too short to carry a
    // prefix at all (same "pxc_x" shape principal.test.ts uses) must land
    // with tokenPrefix ABSENT, not a truncated fragment.
    headersMock.mockResolvedValue(tokenHeaders('pxc_x', 'vms-list', '/api/v1/vms'))
    const guarded = withPublicApiGuard('vms-list', okHandler)
    const res = await guarded(new Request('http://t/_'), {})
    expect(res.status).toBe(401)
    const rows = await prismaTest.auditLog.findMany({ where: { action: 'apitoken.denied' } })
    expect(rows).toHaveLength(1)
    expect((rows[0].details as any).tokenPrefix).toBeUndefined()
  })

  it('a tenant token refused for a missing scope is audited against that token and its tenant', async () => {
    const now = new Date()
    await prismaTest.tenant.create({
      data: { id: 'tenant-msp', slug: 'msp', name: 'MSP', operatingModel: 'msp', createdAt: now, updatedAt: now },
    })
    const { id, secret } = await seedApiToken({ tenantId: 'tenant-msp', scopes: ['storage:read'] })
    headersMock.mockResolvedValue(tokenHeaders(secret, 'vms-list', '/api/v1/vms'))
    const guarded = withPublicApiGuard('vms-list', okHandler)
    const res = await guarded(new Request('http://t/_'), {})
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'Token holds none of the required scopes', requiredScopes: ['vms:read'], route: '/api/v1/vms' })
    const rows = await prismaTest.auditLog.findMany({ where: { action: 'apitoken.denied' } })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ apiTokenId: id, tenantId: 'tenant-msp', userId: null })
    expect((rows[0].details as any).reason).toBe('Token holds none of the required scopes')
  })

  it('an invalid token stays unattributed in the denial audit', async () => {
    const { secret } = await seedApiToken({ revokedAt: new Date() })
    headersMock.mockResolvedValue(tokenHeaders(secret, 'vms-list', '/api/v1/vms'))
    const guarded = withPublicApiGuard('vms-list', okHandler)
    const res = await guarded(new Request('http://t/_'), {})
    expect(res.status).toBe(401)
    const rows = await prismaTest.auditLog.findMany({ where: { action: 'apitoken.denied' } })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ apiTokenId: null, tenantId: 'default' })
  })

  describe('write entries', () => {
    const writeEntry = {
      id: 'test-write',
      method: 'POST',
      pattern: '/api/v1/test-write/{id}',
      requiredScopes: ['vms:write'],
      connectionSegment: 'id',
      secondaryConnections: [{ source: 'body', field: 'targetConnectionId' }],
    }
    const UPID = 'UPID:pve1:00001234:00005678:65000000:qmstart:100:root@pam:'

    beforeEach(() => {
      const realLookup = allowlist.getAllowlistEntryById
      vi.spyOn(allowlist, 'getAllowlistEntryById').mockImplementation(id =>
        id === 'test-write' ? (writeEntry as any) : realLookup(id))
    })

    function post(body: unknown, method = 'POST'): Request {
      return new Request('http://t/api/v1/test-write/conn-a', {
        method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    }

    it('runs the guards, hands the body intact to the handler and journals the write with its UPID', async () => {
      const { id, secret } = await seedApiToken({ scopes: ['vms:write'], createdByUserId: null })
      headersMock.mockResolvedValue(tokenHeaders(secret, 'test-write', '/api/v1/test-write/conn-a', 'POST'))
      const guarded = withPublicApiGuard('test-write', async (req, ctx) => {
        expect(ctx.principal?.tokenId).toBe(id)
        expect(await req.json()).toEqual({ targetConnectionId: 'conn-a', vmid: 100 })
        return NextResponse.json({ data: UPID })
      })
      const res = await guarded(post({ targetConnectionId: 'conn-a', vmid: 100 }), {})
      expect(res.status).toBe(200)
      expect(res.headers.get('RateLimit-Limit')).toBe('60')
      expect(creatorStillHoldsMock).toHaveBeenCalledWith(expect.objectContaining({ tokenId: id }), 'vms:write')
      const rows = await prismaTest.auditLog.findMany({ where: { apiTokenId: id } })
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ action: 'apitoken.write', category: 'api_tokens', status: 'success', resourceId: id })
      expect(rows[0].details).toEqual({
        entry: 'test-write', method: 'POST', path: '/api/v1/test-write/conn-a', httpStatus: 200, upid: UPID,
      })
    })

    it('a guard refusal never reaches the handler and is journaled as apitoken.denied', async () => {
      const { id, secret } = await seedApiToken({ scopes: ['vms:write'] })
      headersMock.mockResolvedValue(tokenHeaders(secret, 'test-write', '/api/v1/test-write/conn-a', 'POST'))
      const handler = vi.fn(async () => NextResponse.json({ data: 'ok' }))
      const res = await withPublicApiGuard('test-write', handler)(post({ targetConnectionId: 'conn-z' }), {})
      expect(res.status).toBe(403)
      expect(await res.json()).toEqual({ error: 'Connection not in token scope', connection: 'conn-z' })
      expect(handler).not.toHaveBeenCalled()
      const rows = await prismaTest.auditLog.findMany({ where: { apiTokenId: id } })
      expect(rows.map(r => r.action)).toEqual(['apitoken.denied'])
    })

    it('refuses 401 when the request method is not the one the token was authorized for', async () => {
      const { secret } = await seedApiToken({ scopes: ['vms:write'] })
      headersMock.mockResolvedValue(tokenHeaders(secret, 'test-write', '/api/v1/test-write/conn-a', 'POST'))
      const handler = vi.fn(async () => NextResponse.json({ data: 'ok' }))
      const res = await withPublicApiGuard('test-write', handler)(post({}, 'PUT'), {})
      expect(res.status).toBe(401)
      expect(handler).not.toHaveBeenCalled()
    })

    it('a handler that throws is still journaled (HTTP 500) and the error propagates', async () => {
      const { id, secret } = await seedApiToken({ scopes: ['vms:write'] })
      headersMock.mockResolvedValue(tokenHeaders(secret, 'test-write', '/api/v1/test-write/conn-a', 'POST'))
      const guarded = withPublicApiGuard('test-write', async () => { throw new Error('boom') })
      await expect(guarded(post({}), {})).rejects.toThrow('boom')
      const rows = await prismaTest.auditLog.findMany({ where: { apiTokenId: id } })
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ action: 'apitoken.write', status: 'failure' })
      expect((rows[0].details as any).httpStatus).toBe(500)
    })

    it('a failing write journal never alters the response', async () => {
      const { secret } = await seedApiToken({ scopes: ['vms:write'] })
      headersMock.mockResolvedValue(tokenHeaders(secret, 'test-write', '/api/v1/test-write/conn-a', 'POST'))
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const audit = await import('@/lib/audit')
      vi.spyOn(audit, 'audit').mockRejectedValue(new Error('db down'))
      const res = await withPublicApiGuard('test-write', async () => NextResponse.json({ data: UPID }))(post({}), {})
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ data: UPID })
      expect(errSpy).toHaveBeenCalled()
    })
  })
})
