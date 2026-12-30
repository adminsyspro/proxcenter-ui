import { describe, expect, it, vi, beforeEach } from 'vitest'

const { headersMock, getServerSessionMock } = vi.hoisted(() => ({
  headersMock: vi.fn<() => Promise<Headers>>(),
  getServerSessionMock: vi.fn<() => Promise<any>>(),
}))

vi.mock('next/headers', () => ({ headers: headersMock }))
vi.mock('next-auth', () => ({ getServerSession: getServerSessionMock }))
vi.mock('@/lib/auth/config', () => ({ authOptions: {} }))

import { prismaTest, truncate } from '@/__tests__/setup/prisma-test'
import {
  ENTERPRISE_WITH_API_ACCESS,
  seedApiToken,
  seedDefaultTenant,
  tokenHeaders,
} from '@/__tests__/setup/apiTokens'
import * as allowlist from '@/lib/api-tokens/allowlist'
import { _impl } from '@/lib/auth/requireEnterprise'
import { _resetLicenseVerdictCache } from '@/lib/api-tokens/licenseGate'
import { _resetRateLimitCounters } from '@/lib/api-tokens/rateLimit'
import { invalidateTrustedProxiesCache } from '@/lib/net/clientIp'
import { getPrincipal, getTokenPrincipalContext } from './principal'

beforeEach(async () => {
  vi.clearAllMocks()
  vi.restoreAllMocks()
  _resetLicenseVerdictCache()
  _resetRateLimitCounters()
  vi.spyOn(_impl, 'getServerLicense').mockResolvedValue(ENTERPRISE_WITH_API_ACCESS)
  getServerSessionMock.mockResolvedValue(null)
  invalidateTrustedProxiesCache()
  await truncate(['api_tokens', 'users', 'tenants', 'security_policies'])
  await seedDefaultTenant()
})

function setHeaders(h: Headers) {
  headersMock.mockResolvedValue(h)
}

describe('getPrincipal, session fallback (step 2)', () => {
  it('returns ok without principal when there is no Bearer and no session', async () => {
    setHeaders(new Headers())
    const result = await getPrincipal()
    expect(result).toEqual({ ok: true })
  })

  it('returns a session principal from getServerSession', async () => {
    setHeaders(new Headers())
    getServerSessionMock.mockResolvedValue({
      user: { id: 'user-1', email: 'a@b.c', tenantId: 'tenant-x' },
    })
    const result = await getPrincipal()
    expect(result.ok).toBe(true)
    expect(result.principal).toEqual({
      kind: 'session', userId: 'user-1', userEmail: 'a@b.c', tenantId: 'tenant-x', connectionIds: null,
    })
  })

  it('carries the pending 2FA enrollment of the session onto the principal', async () => {
    setHeaders(new Headers())
    getServerSessionMock.mockResolvedValue({
      user: { id: 'user-1', email: 'a@b.c', tenantId: 'tenant-x', mustEnroll2fa: true },
    })
    const result = await getPrincipal()
    expect(result.ok).toBe(true)
    expect(result.principal?.mustEnroll2fa).toBe(true)
  })

  it('falls back to the provider (default) tenant when the session carries no tenantId', async () => {
    setHeaders(new Headers())
    getServerSessionMock.mockResolvedValue({ user: { id: 'user-1', email: 'a@b.c' } })
    const result = await getPrincipal()
    expect(result.principal?.tenantId).toBe('default')
  })
})

