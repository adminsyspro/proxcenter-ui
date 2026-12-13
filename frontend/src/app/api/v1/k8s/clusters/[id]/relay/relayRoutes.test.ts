import { beforeEach, describe, expect, it, vi } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const m = vi.hoisted(() => ({
  view: vi.fn(), clusterPerm: vi.fn(), principal: vi.fn(), user: vi.fn(), reauth: vi.fn(), tenant: vi.fn(),
  grants: vi.fn(), limit: vi.fn(), get: vi.fn(), list: vi.fn(), issue: vi.fn(), revoke: vi.fn(), audit: vi.fn(),
  origin: vi.fn(), kubeconfig: vi.fn(), clusterFind: vi.fn(), clusterUpdate: vi.fn(), enable: vi.fn(), disable: vi.fn(),
}))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view', K8S_MANAGE: 'k8s.manage' } }))
vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    user: { findUnique: (...a: unknown[]) => m.user(...a) },
    kubernetesCluster: { findFirst: (...a: unknown[]) => m.clusterFind(...a), updateMany: (...a: unknown[]) => m.clusterUpdate(...a) },
  },
}))
vi.mock('@/lib/auth/principal', () => ({ getPrincipal: () => m.principal() }))
vi.mock('@/lib/auth/totp-admin', () => ({ verifyReauthCredentials: (...a: unknown[]) => m.reauth(...a) }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sClusterPermission: (...a: unknown[]) => m.clusterPerm(...a) }))
vi.mock('@/lib/k8s/requireK8sViewCluster', () => ({ requireK8sViewCluster: (...a: unknown[]) => m.view(...a) }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: () => m.tenant() }))
vi.mock('@/lib/k8s/userAccess/service', () => ({ userGrants: (...a: unknown[]) => m.grants(...a), getLimit: (...a: unknown[]) => m.limit(...a) }))
vi.mock('@/lib/k8s/relay/tokens', () => ({
  getRelayToken: (...a: unknown[]) => m.get(...a), listRelayTokens: (...a: unknown[]) => m.list(...a),
  issueRelayToken: (...a: unknown[]) => m.issue(...a), revokeRelayTokens: (...a: unknown[]) => m.revoke(...a),
}))
vi.mock('@/lib/k8s/relay/kubeconfig', () => ({ relayOrigin: () => m.origin(), buildRelayKubeconfig: (...a: unknown[]) => m.kubeconfig(...a) }))
vi.mock('@/lib/k8s/relay/settings', async (orig) => ({
  ...(await orig<typeof import('@/lib/k8s/relay/settings')>()),
  enableRelay: (...a: unknown[]) => m.enable(...a), disableRelay: (...a: unknown[]) => m.disable(...a),
}))
vi.mock('@/lib/audit', () => ({ audit: (...a: unknown[]) => m.audit(...a) }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_s: unknown, h: unknown) => h }))

import { DELETE, GET, POST } from './route'
import { PATCH } from './settings/route'

const params = { id: 'c1' }
const grants = { cluster: null, namespaces: { web: 'edit' } }
const denied = new Response(null, { status: 403 })
const row = (over: Record<string, unknown> = {}) => ({ id: 'c1', name: 'prod', relayEnabled: true, relayTtlHours: 8, relayRetentionDays: 90, ...over })
const issued = { id: 'tok1', secret: 'pxck_secret', prefix: 'pxck_secr', expiresAt: new Date('2026-12-13T20:00:00Z') }

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.view.mockResolvedValue({ ok: true, tenantId: 't1', cluster: row(), scope: { all: false } })
  m.clusterPerm.mockResolvedValue(denied)
  m.principal.mockResolvedValue({ ok: true, principal: { kind: 'session', userId: 'u1', tenantId: 't1' } })
  m.user.mockResolvedValue({ id: 'u1', email: 'ann@lab', password: 'hash', totpEnabled: true, enabled: true, serviceAccount: false })
  m.reauth.mockResolvedValue(true)
  m.tenant.mockResolvedValue({ ok: true, tenantId: 't1' })
  m.grants.mockResolvedValue(grants)
  m.limit.mockResolvedValue(null)
  m.get.mockResolvedValue(null)
  m.list.mockResolvedValue([])
  m.issue.mockResolvedValue(issued)
  m.revoke.mockResolvedValue({ revoked: 1, callsEnded: 2 })
  m.origin.mockReturnValue('https://pc.lab')
  m.kubeconfig.mockResolvedValue('apiVersion: v1')
  m.audit.mockResolvedValue('a1')
  m.clusterFind.mockResolvedValue({ name: 'prod', relayEnabled: false, relayTtlHours: 8, relayRetentionDays: 90 })
  m.enable.mockResolvedValue({ ok: true })
  m.disable.mockResolvedValue({ revoked: 3, bindingsRemoved: 4 })
})

