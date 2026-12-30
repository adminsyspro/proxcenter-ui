import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  access: { findMany: vi.fn(), findUnique: vi.fn(), upsert: vi.fn(), updateMany: vi.fn(), deleteMany: vi.fn() },
  user: { findUnique: vi.fn() },
  tenant: { findUnique: vi.fn() },
  member: vi.fn(),
  scope: vi.fn(),
  cluster: vi.fn(),
  podAccess: vi.fn(),
  issue: vi.fn(),
  apply: vi.fn(),
  remove: vi.fn(),
  audit: vi.fn(),
  enforce: vi.fn(),
  clusters: { findUnique: vi.fn(), findMany: vi.fn() },
  limits: { findUnique: vi.fn(), findMany: vi.fn(), upsert: vi.fn(), deleteMany: vi.fn() },
}))
vi.mock('@/lib/db/prisma', () => ({ prisma: { kubernetesUserAccess: m.access, user: m.user, tenant: m.tenant, kubernetesCluster: m.clusters, kubernetesUserAccessLimit: m.limits } }))
vi.mock('@/lib/rbac', () => ({
  PERMISSIONS: { K8S_VIEW: 'k8s.view', K8S_MANAGE: 'k8s.manage', K8S_EXEC: 'k8s.exec', K8S_NAMESPACES: 'k8s.namespaces' },
  kubernetesNamespaceScope: (...a: unknown[]) => m.scope(...a),
}))
vi.mock('@/lib/tenant', () => ({ userHasAccessToTenant: (...a: unknown[]) => m.member(...a) }))
vi.mock('@/lib/audit', () => ({ audit: (...a: unknown[]) => m.audit(...a) }))
vi.mock('../repository', () => ({ getClusterWithCredential: (...a: unknown[]) => m.cluster(...a) }))
vi.mock('../orchestrator', () => ({ credToInput: (a: { clusterId: string }) => ({ clusterId: a.clusterId }) }))
vi.mock('../podAccess/settings', () => ({ isPodAccessEnabled: () => m.podAccess() }))
vi.mock('../server/client', () => ({ buildKubeconfigYaml: (c: { credential: string; credentialType: string; contextName: string }) => `kubeconfig:${c.credentialType}:${c.credential}:${c.contextName}` }))
vi.mock('../server/userAccessOps', () => ({
  issueAccess: (...a: unknown[]) => m.issue(...a),
  applyGrants: (...a: unknown[]) => m.apply(...a),
  removeAccess: (...a: unknown[]) => m.remove(...a),
  enforceUserAccess: (...a: unknown[]) => m.enforce(...a),
}))

import { enforceCluster, enforceEvery, getAccess, getLimit, issueUserAccess, listAccesses, listLimits, revokeOne, revokeUser, setLimit, syncEvery, syncTenant, syncUser, userGrants } from './service'
import { serviceAccountName } from './plan'

const member = { all: false, namespaces: new Set(['web']), projects: [{ id: 'p1', name: 'team' }] }
const nothing = { all: false, namespaces: new Set(), projects: [] }
const cluster = (over: Record<string, unknown> = {}) => ({
  row: { id: 'c1', name: 'prod', credentialVersion: 1, userAccessEnabled: true, userAccessTtlHours: 8, ...over },
  credential: { apiServerUrl: 'https://k', credentialType: 'client_cert', credential: 'ADMIN', insecureSkipTlsVerify: false, contextName: 'admin' },
})
const user = { id: 'u1', email: 'ann@lab' }
const row = (over: Record<string, unknown> = {}) => ({
  id: 'r1', tenantId: 't1', clusterId: 'c1', userId: 'u1', userEmail: 'ann@lab', serviceAccount: serviceAccountName('u1'),
  grants: { cluster: null, namespaces: { web: 'edit' } }, state: 'active', lastError: null,
  issuedAt: new Date('2026-12-09T10:00:00Z'), expiresAt: new Date(Date.now() + 3_600_000), ...over,
})
/** The user is a member of the project holding `web`: views, manages and opens shells there. */
const asMember = () => m.scope.mockImplementation(async (_u: unknown, perm: string) => (perm === 'k8s.namespaces' ? nothing : member))