describe('getPrincipal, one identity per request', () => {
  const signedIn = { user: { id: 'user-1', email: 'a@b.c', tenantId: 'tenant-x' } }
  const sessionHeaders = () => new Headers({ cookie: 'theme=dark; next-auth.session-token=abc' })

  it('keeps the identity the request started with when its session ends before the request does', async () => {
    setHeaders(sessionHeaders())
    getServerSessionMock.mockResolvedValueOnce(signedIn).mockResolvedValue(null)

    const first = await getPrincipal()
    const second = await getPrincipal()

    expect(first.principal?.tenantId).toBe('tenant-x')
    expect(second).toEqual(first)
  })

  it('does not carry the identity over to another request', async () => {
    setHeaders(sessionHeaders())
    getServerSessionMock.mockResolvedValueOnce(signedIn).mockResolvedValue(null)
    await getPrincipal()

    setHeaders(sessionHeaders())
    expect((await getPrincipal()).principal).toBeUndefined()
  })

  it('keeps no memory of an unanswered session: a request that signs in is seen signed in', async () => {
    setHeaders(sessionHeaders())
    getServerSessionMock.mockResolvedValueOnce(null).mockResolvedValue(signedIn)

    expect((await getPrincipal()).principal).toBeUndefined()
    expect((await getPrincipal()).principal?.userId).toBe('user-1')
  })

  it.each([
    'next-auth.session-token=abc',
    '__Secure-next-auth.session-token=abc',
    'a=b; next-auth.session-token.0=abc; next-auth.session-token.1=def',
  ])('says so when the request carries a session cookie that no longer opens a session (%s)', async cookie => {
    setHeaders(new Headers({ cookie }))
    expect(await getPrincipal()).toEqual({ ok: true, sessionEnded: true })
  })

  it('says nothing for a request without a session cookie', async () => {
    setHeaders(new Headers({ cookie: 'theme=dark; next-auth.csrf-token=x' }))
    expect(await getPrincipal()).toEqual({ ok: true })
  })
})

describe('getPrincipal, fail-closed internal headers (step 3)', () => {
  it('rejects 401 when a Bearer pxc_ arrives without x-pxc-* headers', async () => {
    const { secret } = await seedApiToken()
    setHeaders(new Headers({ authorization: `Bearer ${secret}` }))
    const result = await getPrincipal()
    expect(result.ok).toBe(false)
    expect(result.rejection?.status).toBe(401)
    expect(result.rejection?.body).toEqual({ error: 'Invalid or expired API token' })
    expect(result.rejection?.headers).toEqual({ 'WWW-Authenticate': 'Bearer realm="proxcenter"' })
    expect(getServerSessionMock).not.toHaveBeenCalled()
  })

  it('rejects 401 on an unknown x-pxc-entry', async () => {
    const { secret } = await seedApiToken()
    setHeaders(tokenHeaders(secret, 'not-an-entry', '/api/v1/vms'))
    const result = await getPrincipal()
    expect(result.ok).toBe(false)
    expect(result.rejection?.status).toBe(401)
  })

  it('rejects 401 when x-pxc-path disagrees with the designated entry (step 10)', async () => {
    const { secret } = await seedApiToken()
    setHeaders(tokenHeaders(secret, 'vms-list', '/api/v1/storage'))
    const result = await getPrincipal()
    expect(result.rejection?.status).toBe(401)
  })
})

