import { createHmac } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  token: vi.fn(), touch: vi.fn(), audit: vi.fn(), cluster: vi.fn(), grants: vi.fn(), withCred: vi.fn(), ensureCluster: vi.fn(), ensureNs: vi.fn(), tenant: vi.fn(), member: vi.fn(),
}))
vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    kubernetesRelayToken: { findUnique: (...a: unknown[]) => m.token(...a), updateMany: (...a: unknown[]) => m.touch(...a) },
    kubernetesCluster: { findUnique: (...a: unknown[]) => m.cluster(...a) },
    tenant: { findUnique: (...a: unknown[]) => m.tenant(...a) },
  },
}))
vi.mock('@/lib/tenant', () => ({ userHasAccessToTenant: (...a: unknown[]) => m.member(...a) }))
vi.mock('@/lib/audit', () => ({ audit: (...a: unknown[]) => m.audit(...a) }))
vi.mock('../userAccess/service', () => ({ userGrants: (...a: unknown[]) => m.grants(...a) }))
vi.mock('../repository', () => ({ getClusterWithCredential: (...a: unknown[]) => m.withCred(...a) }))
vi.mock('../orchestrator', () => ({ credToInput: (a: unknown) => a }))
vi.mock('../server/relayBindings', () => ({
  ensureClusterBindings: (...a: unknown[]) => m.ensureCluster(...a),
  ensureNamespaceBinding: (...a: unknown[]) => m.ensureNs(...a),
}))

import { _resetBindingCache, _resetRefusalAudit, authorizeRelayCall, forgetClusterBindings } from './authorize'
import { deriveIdentityKey } from './identity'
import { hashRelayToken } from './tokens'

const TOKEN = `pxck_${'a'.repeat(43)}`
const NOW = Date.now()

const tokenRow = (over: Record<string, unknown> = {}) => ({
  id: 'tok1', tenantId: 'acme', clusterId: 'c1', userId: 'u1', expiresAt: new Date(NOW + 3600_000), revokedAt: null, lastUsedAt: null, lastIp: null,
  user: { email: 'Alice@Example.com', enabled: true, serviceAccount: false, totpEnabled: true }, ...over,
})

const ask = (over: Partial<{ token: string; clusterId: string; clientIp: string }> = {}) => authorizeRelayCall({ token: TOKEN, clusterId: 'c1', clientIp: '10.0.0.9', ...over })

function payloadOf(identity: string) {
  const [, payload, mac] = identity.split('.')
  expect(mac).toBe(createHmac('sha256', deriveIdentityKey('secret')).update(`v1.${payload}`).digest('base64url'))
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
}

beforeEach(() => {
  vi.stubEnv('APP_SECRET', 'secret')
  _resetBindingCache()
  _resetRefusalAudit()
  for (const f of Object.values(m)) f.mockReset()
  m.audit.mockResolvedValue('a1')
  m.token.mockResolvedValue(tokenRow())
  m.tenant.mockResolvedValue({ enabled: true })
  m.member.mockResolvedValue(true)
  m.touch.mockResolvedValue({ count: 1 })
  m.cluster.mockResolvedValue({ tenantId: 'acme', relayEnabled: true })
  m.grants.mockResolvedValue({ cluster: 'view', namespaces: { team: 'edit' } })
  m.withCred.mockResolvedValue({ row: { credentialVersion: 3 }, credential: { apiServerUrl: 'https://k' } })
  m.ensureCluster.mockResolvedValue({ ok: true, value: true })
  m.ensureNs.mockResolvedValue({ ok: true, value: true })
})

afterEach(() => vi.unstubAllEnvs())