beforeEach(() => {
  for (const f of [...Object.values(m.access), ...Object.values(m.clusters), ...Object.values(m.limits), m.user.findUnique, m.tenant.findUnique, m.member, m.scope, m.cluster, m.podAccess, m.issue, m.apply, m.remove, m.audit, m.enforce]) f.mockReset()
  m.clusters.findUnique.mockResolvedValue({ tenantId: 't1' })
  m.user.findUnique.mockResolvedValue({ enabled: true, serviceAccount: false, totpEnabled: true })
  m.tenant.findUnique.mockResolvedValue({ enabled: true })
  m.member.mockResolvedValue(true)
  m.cluster.mockResolvedValue(cluster())
  m.podAccess.mockResolvedValue(true)
  m.audit.mockResolvedValue('a1')
  m.access.findMany.mockResolvedValue([])
  m.remove.mockResolvedValue({ ok: true })
  m.apply.mockResolvedValue({ ok: true })
  m.limits.findUnique.mockResolvedValue(null)
  asMember()
})

describe('userGrants', () => {
  it('reads the four rights of the user on that cluster, in its tenant', async () => {
    expect(await userGrants('u1', 't1', 'c1')).toEqual({ cluster: null, namespaces: { web: 'edit' } })
    expect(m.scope).toHaveBeenCalledWith('u1', 'k8s.exec', 'c1', 't1')
    expect(m.scope).toHaveBeenCalledTimes(4)
  })

  it('stays under the ceiling an administrator put on the user', async () => {
    m.limits.findUnique.mockResolvedValue({ limit: 'read' })
    expect(await userGrants('u1', 't1', 'c1')).toEqual({ cluster: null, namespaces: { web: 'view' } })
    expect(m.limits.findUnique.mock.calls[0][0].where).toEqual({ clusterId_userId: { clusterId: 'c1', userId: 'u1' } })
    m.limits.findUnique.mockResolvedValue({ limit: 'none' })
    expect(await userGrants('u1', 't1', 'c1')).toEqual({ cluster: null, namespaces: {} })
  })

  it('reads a ceiling it does not know as the strictest one', async () => {
    m.limits.findUnique.mockResolvedValue({ limit: 'write' })
    expect(await getLimit('c1', 'u1')).toBe('none')
  })
})

// The rules of a session and of the relay, which this access does not go through.
describe('an access lasts as long as its tenant is open to its user', () => {
  it.each([
    ['the tenant is suspended', () => m.tenant.findUnique.mockResolvedValue({ enabled: false })],
    ['the tenant is gone', () => m.tenant.findUnique.mockResolvedValue(null)],
    ['the user left the tenant', () => m.member.mockResolvedValue(false)],
  ])('%s: taken out of the cluster, and none is handed out', async (_name, close) => {
    close()
    m.access.findMany.mockResolvedValue([row()])
    expect(await syncTenant('t1', 'tenant suspended')).toEqual({ checked: 1, failed: 0 })
    expect(m.remove).toHaveBeenCalledWith({ clusterId: 'c1' }, serviceAccountName('u1'))
    expect(m.access.deleteMany).toHaveBeenCalledWith({ where: { id: 'r1' } })

    expect(await issueUserAccess('t1', cluster() as any, user)).toEqual({ ok: false, error: 'not_eligible' })
    expect(m.issue).not.toHaveBeenCalled()
  })
})