describe('getPrincipal, method check (step 4)', () => {
  it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])('rejects %s on a GET entry with 405 before any scope logic', async (method) => {
    const { secret } = await seedApiToken()
    setHeaders(tokenHeaders(secret, 'vms-list', '/api/v1/vms', method))
    const result = await getPrincipal()
    expect(result.rejection?.status).toBe(405)
    expect(result.rejection?.body).toEqual({ error: 'Method not allowed for this API token route', method })
    expect(result.rejection?.headers).toEqual({ Allow: 'GET, HEAD' })
  })

  it('write methods get 405, not 403, even when the token is also out of scope (precedence)', async () => {
    const { secret } = await seedApiToken({ scopes: ['storage:read'] })
    setHeaders(tokenHeaders(secret, 'vms-list', '/api/v1/vms', 'POST'))
    const result = await getPrincipal()
    expect(result.rejection?.status).toBe(405)
  })

  it('accepts HEAD', async () => {
    const { secret } = await seedApiToken()
    setHeaders(tokenHeaders(secret, 'vms-list', '/api/v1/vms', 'HEAD'))
    expect((await getPrincipal()).ok).toBe(true)
  })

  it('lets a POST entry called with POST past step 4 (proves step 4 let it through: the unknown token then fails with 401)', async () => {
    const postEntry = { id: 'test-post', method: 'POST', pattern: '/api/v1/test-post', requiredScopes: [] }
    const spy = vi.spyOn(allowlist, 'getAllowlistEntryById').mockImplementation(id =>
      id === 'test-post' ? (postEntry as any) : null,
    )
    setHeaders(tokenHeaders('pxc_' + 'a'.repeat(40), 'test-post', '/api/v1/test-post', 'POST'))
    const result = await getPrincipal()
    expect(spy).toHaveBeenCalled()
    expect(result.rejection?.status).toBe(401)
    expect(result.rejection?.body).toEqual({ error: 'Invalid or expired API token' })
  })

  it('accepts a valid token on a POST entry called with POST', async () => {
    const postEntry = { id: 'test-post', method: 'POST', pattern: '/api/v1/test-post', requiredScopes: [] }
    vi.spyOn(allowlist, 'getAllowlistEntryById').mockImplementation(id =>
      id === 'test-post' ? (postEntry as any) : null,
    )
    const { secret } = await seedApiToken()
    setHeaders(tokenHeaders(secret, 'test-post', '/api/v1/test-post', 'POST'))
    expect((await getPrincipal()).ok).toBe(true)
  })

  it('lists every method of the path (plus HEAD) in the 405 Allow header', async () => {
    const getE = { id: 'multi-get', method: 'GET', pattern: '/api/v1/multi', requiredScopes: [] }
    const postE = { id: 'multi-post', method: 'POST', pattern: '/api/v1/multi', requiredScopes: [] }
    allowlist.PUBLIC_API_ALLOWLIST.push(getE as any, postE as any)
    try {
      vi.spyOn(allowlist, 'getAllowlistEntryById').mockImplementation(id => (id === 'multi-get' ? (getE as any) : null))
      const { secret } = await seedApiToken()
      setHeaders(tokenHeaders(secret, 'multi-get', '/api/v1/multi', 'PUT'))
      const result = await getPrincipal()
      expect(result.rejection?.status).toBe(405)
      expect(result.rejection?.headers).toEqual({ Allow: 'GET, POST, HEAD' })
    } finally {
      allowlist.PUBLIC_API_ALLOWLIST.splice(-2, 2)
    }
  })

  it('answers 405 with Allow: POST to a GET on a POST-only entry', async () => {
    const postE = { id: 'only-post', method: 'POST', pattern: '/api/v1/only-post', requiredScopes: [] }
    allowlist.PUBLIC_API_ALLOWLIST.push(postE as any)
    try {
      vi.spyOn(allowlist, 'getAllowlistEntryById').mockImplementation(id => (id === 'only-post' ? (postE as any) : null))
      const { secret } = await seedApiToken()
      setHeaders(tokenHeaders(secret, 'only-post', '/api/v1/only-post', 'GET'))
      const result = await getPrincipal()
      expect(result.rejection?.status).toBe(405)
      expect(result.rejection?.headers).toEqual({ Allow: 'POST' })
    } finally {
      allowlist.PUBLIC_API_ALLOWLIST.splice(-1, 1)
    }
  })

  it('exposes the token creator as principal.creatorUserId', async () => {
    const now = new Date()
    await prismaTest.user.create({
      data: { id: 'u1', email: 'u1@example.com', createdAt: now, updatedAt: now },
    })
    const { secret } = await seedApiToken({ createdByUserId: 'u1' })
    setHeaders(tokenHeaders(secret, 'vms-list', '/api/v1/vms'))
    expect((await getPrincipal()).principal?.creatorUserId).toBe('u1')
  })
})