describe('GET my relay access', () => {
  it('tells a project member what it would get, never the tokens of the others', async () => {
    const res = await callRoute(GET, { params })
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({
      enabled: true, ttlHours: 8, retentionDays: 90, https: true, twoFactor: true, passwordRequired: true, grants, limit: null, token: null, canManage: false, tokens: null,
    })
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(m.view).toHaveBeenCalledWith('c1', { projects: true })
    expect(m.list).not.toHaveBeenCalled()
  })

  it('lists every live token for an administrator of the cluster, and says when HTTPS is missing', async () => {
    m.clusterPerm.mockResolvedValue(null)
    m.list.mockResolvedValue([{ id: 't2' }])
    m.origin.mockReturnValue(null)
    expect(await readJson(await callRoute(GET, { params }))).toMatchObject({ canManage: true, tokens: [{ id: 't2' }], https: false })
  })

  it('is for a signed-in person only', async () => {
    m.principal.mockResolvedValue({ ok: true, principal: { kind: 'token', userId: 'u1' } })
    expect((await callRoute(GET, { params })).status).toBe(403)
  })
})

describe('POST a relay token', () => {
  it('asks both factors, then hands the kubeconfig once, for the lifetime of the cluster', async () => {
    const res = await callRoute(POST, { params, method: 'POST', body: { password: 'pw', totpCode: '123456' } })
    expect(res.status).toBe(201)
    expect(await readJson(res)).toEqual({ kubeconfig: 'apiVersion: v1', name: 'prod', expiresAt: issued.expiresAt.toISOString() })
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(m.reauth).toHaveBeenCalledWith('u1', 'hash', { password: 'pw', totpCode: '123456' })
    expect(m.issue).toHaveBeenCalledWith({ tenantId: 't1', clusterId: 'c1', userId: 'u1', userEmail: 'ann@lab', ttlHours: 8 })
    expect(m.kubeconfig).toHaveBeenCalledWith({ origin: 'https://pc.lab', clusterId: 'c1', clusterName: 'prod', token: 'pxck_secret' })
    const row = m.audit.mock.calls.at(-1)![0]
    expect(row).toMatchObject({ action: 'create', status: 'success', resourceType: 'kubernetesRelayToken' })
    expect(JSON.stringify(row)).not.toContain('pxck_secret')
  })

  it.each([
    ['the relay is off', () => m.view.mockResolvedValue({ ok: true, tenantId: 't1', cluster: row({ relayEnabled: false }) }), 403, 'disabled'],
    ['ProxCenter is not served over HTTPS', () => m.origin.mockReturnValue(null), 409, 'https_required'],
    ['the account has no second factor', () => m.user.mockResolvedValue({ id: 'u1', email: 'a', password: null, totpEnabled: false, enabled: true, serviceAccount: false }), 403, 'two_factor_required'],
    ['the factors are wrong', () => m.reauth.mockResolvedValue(false), 401, 'reauth_failed'],
    ['an administrator turned the access off', () => m.limit.mockResolvedValue('none'), 403, 'limited'],
    ['the rights give nothing', () => m.grants.mockResolvedValue({ cluster: null, namespaces: {} }), 403, 'no_rights'],
  ])('refuses when %s, audited', async (_n, setup, status, error) => {
    setup()
    const res = await callRoute(POST, { params, method: 'POST', body: { password: 'pw', totpCode: '1' } })
    expect(res.status).toBe(status)
    expect(await readJson(res)).toEqual({ error })
    expect(m.issue).not.toHaveBeenCalled()
    expect(m.audit.mock.calls.at(-1)![0]).toMatchObject({ status: 'failure', details: { error } })
  })
})