describe('ceilings', () => {
  it('refuses a kubeconfig to a user whose access an administrator turned off, before calling the cluster', async () => {
    m.limits.findUnique.mockResolvedValue({ limit: 'none' })
    expect(await issueUserAccess('t1', cluster() as any, user)).toEqual({ ok: false, error: 'limited' })
    expect(m.issue).not.toHaveBeenCalled()
  })

  it('hands a read-only kubeconfig under a read ceiling', async () => {
    m.limits.findUnique.mockResolvedValue({ limit: 'read' })
    m.issue.mockResolvedValue({ ok: true, value: { token: 'T', expiresAt: new Date('2026-12-09T18:00:00Z') } })
    const r = await issueUserAccess('t1', cluster() as any, user)
    expect(r).toMatchObject({ ok: true, grants: { cluster: null, namespaces: { web: 'view' } } })
    expect(m.issue.mock.calls[0][3]).toEqual({ cluster: null, namespaces: { web: 'view' } })
  })

  it('puts a read ceiling and writes the bindings of the access in use again', async () => {
    m.limits.findUnique.mockResolvedValueOnce(null).mockResolvedValue({ limit: 'read' })
    m.access.findMany.mockResolvedValue([row()])
    const r = await setLimit('t1', 'c1', 'u1', 'read', 'admin-1')
    expect(r).toEqual({ before: null, sync: { checked: 1, failed: 0 } })
    expect(m.limits.upsert).toHaveBeenCalledWith({
      where: { clusterId_userId: { clusterId: 'c1', userId: 'u1' } },
      create: { tenantId: 't1', clusterId: 'c1', userId: 'u1', limit: 'read', setBy: 'admin-1' },
      update: { limit: 'read', setBy: 'admin-1' },
    })
    expect(m.apply).toHaveBeenCalledWith({ clusterId: 'c1' }, serviceAccountName('u1'), { cluster: null, namespaces: { web: 'view' } })
    expect(m.remove).not.toHaveBeenCalled()
  })

  it('takes the access in use out at once when the ceiling is none', async () => {
    m.limits.findUnique.mockResolvedValue({ limit: 'none' })
    m.access.findMany.mockResolvedValue([row()])
    const r = await setLimit('t1', 'c1', 'u1', 'none', 'admin-1')
    expect(r.sync).toEqual({ checked: 1, failed: 0 })
    expect(m.remove).toHaveBeenCalledWith({ clusterId: 'c1' }, serviceAccountName('u1'))
    expect(m.access.deleteMany).toHaveBeenCalledWith({ where: { id: 'r1' } })
  })

  it('takes a ceiling off and gives the rights back', async () => {
    m.limits.findUnique.mockResolvedValueOnce({ limit: 'read' }).mockResolvedValue(null)
    m.access.findMany.mockResolvedValue([row({ grants: { cluster: null, namespaces: { web: 'view' } } })])
    const r = await setLimit('t1', 'c1', 'u1', null, 'admin-1')
    expect(r.before).toBe('read')
    expect(m.limits.deleteMany).toHaveBeenCalledWith({ where: { clusterId: 'c1', userId: 'u1' } })
    expect(m.apply).toHaveBeenCalledWith({ clusterId: 'c1' }, serviceAccountName('u1'), { cluster: null, namespaces: { web: 'edit' } })
  })

  it('lists the ceilings of a cluster with who they limit', async () => {
    m.limits.findMany.mockResolvedValue([{ userId: 'u1', limit: 'read', setBy: 'a', updatedAt: new Date('2026-12-10T10:00:00Z'), user: { email: 'ann@lab', name: 'Ann' } }])
    expect(await listLimits('c1')).toEqual([{ userId: 'u1', userEmail: 'ann@lab', userName: 'Ann', limit: 'read', setBy: 'a', updatedAt: '2026-12-10T10:00:00.000Z' }])
  })
})