describe('getPrincipal, token validation (steps 5-7)', () => {
  describe('a service account token (#1404)', () => {
    async function seedAccount(opts: { enabled?: boolean; serviceAccount?: boolean } = {}) {
      const now = new Date()
      await prismaTest.user.create({ data: { id: 'human', email: 'human@example.com', createdAt: now, updatedAt: now } })
      await prismaTest.user.create({
        data: {
          id: 'sa1', email: 'sa1@service-account.invalid', name: 'ci', createdAt: now, updatedAt: now,
          serviceAccount: opts.serviceAccount ?? true, enabled: opts.enabled ?? true, password: null,
        },
      })
      return seedApiToken({ createdByUserId: 'human', serviceAccountId: 'sa1' })
    }

    it('takes the rights of its service account, not of its creator', async () => {
      const { secret } = await seedAccount()
      setHeaders(tokenHeaders(secret, 'vms-list', '/api/v1/vms'))
      const { principal } = await getPrincipal()
      expect(principal?.creatorUserId).toBe('sa1')
      expect(principal?.serviceAccountId).toBe('sa1')
    })

    it('stops at once when its service account is disabled: 401 like an unknown token', async () => {
      const { secret } = await seedAccount({ enabled: false })
      setHeaders(tokenHeaders(secret, 'vms-list', '/api/v1/vms'))
      const result = await getPrincipal()
      expect(result.ok).toBe(false)
      expect(result.rejection?.status).toBe(401)
      expect(result.rejection?.body).toEqual({ error: 'Invalid or expired API token' })
    })

    it('is refused when the account it names is not a service account', async () => {
      const { secret } = await seedAccount({ serviceAccount: false })
      setHeaders(tokenHeaders(secret, 'vms-list', '/api/v1/vms'))
      expect((await getPrincipal()).rejection?.status).toBe(401)
    })

    it('keeps a human-created token on its creator, with no service account', async () => {
      const now = new Date()
      await prismaTest.user.create({ data: { id: 'u2', email: 'u2@example.com', createdAt: now, updatedAt: now } })
      const { secret } = await seedApiToken({ createdByUserId: 'u2' })
      setHeaders(tokenHeaders(secret, 'vms-list', '/api/v1/vms'))
      const { principal } = await getPrincipal()
      expect(principal?.creatorUserId).toBe('u2')
      expect(principal?.serviceAccountId).toBeNull()
    })
  })

  it('resolves a valid token into a token principal with expanded scopes', async () => {
    const { id, secret } = await seedApiToken({ scopes: ['vms:read', 'nodes:read'], connectionIds: ['conn-a'] })
    setHeaders(tokenHeaders(secret, 'vms-list', '/api/v1/vms'))
    const result = await getPrincipal()
    expect(result.ok).toBe(true)
    expect(result.principal?.kind).toBe('token')
    expect(result.principal?.tokenId).toBe(id)
    expect(result.principal?.tenantId).toBe('default')
    expect(result.principal?.permissions).toEqual(new Set(['vm.view', 'node.view', 'connection.view']))
    expect(result.principal?.scopes).toEqual(['vms:read', 'nodes:read'])
    expect(result.principal?.connectionIds).toEqual(['conn-a'])
  })

  it('rejects 401 on unknown prefix, wrong hash, revoked and expired (same body, no oracle)', async () => {
    const { secret } = await seedApiToken()
    const wrong = secret.slice(0, -2) + 'zz'
    // 'pxc_x' is too short to even carry a prefix (extractTokenPrefix null).
    for (const bad of [`pxc_${'Q'.repeat(43)}`, wrong, 'pxc_x']) {
      setHeaders(tokenHeaders(bad, 'vms-list', '/api/v1/vms'))
      const r = await getPrincipal()
      expect(r.rejection?.status).toBe(401)
      expect(r.rejection?.body).toEqual({ error: 'Invalid or expired API token' })
    }
    const revoked = await seedApiToken({ revokedAt: new Date() })
    setHeaders(tokenHeaders(revoked.secret, 'vms-list', '/api/v1/vms'))
    expect((await getPrincipal()).rejection?.status).toBe(401)
    const expired = await seedApiToken({ expiresAt: new Date(Date.now() - 1000) })
    setHeaders(tokenHeaders(expired.secret, 'vms-list', '/api/v1/vms'))
    expect((await getPrincipal()).rejection?.status).toBe(401)
  })

  it('treats a malformed (non-array) scopes column as an empty scope set rather than throwing', async () => {
    // scopes is a Prisma Json column: the type system does not guarantee it
    // holds an array. A corrupted row (or a future migration bug) must
    // still resolve to a token principal with zero permissions, not crash.
    const { secret } = await seedApiToken()
    await prismaTest.apiToken.update({
      where: { tokenPrefix: (secret.match(/^pxc_.{8}/) as RegExpMatchArray)[0] },
      data: { scopes: {} },
    })
    setHeaders(tokenHeaders(secret, 'public-health', '/api/v1/public/health'))
    const result = await getPrincipal()
    expect(result.ok).toBe(true)
    expect(result.principal?.scopes).toEqual([])
    expect(result.principal?.permissions).toEqual(new Set())
  })

  it('rejects 403 when the token tenant is disabled, never a fallback to default', async () => {
    const now = new Date()
    await prismaTest.tenant.create({
      // operatingModel: non-default tenants must carry one (CHECK
      // tenant_default_has_no_model, msp_alpha1_schema migration).
      data: { id: 'dead', slug: 'dead', name: 'Dead', enabled: false, operatingModel: 'iaas', createdAt: now, updatedAt: now },
    })
    const { secret } = await seedApiToken({ tenantId: 'dead' })
    setHeaders(tokenHeaders(secret, 'vms-list', '/api/v1/vms'))
    const result = await getPrincipal()
    expect(result.rejection?.status).toBe(403)
    expect(result.rejection?.body).toEqual({ error: 'API token tenant is disabled or missing' })
  })
})

