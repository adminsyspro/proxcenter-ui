import { beforeEach, describe, expect, it, vi } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const m = vi.hoisted(() => ({
  perm: vi.fn(), tenant: vi.fn(), cluster: vi.fn(), sessions: vi.fn(), principal: vi.fn(), user: vi.fn(),
  token: vi.fn(), revoke: vi.fn(), audit: vi.fn(),
}))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_MANAGE: 'k8s.manage' } }))
vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    kubernetesCluster: { findFirst: (...a: unknown[]) => m.cluster(...a) },
    kubernetesRelayToken: { findFirst: (...a: unknown[]) => m.token(...a) },
    user: { findUnique: (...a: unknown[]) => m.user(...a) },
  },
}))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sClusterPermission: (...a: unknown[]) => m.perm(...a) }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: () => m.tenant() }))
vi.mock('@/lib/k8s/relay/sessions', () => ({ listRelaySessions: (...a: unknown[]) => m.sessions(...a) }))
vi.mock('@/lib/k8s/relay/tokens', () => ({ revokeRelayTokens: (...a: unknown[]) => m.revoke(...a) }))
vi.mock('@/lib/auth/principal', () => ({ getPrincipal: () => m.principal() }))
vi.mock('@/lib/audit', () => ({ audit: (...a: unknown[]) => m.audit(...a) }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_s: unknown, h: unknown) => h }))

import { GET as getSessions } from './route'
import { DELETE } from './[tokenId]/route'

const params = { id: 'c1' }

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.perm.mockResolvedValue(null)
  m.tenant.mockResolvedValue({ ok: true, tenantId: 't1' })
  m.cluster.mockResolvedValue({ name: 'prod', relayEnabled: true, relayRetentionDays: 90 })
  m.sessions.mockResolvedValue({ total: 1, sessions: [{ id: 'tok1' }] })
  m.principal.mockResolvedValue({ ok: true, principal: { kind: 'session', userId: 'admin' } })
  m.user.mockResolvedValue({ email: 'admin@lab' })
  m.token.mockResolvedValue({ userEmail: 'ann@lab' })
  m.revoke.mockResolvedValue({ revoked: 1, callsEnded: 2 })
  m.audit.mockResolvedValue('a1')
})

describe('the kubectl sessions of a cluster', () => {
  it('are for its administrators, in its tenant', async () => {
    m.perm.mockResolvedValue(new Response(null, { status: 403 }))
    for (const r of [await callRoute(getSessions, { params }), await callRoute(DELETE, { params: { ...params, tokenId: 'tok1' }, method: 'DELETE' })]) {
      expect(r.status).toBe(403)
    }
    m.perm.mockResolvedValue(null)
    m.cluster.mockResolvedValue(null)
    expect((await callRoute(getSessions, { params })).status).toBe(404)
    expect(m.cluster).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'c1', tenantId: 't1' } }))
    expect(m.sessions).not.toHaveBeenCalled()
  })

  it('lists the live sessions by default, the ended ones on request, a page at a time', async () => {
    const res = await callRoute(getSessions, { params })
    expect(await readJson(res)).toEqual({ enabled: true, retentionDays: 90, state: 'active', page: 0, total: 1, sessions: [{ id: 'tok1' }] })
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(m.sessions).toHaveBeenCalledWith('c1', 'active', 0, 25)
    await callRoute(getSessions, { params, searchParams: { state: 'past', page: '3', pageSize: '50' } })
    expect(m.sessions).toHaveBeenLastCalledWith('c1', 'past', 3, 50)
    await callRoute(getSessions, { params, searchParams: { state: 'weird', page: '-1' } })
    expect(m.sessions).toHaveBeenLastCalledWith('c1', 'active', 0, 25)
  })

  it('ends one session of the cluster, named by whom, audited', async () => {
    const res = await callRoute(DELETE, { params: { ...params, tokenId: 'tok1' }, method: 'DELETE' })
    expect(await readJson(res)).toEqual({ revoked: true, callsEnded: 2 })
    expect(m.token).toHaveBeenCalledWith({ where: { id: 'tok1', clusterId: 'c1', tenantId: 't1' }, select: { userEmail: true } })
    expect(m.revoke).toHaveBeenCalledWith({ id: 'tok1', clusterId: 'c1', tenantId: 't1' }, 'revoked by an administrator', 'admin@lab')
    expect(m.audit.mock.calls[0][0]).toMatchObject({ action: 'delete', resourceType: 'kubernetesRelayToken', resourceName: 'ann@lab', status: 'success' })
  })

  it('says when the session is not of this cluster, or already over', async () => {
    m.token.mockResolvedValue(null)
    expect((await callRoute(DELETE, { params: { ...params, tokenId: 'other' }, method: 'DELETE' })).status).toBe(404)
    expect(m.revoke).not.toHaveBeenCalled()
    m.token.mockResolvedValue({ userEmail: 'ann@lab' })
    m.revoke.mockResolvedValue({ revoked: 0, callsEnded: 0 })
    expect((await callRoute(DELETE, { params: { ...params, tokenId: 'tok1' }, method: 'DELETE' })).status).toBe(409)
  })
})