describe('issueUserAccess', () => {
  it('hands a kubeconfig with the personal token, never the cluster credential, and records the access', async () => {
    m.issue.mockResolvedValue({ ok: true, value: { token: 'PERSONAL', expiresAt: new Date('2026-12-09T18:00:00Z') } })
    const r = await issueUserAccess('t1', cluster() as any, user)
    expect(r).toEqual({ ok: true, kubeconfig: 'kubeconfig:token:PERSONAL:prod', expiresAt: '2026-12-09T18:00:00.000Z', grants: { cluster: null, namespaces: { web: 'edit' } } })
    expect(m.issue).toHaveBeenCalledWith({ clusterId: 'c1' }, serviceAccountName('u1'), 'ann@lab', { cluster: null, namespaces: { web: 'edit' } }, 8 * 3600)
    const saved = m.access.upsert.mock.calls[0][0]
    expect(saved.create).toMatchObject({ clusterId: 'c1', userId: 'u1', tenantId: 't1', state: 'active', expiresAt: new Date('2026-12-09T18:00:00Z') })
    // The token is kept nowhere.
    expect(JSON.stringify(saved)).not.toContain('PERSONAL')
  })

  it('refuses when the cluster does not offer it, the account may not hold one, or its rights give nothing', async () => {
    expect(await issueUserAccess('t1', cluster({ userAccessEnabled: false }) as any, user)).toEqual({ ok: false, error: 'disabled' })
    for (const u of [{ enabled: true, serviceAccount: false, totpEnabled: false }, { enabled: false, serviceAccount: false, totpEnabled: true }, { enabled: true, serviceAccount: true, totpEnabled: true }, null]) {
      m.user.findUnique.mockResolvedValueOnce(u)
      expect(await issueUserAccess('t1', cluster() as any, user)).toEqual({ ok: false, error: 'not_eligible' })
    }
    m.scope.mockResolvedValue(nothing)
    expect(await issueUserAccess('t1', cluster() as any, user)).toEqual({ ok: false, error: 'no_rights' })
    expect(m.issue).not.toHaveBeenCalled()
  })

  it('leaves the access before it to be taken out when the cluster fails half way', async () => {
    m.issue.mockResolvedValue({ ok: false, errorCode: 'forbidden' })
    expect(await issueUserAccess('t1', cluster() as any, user)).toEqual({ ok: false, error: 'forbidden' })
    expect(m.access.updateMany).toHaveBeenCalledWith({ where: { clusterId: 'c1', userId: 'u1' }, data: { state: 'revoke_pending', lastError: 'forbidden' } })
    m.issue.mockResolvedValue({ ok: false, errorCode: 'unreachable' })
    expect(await issueUserAccess('t1', cluster() as any, user)).toEqual({ ok: false, error: 'unreachable' })
    expect(m.access.upsert).not.toHaveBeenCalled()
  })
})