describe('getPrincipal, license (step 8, D6)', () => {
  it('rejects 403 unlicensed when the option is absent (fail-closed)', async () => {
    vi.spyOn(_impl, 'getServerLicense').mockResolvedValue({
      ...ENTERPRISE_WITH_API_ACCESS, options: [],
    })
    _resetLicenseVerdictCache()
    const { secret } = await seedApiToken()
    setHeaders(tokenHeaders(secret, 'vms-list', '/api/v1/vms'))
    const result = await getPrincipal()
    expect(result.rejection?.status).toBe(403)
    expect(result.rejection?.body).toEqual({ error: 'Feature not licensed', feature: 'api_access' })
  })

  // roadmap#208: the real license call builds its orchestrator headers, and
  // the actor headers used to resolve the principal again, which reached
  // step 8 again with the verdict still uncached: an endless async loop.
  it('settles against the real license call, without re-entering the principal resolution', async () => {
    vi.restoreAllMocks()
    _resetLicenseVerdictCache()
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      new Response(JSON.stringify({ licensed: true, edition: 'enterprise', options: ['api_access'] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    )
    vi.stubGlobal('fetch', fetchMock)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const { secret } = await seedApiToken()
      setHeaders(tokenHeaders(secret, 'vms-list', '/api/v1/vms'))
      const result = await Promise.race([
        getPrincipal({ recordUsage: true }),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('getPrincipal did not settle')), 3000)
        }),
      ])
      expect(result.ok).toBe(true)
      expect(result.principal?.kind).toBe('token')
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const sent = fetchMock.mock.calls[0][1]?.headers as Record<string, string>
      expect(Object.keys(sent)).not.toContain('X-ProxCenter-Actor-Email')
      expect(Object.keys(sent)).not.toContain('X-ProxCenter-Actor-Id')
    } finally {
      clearTimeout(timer)
      vi.unstubAllGlobals()
    }
  })
})

