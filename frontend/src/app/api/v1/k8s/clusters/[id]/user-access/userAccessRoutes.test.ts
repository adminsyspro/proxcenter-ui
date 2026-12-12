import { beforeEach, describe, expect, it, vi } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const m = vi.hoisted(() => ({
  view: vi.fn(), clusterPerm: vi.fn(), principal: vi.fn(), user: vi.fn(), reauth: vi.fn(), cluster: vi.fn(), tenant: vi.fn(),
  grants: vi.fn(), limit: vi.fn(), get: vi.fn(), list: vi.fn(), issue: vi.fn(), revoke: vi.fn(), closed: vi.fn(), audit: vi.fn(),
  clusterFind: vi.fn(), clusterUpdate: vi.fn(),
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
vi.mock('@/lib/k8s/repository', () => ({ getClusterWithCredential: (...a: unknown[]) => m.cluster(...a) }))
vi.mock('@/lib/k8s/userAccess/service', () => ({
  userGrants: (...a: unknown[]) => m.grants(...a),
  getAccess: (...a: unknown[]) => m.get(...a),
  getLimit: (...a: unknown[]) => m.limit(...a),
  listAccesses: (...a: unknown[]) => m.list(...a),
  issueUserAccess: (...a: unknown[]) => m.issue(...a),
  revokeOne: (...a: unknown[]) => m.revoke(...a),
}))
vi.mock('@/lib/k8s/userAccess/hooks', () => ({ clusterClosed: (...a: unknown[]) => m.closed(...a) }))
vi.mock('@/lib/audit', () => ({ audit: (...a: unknown[]) => m.audit(...a) }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_s: unknown, h: unknown) => h }))

import { DELETE, GET, POST } from './route'
import { PATCH } from './settings/route'

const params = { id: 'c1' }
const grants = { cluster: null, namespaces: { web: 'edit' } }
const denied = new Response(null, { status: 403 })
const row = (over: Record<string, unknown> = {}) => ({ id: 'c1', name: 'prod', userAccessEnabled: true, userAccessTtlHours: 8, ...over })

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.view.mockResolvedValue({ ok: true, tenantId: 't1', cluster: row(), scope: { all: false } })
  m.clusterPerm.mockResolvedValue(denied)
  m.principal.mockResolvedValue({ ok: true, principal: { kind: 'session', userId: 'u1', tenantId: 't1' } })
  m.user.mockResolvedValue({ id: 'u1', email: 'ann@lab', password: 'hash', totpEnabled: true, enabled: true, serviceAccount: false })
  m.reauth.mockResolvedValue(true)
  m.cluster.mockResolvedValue({ row: row(), credential: {} })
  m.tenant.mockResolvedValue({ ok: true, tenantId: 't1' })
  m.grants.mockResolvedValue(grants)
  m.get.mockResolvedValue(null)
  m.limit.mockResolvedValue(null)
  m.list.mockResolvedValue([])
  m.audit.mockResolvedValue('a1')
})

describe('GET my kubectl access', () => {
  it('tells a project member what it would get, never the accesses of the others', async () => {
    const res = await callRoute(GET, { params })
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ enabled: true, ttlHours: 8, twoFactor: true, passwordRequired: true, grants, limit: null, access: null, canManage: false, accesses: null })
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(m.view).toHaveBeenCalledWith('c1', { projects: true })
    expect(m.list).not.toHaveBeenCalled()
  })

  it('lists every access for an administrator of the cluster', async () => {
    m.clusterPerm.mockResolvedValue(null)
    m.list.mockResolvedValue([{ userId: 'u2' }])
    expect(await readJson(await callRoute(GET, { params }))).toMatchObject({ canManage: true, accesses: [{ userId: 'u2' }] })
    expect(m.clusterPerm).toHaveBeenCalledWith('k8s.manage', 'c1')
  })

  it('is for a signed-in person: never an API token, a disabled account or a service account', async () => {
    m.principal.mockResolvedValue({ ok: true, principal: { kind: 'token', tenantId: 't1' } })
    expect((await callRoute(GET, { params })).status).toBe(403)
    m.principal.mockResolvedValue({ ok: true, principal: { kind: 'session', userId: 'u1', tenantId: 't1' } })
    m.user.mockResolvedValue({ id: 'u1', email: 'x', password: null, totpEnabled: true, enabled: true, serviceAccount: true })
    expect((await callRoute(GET, { params })).status).toBe(403)
    m.view.mockResolvedValue({ ok: false, response: denied })
    expect(await callRoute(GET, { params })).toBe(denied)
  })
})

