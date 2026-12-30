import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ findMany: vi.fn(), updateMany: vi.fn(), create: vi.fn(), findFirst: vi.fn() }))
vi.mock('@/lib/db/prisma', () => ({
  prisma: { kubernetesRelayToken: { findMany: (...a: unknown[]) => m.findMany(...a), updateMany: (...a: unknown[]) => m.updateMany(...a), create: (...a: unknown[]) => m.create(...a), findFirst: (...a: unknown[]) => m.findFirst(...a) } },
}))
vi.mock('@/lib/orchestrator/url', () => ({ ORCHESTRATOR_URL: 'http://orch.test' }))
vi.mock('@/lib/orchestrator/headers', () => ({ orchestratorServiceHeaders: (extra: Record<string, string>) => ({ ...extra, 'X-API-Key': 'k' }) }))

import { endRelayCalls, generateRelayToken, getRelayToken, hashRelayToken, issueRelayToken, looksLikeRelayToken, revokeRelayTokens } from './tokens'
import { hashApiToken } from '@/lib/api-tokens/tokenCrypto'

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.stubEnv('APP_SECRET', 'secret')
  for (const f of Object.values(m)) f.mockReset()
  fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ closed: 2 }) }))
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('relay tokens', () => {
  it('are pxck_ and 32 random bytes, shown by their prefix, kept as an HMAC of their own domain', () => {
    const t = generateRelayToken()
    expect(t.secret).toMatch(/^pxck_[A-Za-z0-9_-]{43}$/)
    expect(t.prefix).toBe(t.secret.slice(0, 13))
    expect(t.hash).toBe(hashRelayToken(t.secret))
    expect(t.hash).toMatch(/^[0-9a-f]{64}$/)
    // The same string would never hash like an API token.
    expect(hashRelayToken(t.secret)).not.toBe(hashApiToken(t.secret))
    expect(generateRelayToken().secret).not.toBe(t.secret)
  })

  it('need APP_SECRET to be hashed', () => {
    vi.stubEnv('APP_SECRET', '')
    expect(() => hashRelayToken('pxck_x')).toThrow(/APP_SECRET/)
  })

  it.each([
    [`pxck_${'a'.repeat(43)}`, true],
    [`pxc_${'a'.repeat(43)}`, false],
    ['pxck_short', false],
    [`pxck_${'a'.repeat(200)}`, false],
    [`pxck_${'a'.repeat(40)}!!!`, false],
  ])('%s has the shape of a token: %s', (s, ok) => expect(looksLikeRelayToken(s)).toBe(ok))
})

describe('endRelayCalls', () => {
  it('asks the orchestrator to end the calls, in batches of 1000', async () => {
    const ids = Array.from({ length: 1500 }, (_, i) => `t${i}`)
    expect(await endRelayCalls(ids)).toBe(4)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('http://orch.test/api/v1/k8s/relay/revoke')
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>)['X-API-Key']).toBe('k')
    expect(JSON.parse(String(init.body)).tokenIds).toHaveLength(1000)
  })

  it('returns null when the orchestrator cannot be told, and asks nothing for no token', async () => {
    expect(await endRelayCalls([])).toBe(0)
    expect(fetchMock).not.toHaveBeenCalled()
    fetchMock.mockResolvedValueOnce({ ok: false, json: async () => ({}) })
    expect(await endRelayCalls(['a'])).toBeNull()
    fetchMock.mockRejectedValueOnce(new Error('down'))
    expect(await endRelayCalls(['a'])).toBeNull()
  })
})

describe('revokeRelayTokens', () => {
  it('takes back the live tokens only, then ends their calls', async () => {
    m.findMany.mockResolvedValue([{ id: 't1' }, { id: 't2' }])
    const r = await revokeRelayTokens({ clusterId: 'c1' }, 'relay off')
    expect(r).toEqual({ revoked: 2, callsEnded: 2 })
    const where = m.findMany.mock.calls[0][0].where
    expect(where).toMatchObject({ clusterId: 'c1', revokedAt: null })
    expect(where.expiresAt.gt).toBeInstanceOf(Date)
    expect(m.updateMany.mock.calls[0][0]).toMatchObject({ where: { id: { in: ['t1', 't2'] }, revokedAt: null }, data: { revokedReason: 'relay off', revokedBy: null } })
    await revokeRelayTokens({ id: 't1' }, 'revoked by an administrator', 'admin@lab')
    expect(m.updateMany.mock.calls[1][0].data.revokedBy).toBe('admin@lab')
    expect(JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body))).toEqual({ tokenIds: ['t1', 't2'] })
  })

  it('does nothing when no token is live', async () => {
    m.findMany.mockResolvedValue([])
    expect(await revokeRelayTokens({ userId: 'u1' }, 'x')).toEqual({ revoked: 0, callsEnded: 0 })
    expect(m.updateMany).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('issueRelayToken', () => {
  it('writes the hash only, for the lifetime asked, and takes back the tokens issued before it', async () => {
    const issuedAt = new Date()
    m.create.mockResolvedValue({ id: 'new', issuedAt })
    m.findMany.mockResolvedValue([{ id: 'old' }])
    const before = Date.now()
    const t = await issueRelayToken({ tenantId: 'acme', clusterId: 'c1', userId: 'u1', userEmail: 'a@b.c', ttlHours: 8 })
    const data = m.create.mock.calls[0][0].data
    expect(data.tokenHash).toBe(hashRelayToken(t.secret))
    expect(JSON.stringify(data)).not.toContain(t.secret)
    expect(data.expiresAt.getTime() - before).toBeGreaterThanOrEqual(8 * 3600_000 - 1000)
    expect(t.id).toBe('new')
    expect(m.findMany.mock.calls[0][0].where).toMatchObject({ clusterId: 'c1', userId: 'u1', id: { not: 'new' }, issuedAt: { lte: issuedAt } })
    expect(m.updateMany.mock.calls[0][0].data.revokedReason).toBe('replaced by a new token')
  })
})

describe('getRelayToken', () => {
  it('reads the live token, never its hash', async () => {
    m.findFirst.mockResolvedValue({ id: 't', userId: 'u1', userEmail: 'a@b.c', prefix: 'pxck_abcdefgh', issuedAt: new Date(0), expiresAt: new Date(1000), lastUsedAt: null, lastIp: null })
    const r = await getRelayToken('c1', 'u1')
    expect(r).toEqual({ id: 't', userId: 'u1', userEmail: 'a@b.c', prefix: 'pxck_abcdefgh', issuedAt: new Date(0).toISOString(), expiresAt: new Date(1000).toISOString(), lastUsedAt: null, lastIp: null })
    expect(m.findFirst.mock.calls[0][0].select.tokenHash).toBeUndefined()
    m.findFirst.mockResolvedValue(null)
    expect(await getRelayToken('c1', 'u1')).toBeNull()
  })
})

describe('hashRelayToken pepper (roadmap#311)', () => {
  it('uses the stored pepper, and APP_SECRET while none is stored', async () => {
    const { createHmac } = await import('node:crypto')
    const { setKeyring } = await import('@/lib/crypto/keyring/state')
    vi.stubEnv('APP_SECRET', 'app-secret-pepper')
    setKeyring(new Map(), undefined, 'stored-pepper')
    expect(hashRelayToken('pxck_abc')).toBe(createHmac('sha256', 'stored-pepper').update('k8s-relay-token:pxck_abc', 'utf8').digest('hex'))
    setKeyring(new Map(), undefined, undefined)
    vi.unstubAllEnvs()
  })
})