describe('getPrincipal, quota and scopes (steps 9-10)', () => {
  it('counts quota only with recordUsage and returns 429 with headers on overflow', async () => {
    const { secret } = await seedApiToken({ rateLimitPerMin: 2 })
    setHeaders(tokenHeaders(secret, 'vms-list', '/api/v1/vms'))
    expect((await getPrincipal({ recordUsage: true })).rateLimit?.remaining).toBe(1)
    expect((await getPrincipal({ recordUsage: true })).rateLimit?.remaining).toBe(0)
    const denied = await getPrincipal({ recordUsage: true })
    expect(denied.rejection?.status).toBe(429)
    expect(denied.rejection?.body).toEqual({
      error: 'Rate limit exceeded',
      retryAfter: (denied.rejection?.body as any).retryAfter,
    })
    expect(denied.rejection?.headers?.['Retry-After']).toBeDefined()
    expect(denied.rejection?.headers?.['RateLimit-Remaining']).toBe('0')
    // Identity calls (no recordUsage) never consume quota:
    expect((await getPrincipal()).ok).toBe(true)
  })

  it('counts writes in their own bucket, separate from the read bucket', async () => {
    const postE = { id: 'quota-post', method: 'POST', pattern: '/api/v1/quota-post', requiredScopes: [] }
    allowlist.PUBLIC_API_ALLOWLIST.push(postE as any)
    try {
      const realLookup = allowlist.getAllowlistEntryById
      vi.spyOn(allowlist, 'getAllowlistEntryById').mockImplementation(id =>
        id === 'quota-post' ? (postE as any) : realLookup(id),
      )
      const { secret } = await seedApiToken({ rateLimitPerMin: 600, writeRateLimitPerMin: 2 })
      setHeaders(tokenHeaders(secret, 'quota-post', '/api/v1/quota-post', 'POST'))
      expect((await getPrincipal({ recordUsage: true })).rateLimit?.limit).toBe(2)
      expect((await getPrincipal({ recordUsage: true })).ok).toBe(true)
      const denied = await getPrincipal({ recordUsage: true })
      expect(denied.rejection?.status).toBe(429)
      expect(denied.rejection?.headers?.['RateLimit-Limit']).toBe('2')

      setHeaders(tokenHeaders(secret, 'vms-list', '/api/v1/vms'))
      const read = await getPrincipal({ recordUsage: true })
      expect(read.ok).toBe(true)
      expect(read.rateLimit?.limit).toBe(600)
    } finally {
      allowlist.PUBLIC_API_ALLOWLIST.splice(-1, 1)
    }
  })

  it('quota is consumed by every authenticated call BEFORE the scope check', async () => {
    const { secret } = await seedApiToken({ scopes: ['storage:read'], rateLimitPerMin: 1 })
    setHeaders(tokenHeaders(secret, 'vms-list', '/api/v1/vms'))
    const first = await getPrincipal({ recordUsage: true })
    expect(first.rejection?.status).toBe(403) // out-of-scope, but quota spent
    const second = await getPrincipal({ recordUsage: true })
    expect(second.rejection?.status).toBe(429)
  })

  it('rejects 403 out-of-scope with the spec body when no requiredScope is held', async () => {
    const { secret } = await seedApiToken({ scopes: ['storage:read'] })
    setHeaders(tokenHeaders(secret, 'vms-list', '/api/v1/vms'))
    const result = await getPrincipal()
    expect(result.rejection?.status).toBe(403)
    expect(result.rejection?.body).toEqual({
      error: 'Token holds none of the required scopes',
      requiredScopes: ['vms:read'],
      route: '/api/v1/vms',
    })
  })

  it('a refusal after the token is identified names the token and its tenant (audit attribution, never the body)', async () => {
    const { id, secret } = await seedApiToken({ scopes: ['storage:read'] })
    setHeaders(tokenHeaders(secret, 'vms-list', '/api/v1/vms'))
    const result = await getPrincipal()
    expect(result.rejection?.status).toBe(403)
    expect(result.rejection?.tokenId).toBe(id)
    expect(result.rejection?.tenantId).toBe('default')
    expect(JSON.stringify(result.rejection?.body)).not.toContain(id)
  })

  it('an unknown token is refused unattributed', async () => {
    const { secret } = await seedApiToken({ revokedAt: new Date() })
    setHeaders(tokenHeaders(secret, 'vms-list', '/api/v1/vms'))
    const result = await getPrincipal()
    expect(result.rejection?.status).toBe(401)
    expect(result.rejection?.tokenId).toBeUndefined()
    expect(result.rejection?.tenantId).toBeUndefined()
  })

  it('anyOf: a token holding only ONE of several acceptable scopes is admitted', async () => {
    // public-metrics lists nodes:read, vms:read AND backups:read; holding a
    // single one must yield a (filtered) 200 downstream, never a 403.
    const { secret } = await seedApiToken({ scopes: ['vms:read'] })
    setHeaders(tokenHeaders(secret, 'public-metrics', '/api/v1/public/metrics'))
    const result = await getPrincipal()
    expect(result.ok).toBe(true)
    expect(result.principal?.kind).toBe('token')
  })

  it('anyOf: a token holding NONE of nodes:read/vms:read/backups:read gets 403 on public-metrics', async () => {
    // The mirror case of the admission test above, on the SAME entry: this
    // is the security-sensitive path (the most-exposed public endpoint of
    // this feature) and must not be assumed proven by a test against an
    // unrelated entry (vms-list) or by the route-level test suite, which
    // mocks this guard as a pass-through and cannot exercise it.
    const { secret } = await seedApiToken({ scopes: ['storage:read'] })
    setHeaders(tokenHeaders(secret, 'public-metrics', '/api/v1/public/metrics'))
    const result = await getPrincipal()
    expect(result.ok).toBe(false)
    expect(result.rejection?.status).toBe(403)
    expect(result.rejection?.body).toEqual({
      error: 'Token holds none of the required scopes',
      requiredScopes: ['nodes:read', 'vms:read', 'backups:read'],
      route: '/api/v1/public/metrics',
    })
  })

  it('empty requiredScopes (health) admits any valid token', async () => {
    const { secret } = await seedApiToken({ scopes: ['storage:read'] })
    setHeaders(tokenHeaders(secret, 'public-health', '/api/v1/public/health'))
    expect((await getPrincipal()).ok).toBe(true)
  })
})