describe('DELETE a relay token', () => {
  it("takes the caller's own back and ends its calls", async () => {
    const res = await callRoute(DELETE, { params, method: 'DELETE' })
    expect(await readJson(res)).toEqual({ revoked: true, callsEnded: 2 })
    expect(m.revoke).toHaveBeenCalledWith({ clusterId: 'c1', tenantId: 't1', userId: 'u1' }, 'revoked by its user', 'ann@lab')
  })

  it("takes another user's back for an administrator of the cluster only", async () => {
    expect((await callRoute(DELETE, { params, method: 'DELETE', searchParams: { user: 'u2' } })).status).toBe(403)
    expect(m.revoke).not.toHaveBeenCalled()
    m.clusterPerm.mockResolvedValue(null)
    expect((await callRoute(DELETE, { params, method: 'DELETE', searchParams: { user: 'u2' } })).status).toBe(200)
    expect(m.revoke).toHaveBeenCalledWith({ clusterId: 'c1', tenantId: 't1', userId: 'u2' }, 'revoked by an administrator', 'ann@lab')
  })

  it('says when there was no token', async () => {
    m.revoke.mockResolvedValue({ revoked: 0, callsEnded: 0 })
    expect((await callRoute(DELETE, { params, method: 'DELETE' })).status).toBe(404)
  })
})

describe('PATCH the relay settings', () => {
  it('is for an administrator of the cluster', async () => {
    expect((await callRoute(PATCH, { params, method: 'PATCH', body: { enabled: true } })).status).toBe(403)
    expect(m.enable).not.toHaveBeenCalled()
  })

  it('turns the relay on after the cluster checks, and says why it could not', async () => {
    m.clusterPerm.mockResolvedValue(null)
    expect(await readJson(await callRoute(PATCH, { params, method: 'PATCH', body: { enabled: true } }))).toEqual({ enabled: true, ttlHours: 8, retentionDays: 90 })
    expect(m.enable).toHaveBeenCalledWith('t1', 'c1')
    m.enable.mockResolvedValue({ ok: false, error: 'impersonate_forbidden' })
    const res = await callRoute(PATCH, { params, method: 'PATCH', body: { enabled: true } })
    expect(res.status).toBe(409)
    expect(await readJson(res)).toEqual({ error: 'impersonate_forbidden' })
    expect(m.audit.mock.calls.at(-1)![0]).toMatchObject({ status: 'failure', errorMessage: 'impersonate_forbidden' })
  })

  it('turns it off: every token taken back, bindings deleted', async () => {
    m.clusterPerm.mockResolvedValue(null)
    m.clusterFind.mockResolvedValue({ name: 'prod', relayEnabled: true, relayTtlHours: 8, relayRetentionDays: 90 })
    expect(await readJson(await callRoute(PATCH, { params, method: 'PATCH', body: { enabled: false } }))).toEqual({ enabled: false, ttlHours: 8, retentionDays: 90, revoked: 3, bindingsRemoved: 4 })
    expect(m.disable).toHaveBeenCalledWith('t1', 'c1')
  })

  it('sets the lifetime and the retention within their bounds', async () => {
    m.clusterPerm.mockResolvedValue(null)
    expect(await readJson(await callRoute(PATCH, { params, method: 'PATCH', body: { ttlHours: 4, retentionDays: 30 } }))).toEqual({ enabled: false, ttlHours: 4, retentionDays: 30 })
    expect(m.clusterUpdate).toHaveBeenCalledWith({ where: { id: 'c1', tenantId: 't1' }, data: { relayTtlHours: 4, relayRetentionDays: 30 } })
    expect(m.enable).not.toHaveBeenCalled()
    for (const body of [{ ttlHours: 25 }, { retentionDays: 0 }, { enabled: 'yes' }, {}]) {
      expect((await callRoute(PATCH, { params, method: 'PATCH', body })).status).toBe(400)
    }
  })
})