describe('keeping an access in step', () => {
  it('does nothing, and calls no cluster, when nobody holds an access or nothing changed', async () => {
    expect(await syncEvery('periodic check')).toEqual({ checked: 0, failed: 0 })
    expect(m.cluster).not.toHaveBeenCalled()
    m.access.findMany.mockResolvedValue([row()])
    expect(await syncUser('u1', 'rights changed')).toEqual({ checked: 1, failed: 0 })
    expect(m.apply).not.toHaveBeenCalled()
    expect(m.remove).not.toHaveBeenCalled()
  })

  it('writes the bindings again when the rights changed', async () => {
    m.access.findMany.mockResolvedValue([row({ grants: { cluster: null, namespaces: { web: 'edit', old: 'edit' } } })])
    await syncUser('u1', 'rights changed')
    expect(m.apply).toHaveBeenCalledWith({ clusterId: 'c1' }, serviceAccountName('u1'), { cluster: null, namespaces: { web: 'edit' } })
    expect(m.access.updateMany).toHaveBeenCalledWith({ where: { id: 'r1' }, data: { grants: { cluster: null, namespaces: { web: 'edit' } }, state: 'active', lastError: null } })
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'update', status: 'success', tenantId: 't1' }))
  })

  it.each([
    ['its rights give nothing any more', () => m.scope.mockResolvedValue(nothing)],
    ['its token expired', () => m.access.findMany.mockResolvedValue([row({ expiresAt: new Date(Date.now() - 1000) })])],
    ['the cluster no longer offers personal accesses', () => m.cluster.mockResolvedValue(cluster({ userAccessEnabled: false }))],
    ['the account lost its second factor', () => m.user.findUnique.mockResolvedValue({ enabled: true, serviceAccount: false, totpEnabled: false })],
    ['the account was disabled', () => m.user.findUnique.mockResolvedValue({ enabled: false, serviceAccount: false, totpEnabled: true })],
    ['the account was deleted', () => m.user.findUnique.mockResolvedValue(null)],
  ])('takes the access out of the cluster when %s', async (_why, arrange) => {
    m.access.findMany.mockResolvedValue([row()])
    arrange()
    expect(await syncEvery('periodic check')).toEqual({ checked: 1, failed: 0 })
    expect(m.remove).toHaveBeenCalledWith({ clusterId: 'c1' }, serviceAccountName('u1'))
    expect(m.access.deleteMany).toHaveBeenCalledWith({ where: { id: 'r1' } })
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'delete', status: 'success' }))
    expect(m.apply).not.toHaveBeenCalled()
  })

  it('records what the cluster could not be told, to try again', async () => {
    m.access.findMany.mockResolvedValue([row()])
    m.scope.mockResolvedValue(nothing)
    m.remove.mockResolvedValue({ ok: false, errorCode: 'unreachable' })
    expect(await syncEvery('periodic check')).toEqual({ checked: 1, failed: 1 })
    expect(m.access.updateMany).toHaveBeenCalledWith({ where: { id: 'r1' }, data: { state: 'revoke_pending', lastError: 'unreachable' } })
    expect(m.access.deleteMany).not.toHaveBeenCalled()
    asMember()
    m.access.findMany.mockResolvedValue([row({ grants: { cluster: 'view', namespaces: {} } })])
    m.apply.mockResolvedValue({ ok: false, errorCode: 'unreachable' })
    expect((await syncEvery('periodic check')).failed).toBe(1)
    expect(m.access.updateMany).toHaveBeenLastCalledWith({ where: { id: 'r1' }, data: { state: 'sync_pending', lastError: 'unreachable' } })
    // A pending change is written again even when the rights look the same.
    m.access.findMany.mockResolvedValue([row({ state: 'sync_pending' })])
    m.apply.mockResolvedValue({ ok: true })
    expect((await syncEvery('periodic check')).failed).toBe(0)
    expect(m.apply).toHaveBeenCalledTimes(2)
  })

  it('revokes whatever the rights say, and forgets the access of a cluster that left', async () => {
    m.access.findMany.mockResolvedValue([row()])
    expect(await revokeUser('u1', 'sessions revoked')).toEqual({ checked: 1, failed: 0 })
    expect(m.access.updateMany).toHaveBeenCalledWith({ where: { userId: 'u1' }, data: { state: 'revoke_pending' } })
    expect(m.remove).toHaveBeenCalled()
    await revokeOne('c1', 'u1', 'revoked by its user')
    expect(m.access.findMany).toHaveBeenLastCalledWith({ where: { clusterId: 'c1', userId: 'u1' } })
    m.remove.mockClear()
    m.cluster.mockResolvedValue(null)
    expect(await syncEvery('periodic check')).toEqual({ checked: 1, failed: 0 })
    expect(m.remove).not.toHaveBeenCalled()
    expect(m.access.deleteMany).toHaveBeenLastCalledWith({ where: { id: 'r1' } })
  })

  it('never lets one failing access stop the others', async () => {
    m.access.findMany.mockResolvedValue([row(), row({ id: 'r2', userId: 'u2' })])
    m.cluster.mockRejectedValueOnce(new Error('db down'))
    expect(await syncEvery('periodic check')).toEqual({ checked: 2, failed: 1 })
  })
})