describe('getPrincipal, last_used (step 11, D5)', () => {
  it('touches last_used_at/ip only with recordUsage', async () => {
    const { id, secret } = await seedApiToken()
    const h = tokenHeaders(secret, 'vms-list', '/api/v1/vms')
    h.set('x-forwarded-for', '203.0.113.9')
    setHeaders(h)
    await getPrincipal()
    expect((await prismaTest.apiToken.findUnique({ where: { id } }))?.lastUsedAt).toBeNull()
    await getPrincipal({ recordUsage: true })
    const row = await prismaTest.apiToken.findUnique({ where: { id } })
    expect(row?.lastUsedAt).not.toBeNull()
    expect(row?.lastUsedIp).toBe('203.0.113.9')
  })

  it('records the hop the trusted proxy appended as last_used_ip, never a forged first hop', async () => {
    const { id, secret } = await seedApiToken()
    const h = tokenHeaders(secret, 'vms-list', '/api/v1/vms')
    h.set('x-forwarded-for', '6.6.6.6, 203.0.113.9')
    setHeaders(h)
    await getPrincipal({ recordUsage: true })
    expect((await prismaTest.apiToken.findUnique({ where: { id } }))?.lastUsedIp).toBe('203.0.113.9')
  })

  it('records a null last_used_ip when the client IP cannot be resolved', async () => {
    await prismaTest.securityPolicy.create({
      data: { id: 'default', tenantId: 'default', loginTrustedProxies: 2, updatedAt: new Date() },
    })
    const { id, secret } = await seedApiToken()
    const h = tokenHeaders(secret, 'vms-list', '/api/v1/vms')
    h.set('x-forwarded-for', '203.0.113.9')
    setHeaders(h)
    await getPrincipal({ recordUsage: true })
    const row = await prismaTest.apiToken.findUnique({ where: { id } })
    expect(row?.lastUsedAt).not.toBeNull()
    expect(row?.lastUsedIp).toBeNull()
  })
})

describe('getTokenPrincipalContext', () => {
  it('is inert without a Bearer', async () => {
    setHeaders(new Headers())
    expect(await getTokenPrincipalContext()).toEqual({ rejected: false })
  })

  it('rejects (never a session fallback) on an invalid Bearer', async () => {
    setHeaders(new Headers({ authorization: 'Bearer pxc_definitely-not-a-token' }))
    const ctx = await getTokenPrincipalContext()
    expect(ctx.rejected).toBe(true)
    expect(ctx.rejection?.status).toBe(401)
  })

  it('exposes the token principal on a valid call', async () => {
    const { id, secret } = await seedApiToken()
    setHeaders(tokenHeaders(secret, 'vms-list', '/api/v1/vms'))
    const ctx = await getTokenPrincipalContext()
    expect(ctx.rejected).toBe(false)
    expect(ctx.principal?.tokenId).toBe(id)
  })
})