describe('authorizeRelayCall identity key (roadmap#311)', () => {
  it('signs with a key derived from the stored pepper', async () => {
    const { setKeyring } = await import('@/lib/crypto/keyring/state')
    setKeyring(new Map(), undefined, 'stored-pepper')
    const res = await ask()
    setKeyring(new Map(), undefined, undefined)
    expect(res.ok).toBe(true)
    const [, payload, mac] = (res as { identity: string }).identity.split('.')
    expect(mac).toBe(createHmac('sha256', deriveIdentityKey('stored-pepper')).update(`v1.${payload}`).digest('base64url'))
  })
})

describe('authorizeRelayCall', () => {
  it('signs who the user is in the cluster: its name, the groups of its rights, the token and the client', async () => {
    const r = await ask()
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(m.token.mock.calls[0][0].where).toEqual({ tokenHash: hashRelayToken(TOKEN) })
    expect(m.grants).toHaveBeenCalledWith('u1', 'acme', 'c1')
    const id = payloadOf(r.identity)
    expect(id).toMatchObject({
      tid: 'tok1', uid: 'u1', email: 'Alice@Example.com', ten: 'acme', cid: 'c1', ip: '10.0.0.9',
      user: 'proxcenter:user:alice@example.com', groups: ['proxcenter:cluster-view', 'proxcenter:ns:team:edit'],
    })
    expect(id.exp - Math.floor(Date.now() / 1000)).toBeGreaterThan(100)
    expect(id.exp - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(120)
    expect(r.cacheMs).toBe(30_000)
  })

  it('makes sure of the bindings once per cluster, and again after the relay was turned off and on', async () => {
    await ask()
    expect(m.ensureCluster).toHaveBeenCalledTimes(1)
    expect(m.ensureNs).toHaveBeenCalledWith(expect.objectContaining({ clusterId: 'c1', credentialVersion: 3 }), 'team', 'edit')
    await ask()
    expect(m.ensureCluster).toHaveBeenCalledTimes(1)
    expect(m.ensureNs).toHaveBeenCalledTimes(1)
    expect(m.withCred).toHaveBeenCalledTimes(1)
    forgetClusterBindings('c1')
    await ask()
    expect(m.ensureCluster).toHaveBeenCalledTimes(2)
  })

  it('tries a namespace that does not exist yet again at the next call', async () => {
    m.ensureNs.mockResolvedValue({ ok: true, value: false })
    expect((await ask()).ok).toBe(true)
    await ask()
    expect(m.ensureNs).toHaveBeenCalledTimes(2)
  })

  it('refuses when the bindings cannot be written', async () => {
    m.ensureCluster.mockResolvedValue({ ok: false, errorCode: 'unreachable' })
    expect(await ask()).toMatchObject({ ok: false, status: 502 })
  })

  it.each([
    ['an unknown token', () => m.token.mockResolvedValue(null)],
    ['a token of another cluster', () => m.token.mockResolvedValue(tokenRow({ clusterId: 'c2' }))],
    ['a revoked token', () => m.token.mockResolvedValue(tokenRow({ revokedAt: new Date() }))],
    ['an expired token', () => m.token.mockResolvedValue(tokenRow({ expiresAt: new Date(NOW - 1) }))],
    ['a disabled account', () => m.token.mockResolvedValue(tokenRow({ user: { email: 'a@b.c', enabled: false, serviceAccount: false, totpEnabled: true } }))],
    ['a service account', () => m.token.mockResolvedValue(tokenRow({ user: { email: 'a@b.c', enabled: true, serviceAccount: true, totpEnabled: true } }))],
    ['an account without a second factor', () => m.token.mockResolvedValue(tokenRow({ user: { email: 'a@b.c', enabled: true, serviceAccount: false, totpEnabled: false } }))],
    ['a disabled tenant', () => m.tenant.mockResolvedValue({ enabled: false })],
    ['a tenant gone', () => m.tenant.mockResolvedValue(null)],
    ['a user who left the tenant', () => m.member.mockResolvedValue(false)],
    ['a cluster gone', () => m.cluster.mockResolvedValue(null)],
    ['a cluster now of another tenant', () => m.cluster.mockResolvedValue({ tenantId: 'other', relayEnabled: true })],
  ])('refuses %s as unauthorized, before reading any right', async (_n, setup) => {
    setup()
    expect(await ask()).toMatchObject({ ok: false, status: 401 })
    expect(m.grants).not.toHaveBeenCalled()
  })

  it('refuses without a lookup what is not a relay token, or without APP_SECRET', async () => {
    expect(await ask({ token: 'pxc_apitoken' })).toMatchObject({ ok: false, status: 401 })
    vi.stubEnv('APP_SECRET', '')
    expect(await ask()).toMatchObject({ ok: false, status: 401 })
    expect(m.token).not.toHaveBeenCalled()
  })

  it('refuses when the relay is off, and when the rights give nothing', async () => {
    m.cluster.mockResolvedValue({ tenantId: 'acme', relayEnabled: false })
    expect(await ask()).toMatchObject({ ok: false, status: 403 })
    m.cluster.mockResolvedValue({ tenantId: 'acme', relayEnabled: true })
    m.grants.mockResolvedValue({ cluster: null, namespaces: {} })
    expect(await ask()).toMatchObject({ ok: false, status: 403, message: expect.stringContaining('no access') })
    expect(m.ensureCluster).not.toHaveBeenCalled()
  })

  it('refuses rights over more namespaces than the orchestrator carries', async () => {
    const namespaces = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`ns${i}`, 'view']))
    m.grants.mockResolvedValue({ cluster: null, namespaces })
    expect(await ask()).toMatchObject({ ok: false, status: 403, message: expect.stringContaining('too many') })
  })

  it('writes the last use at most once a minute, or when the address changes', async () => {
    m.token.mockResolvedValue(tokenRow({ lastUsedAt: new Date(), lastIp: '10.0.0.9' }))
    await ask()
    expect(m.touch).not.toHaveBeenCalled()
    await ask({ clientIp: '10.0.0.10' })
    expect(m.touch).toHaveBeenCalledTimes(1)
    expect(m.touch.mock.calls[0][0].data.lastIp).toBe('10.0.0.10')
  })

  it('never lets the cache outlive the token', async () => {
    m.token.mockResolvedValue(tokenRow({ expiresAt: new Date(Date.now() + 5000) }))
    const r = await ask()
    expect(r.ok && r.cacheMs).toBeLessThanOrEqual(5000)
  })

  it('writes a refused known token to the audit log, once per ten minutes, and never an unknown one', async () => {
    m.token.mockResolvedValue(tokenRow({ revokedAt: new Date(NOW - 1000) }))
    expect((await ask()).ok).toBe(false)
    expect(await ask()).toMatchObject({ ok: false, status: 401 })
    expect(m.audit).toHaveBeenCalledTimes(1)
    expect(m.audit.mock.calls[0][0]).toMatchObject({
      action: 'kubectl.refused', category: 'k8s', resourceId: 'c1', status: 'failure',
      details: { tokenId: 'tok1', reason: 'revoked' }, userId: 'u1', tenantId: 'acme', ipAddress: '10.0.0.9',
    })

    _resetRefusalAudit()
    m.token.mockResolvedValue(tokenRow({ clusterId: 'c2' }))
    await ask()
    expect(m.audit.mock.calls[1][0].details.reason).toBe('another_cluster')

    _resetRefusalAudit()
    m.token.mockResolvedValue(tokenRow({ expiresAt: new Date(NOW - 1) }))
    await ask()
    expect(m.audit.mock.calls[2][0].details.reason).toBe('expired')

    _resetRefusalAudit()
    m.token.mockResolvedValue(tokenRow({ user: { email: 'a@b.c', enabled: false, serviceAccount: false, totpEnabled: true } }))
    await ask()
    expect(m.audit.mock.calls[3][0].details.reason).toBe('account')

    m.token.mockResolvedValue(null)
    await ask()
    expect(m.audit).toHaveBeenCalledTimes(4)
  })
})