describe('POST a kubeconfig of my own', () => {
  const post = (body: Record<string, unknown> = { password: 'pw', totpCode: '123456' }) => callRoute(POST, { params, body })

  it('asks both factors again, hands the kubeconfig once, uncached, and audits it without the kubeconfig', async () => {
    m.issue.mockResolvedValue({ ok: true, kubeconfig: 'KUBECONFIG', expiresAt: '2026-12-09T18:00:00.000Z', grants })
    const res = await post()
    expect(res.status).toBe(201)
    expect(await readJson(res)).toEqual({ kubeconfig: 'KUBECONFIG', name: 'prod', expiresAt: '2026-12-09T18:00:00.000Z', grants })
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(m.reauth).toHaveBeenCalledWith('u1', 'hash', { password: 'pw', totpCode: '123456' })
    expect(m.issue).toHaveBeenCalledWith('t1', expect.anything(), expect.objectContaining({ id: 'u1', email: 'ann@lab' }))
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'create', resourceType: 'kubernetesUserAccess', resourceId: 'c1/u1', status: 'success' }))
    expect(JSON.stringify(m.audit.mock.calls)).not.toContain('KUBECONFIG')
  })

  it('refuses, with an audit row and without touching the cluster, when off, without a second factor, or on a wrong code', async () => {
    m.view.mockResolvedValue({ ok: true, tenantId: 't1', cluster: row({ userAccessEnabled: false }), scope: { all: true } })
    const off = await post()
    expect(off.status).toBe(403)
    expect(await readJson(off)).toEqual({ error: 'disabled' })
    m.view.mockResolvedValue({ ok: true, tenantId: 't1', cluster: row(), scope: { all: true } })
    m.user.mockResolvedValue({ id: 'u1', email: 'ann@lab', password: 'hash', totpEnabled: false, enabled: true, serviceAccount: false })
    expect(await readJson(await post())).toEqual({ error: 'two_factor_required' })
    expect(m.reauth).not.toHaveBeenCalled()
    m.user.mockResolvedValue({ id: 'u1', email: 'ann@lab', password: 'hash', totpEnabled: true, enabled: true, serviceAccount: false })
    m.reauth.mockResolvedValue(false)
    const wrong = await post({ totpCode: '000000' })
    expect(wrong.status).toBe(401)
    expect(await readJson(wrong)).toEqual({ error: 'reauth_failed' })
    expect(m.issue).not.toHaveBeenCalled()
    expect(m.audit.mock.calls.filter(c => (c[0] as { status: string }).status === 'failure')).toHaveLength(3)
  })

  it('maps what the issue says: no right is 403, a cluster that fails is 502', async () => {
    m.issue.mockResolvedValue({ ok: false, error: 'no_rights' })
    expect((await post()).status).toBe(403)
    m.issue.mockResolvedValue({ ok: false, error: 'unreachable' })
    expect((await post()).status).toBe(502)
    m.issue.mockResolvedValue({ ok: false, error: 'forbidden' })
    expect((await post()).status).toBe(502)
    m.cluster.mockResolvedValue(null)
    expect((await post()).status).toBe(404)
  })
})

describe('DELETE an access', () => {
  it('takes back the caller\'s own, and says when the cluster did not answer', async () => {
    m.revoke.mockResolvedValue({ checked: 1, failed: 0 })
    expect(await readJson(await callRoute(DELETE, { params }))).toEqual({ revoked: true, pending: false })
    expect(m.revoke).toHaveBeenCalledWith('c1', 'u1', 'revoked by its user')
    m.revoke.mockResolvedValue({ checked: 1, failed: 1 })
    expect(await readJson(await callRoute(DELETE, { params }))).toEqual({ revoked: true, pending: true })
    m.revoke.mockResolvedValue({ checked: 0, failed: 0 })
    expect((await callRoute(DELETE, { params })).status).toBe(404)
  })

  it('takes back another user\'s only for an administrator of the cluster', async () => {
    expect(await callRoute(DELETE, { params, searchParams: { user: 'u2' } })).toBe(denied)
    expect(m.revoke).not.toHaveBeenCalled()
    m.clusterPerm.mockResolvedValue(null)
    m.revoke.mockResolvedValue({ checked: 1, failed: 0 })
    expect((await callRoute(DELETE, { params, searchParams: { user: 'u2' } })).status).toBe(200)
    expect(m.revoke).toHaveBeenCalledWith('c1', 'u2', 'revoked by an administrator')
  })
})

describe('PATCH the settings of a cluster', () => {
  beforeEach(() => {
    m.clusterPerm.mockResolvedValue(null)
    m.clusterFind.mockResolvedValue({ name: 'prod', userAccessEnabled: true, userAccessTtlHours: 8 })
  })
  const patch = (body: Record<string, unknown>) => callRoute(PATCH, { params, body, method: 'PATCH' })

  it('needs k8s.manage on the cluster', async () => {
    m.clusterPerm.mockResolvedValue(denied)
    expect(await patch({ enabled: true })).toBe(denied)
    expect(m.clusterUpdate).not.toHaveBeenCalled()
  })

  it('turning it off takes every access out of the cluster, and is audited', async () => {
    m.closed.mockResolvedValue({ checked: 2, failed: 1 })
    const res = await patch({ enabled: false })
    expect(await readJson(res)).toEqual({ enabled: false, ttlHours: 8, revoked: 2, revokePending: 1 })
    expect(m.clusterUpdate).toHaveBeenCalledWith({ where: { id: 'c1', tenantId: 't1' }, data: { userAccessEnabled: false } })
    expect(m.closed).toHaveBeenCalledWith('c1', 'personal accesses turned off')
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'update', resourceType: 'kubernetesUserAccessSettings', status: 'success' }))
  })

  it('sets a lifetime of 1 to 24 hours, without revoking anything', async () => {
    expect(await readJson(await patch({ ttlHours: 4 }))).toEqual({ enabled: true, ttlHours: 4 })
    expect(m.closed).not.toHaveBeenCalled()
    expect((await patch({ ttlHours: 48 })).status).toBe(400)
    expect((await patch({ enabled: 'yes' })).status).toBe(400)
    expect((await patch({})).status).toBe(400)
    m.clusterFind.mockResolvedValue(null)
    expect((await patch({ ttlHours: 4 })).status).toBe(404)
  })
})