describe('reading accesses', () => {
  it('gives one access, and the list of a cluster after retrying what was pending or expired', async () => {
    m.access.findUnique.mockResolvedValue(row({ state: 'weird' }))
    expect(await getAccess('c1', 'u1')).toMatchObject({ userId: 'u1', userEmail: 'ann@lab', state: 'active', grants: { cluster: null, namespaces: { web: 'edit' } } })
    m.access.findUnique.mockResolvedValue(null)
    expect(await getAccess('c1', 'u9')).toBeNull()
    m.access.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([row({ state: 'revoke_pending', lastError: 'unreachable' })])
    const list = await listAccesses('c1')
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ state: 'revoke_pending', lastError: 'unreachable' })
    expect(m.access.findMany.mock.calls[0][0].where).toMatchObject({ clusterId: 'c1', OR: expect.any(Array) })
  })
})

describe('enforcing what the cluster really holds', () => {
  const empty = { restored: [], foreignRemoved: [], tokenSecretsRemoved: [], orphansRemoved: [], missingAccounts: [] }

  it('asks the cluster to hold the recorded grants, the rights of now for a pending one, nothing for a revoked or expired one', async () => {
    m.access.findMany.mockResolvedValue([
      row(),
      row({ id: 'r2', userId: 'u2', serviceAccount: 'pxc-two', state: 'sync_pending', grants: { cluster: 'view', namespaces: {} } }),
      row({ id: 'r3', userId: 'u3', serviceAccount: 'pxc-three', state: 'revoke_pending' }),
      row({ id: 'r4', userId: 'u4', serviceAccount: 'pxc-four', expiresAt: new Date(Date.now() - 1000) }),
    ])
    m.enforce.mockResolvedValue({ ok: true, value: empty })
    expect(await enforceCluster('c1')).toBe(true)
    expect(m.enforce).toHaveBeenCalledWith({ clusterId: 'c1' }, {
      [serviceAccountName('u1')]: { cluster: null, namespaces: { web: 'edit' } },
      'pxc-two': { cluster: null, namespaces: { web: 'edit' } },
    })
    expect(m.audit).not.toHaveBeenCalled()
  })

  it('audits every correction, and forgets an access whose account the cluster lost', async () => {
    m.access.findMany.mockResolvedValue([row()])
    m.enforce.mockResolvedValue({ ok: true, value: { ...empty, foreignRemoved: ['cluster/escalate'], missingAccounts: [serviceAccountName('u1')] } })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await enforceCluster('c1')).toBe(true)
    expect(m.access.deleteMany).toHaveBeenCalledWith({ where: { id: 'r1' } })
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'delete', details: expect.objectContaining({ reason: 'account removed in the cluster' }) }))
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({
      resourceType: 'kubernetesUserAccessDrift', status: 'failure', tenantId: 't1', details: expect.objectContaining({ foreignRemoved: ['cluster/escalate'] }),
    }))
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('says when the cluster did not answer, and skips a cluster that is gone', async () => {
    m.access.findMany.mockResolvedValue([row()])
    m.enforce.mockResolvedValue({ ok: false, errorCode: 'unreachable' })
    expect(await enforceCluster('c1')).toBe(false)
    m.clusters.findUnique.mockResolvedValue(null)
    expect(await enforceCluster('gone')).toBe(true)
    m.clusters.findUnique.mockResolvedValue({ tenantId: 't1' })
    m.cluster.mockResolvedValue(null)
    expect(await enforceCluster('c1')).toBe(true)
  })

  it('checks every cluster with an access or with the feature on, once each', async () => {
    m.access.findMany.mockResolvedValue([{ clusterId: 'c1' }])
    m.clusters.findMany.mockResolvedValue([{ id: 'c1' }, { id: 'c2' }])
    m.enforce.mockResolvedValue({ ok: true, value: empty })
    m.access.findMany.mockResolvedValueOnce([{ clusterId: 'c1' }]).mockResolvedValue([])
    expect(await enforceEvery()).toEqual({ checked: 2, failed: 0 })
    expect(m.clusters.findMany).toHaveBeenCalledWith({ where: { userAccessEnabled: true }, select: { id: true } })
  })
})
