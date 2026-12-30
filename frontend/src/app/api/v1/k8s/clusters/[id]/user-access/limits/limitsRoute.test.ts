import { beforeEach, describe, expect, it, vi } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const m = vi.hoisted(() => ({
  clusterPerm: vi.fn(), tenant: vi.fn(), clusterFind: vi.fn(), members: vi.fn(), scope: vi.fn(), target: vi.fn(),
  principal: vi.fn(), list: vi.fn(), set: vi.fn(), audit: vi.fn(),
}))
vi.mock('@/lib/rbac', () => ({
  PERMISSIONS: { K8S_VIEW: 'k8s.view', K8S_MANAGE: 'k8s.manage' },
  kubernetesNamespaceScope: (...a: unknown[]) => m.scope(...a),
}))
vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    kubernetesCluster: { findFirst: (...a: unknown[]) => m.clusterFind(...a) },
    userTenant: { findMany: (...a: unknown[]) => m.members(...a) },
  },
}))
vi.mock('@/lib/auth/principal', () => ({ getPrincipal: () => m.principal() }))
vi.mock('@/lib/rbac/userTargetGuards', () => ({ findUserInTenant: (...a: unknown[]) => m.target(...a) }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sClusterPermission: (...a: unknown[]) => m.clusterPerm(...a) }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: () => m.tenant() }))
vi.mock('@/lib/k8s/userAccess/service', () => ({
  listLimits: (...a: unknown[]) => m.list(...a),
  setLimit: (...a: unknown[]) => m.set(...a),
}))
vi.mock('@/lib/audit', () => ({ audit: (...a: unknown[]) => m.audit(...a) }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_s: unknown, h: unknown) => h }))

import { GET, PUT } from './route'

const params = { id: 'c1' }
const put = (body: Record<string, unknown> | null) => callRoute(PUT, { params, method: 'PUT', body })

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.clusterPerm.mockResolvedValue(null)
  m.tenant.mockResolvedValue({ ok: true, tenantId: 't1' })
  m.clusterFind.mockResolvedValue({ name: 'prod' })
  m.principal.mockResolvedValue({ ok: true, principal: { kind: 'session', userId: 'admin-1' } })
  m.target.mockResolvedValue({ id: 'u2', email: 'bob@lab', serviceAccount: false })
  m.list.mockResolvedValue([])
  m.members.mockResolvedValue([])
  m.set.mockResolvedValue({ before: null, sync: { checked: 0, failed: 0 } })
  m.audit.mockResolvedValue('a1')
})

describe('kubectl limits of a cluster', () => {
  it('are for an administrator of the cluster only', async () => {
    m.clusterPerm.mockResolvedValue(new Response(null, { status: 403 }))
    expect((await callRoute(GET, { params })).status).toBe(403)
    expect((await put({ userId: 'u2', limit: 'read' })).status).toBe(403)
    expect(m.clusterPerm).toHaveBeenCalledWith('k8s.manage', 'c1')
    expect(m.set).not.toHaveBeenCalled()
  })

  it('offers only the people of the tenant who see something of the cluster', async () => {
    m.members.mockResolvedValue([
      { user: { id: 'u1', email: 'ann@lab', name: null } },
      { user: { id: 'u2', email: 'bob@lab', name: 'Bob' } },
      { user: { id: 'u3', email: 'cid@lab', name: null } },
    ])
    m.scope.mockImplementation(async (u: string) => (u === 'u1' ? { all: true } : u === 'u2' ? { all: false, namespaces: new Set(['web']) } : { all: false, namespaces: new Set() }))
    m.list.mockResolvedValue([{ userId: 'u2', limit: 'read' }])
    const res = await callRoute(GET, { params })
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(await readJson(res)).toEqual({
      limits: [{ userId: 'u2', limit: 'read' }],
      candidates: [{ id: 'u1', email: 'ann@lab', name: null }, { id: 'u2', email: 'bob@lab', name: 'Bob' }],
    })
    expect(m.members.mock.calls[0][0].where).toEqual({ tenantId: 't1', user: { enabled: true, serviceAccount: false } })
    expect(m.scope).toHaveBeenCalledWith('u2', 'k8s.view', 'c1', 't1')
  })

  it('puts a ceiling, records who did, and audits the change', async () => {
    m.set.mockResolvedValue({ before: null, sync: { checked: 1, failed: 0 } })
    const res = await put({ userId: 'u2', limit: 'read' })
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ userId: 'u2', limit: 'read', pending: false })
    expect(m.target).toHaveBeenCalledWith('u2', 't1')
    expect(m.set).toHaveBeenCalledWith('t1', 'c1', 'u2', 'read', 'admin-1')
    expect(m.audit.mock.calls[0][0]).toMatchObject({
      action: 'update', resourceType: 'kubernetesUserAccessLimit', resourceId: 'c1/u2', resourceName: 'bob@lab', status: 'success',
      details: { cluster: 'prod', from: null, to: 'read' },
    })
  })

  it('takes a ceiling off with null, and says when the cluster did not answer', async () => {
    m.set.mockResolvedValue({ before: 'none', sync: { checked: 1, failed: 1 } })
    expect(await readJson(await put({ userId: 'u2', limit: null }))).toEqual({ userId: 'u2', limit: null, pending: true })
    expect(m.set).toHaveBeenCalledWith('t1', 'c1', 'u2', null, 'admin-1')
    expect(m.audit.mock.calls[0][0]).toMatchObject({ status: 'failure', details: { from: 'none', to: null } })
  })

  it('refuses an unknown ceiling, a user of another tenant and a service account', async () => {
    for (const body of [{ userId: 'u2', limit: 'write' }, { userId: 'u2' }, { limit: 'read' }, null]) {
      expect((await put(body)).status).toBe(400)
    }
    m.target.mockResolvedValueOnce(null)
    expect((await put({ userId: 'u9', limit: 'read' })).status).toBe(404)
    m.target.mockResolvedValueOnce({ id: 'sa', email: 'bot', serviceAccount: true })
    expect((await put({ userId: 'sa', limit: 'read' })).status).toBe(404)
    expect(m.set).not.toHaveBeenCalled()
  })
})
