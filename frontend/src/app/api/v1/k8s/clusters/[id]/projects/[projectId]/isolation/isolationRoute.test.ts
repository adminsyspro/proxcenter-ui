import { beforeEach, describe, expect, it, vi } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const m = vi.hoisted(() => ({ clusterPerm: vi.fn(), nsScope: vi.fn(), tenant: vi.fn(), cluster: vi.fn(), get: vi.fn(), resync: vi.fn(), audit: vi.fn() }))

vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_MANAGE: 'k8s.manage', K8S_NAMESPACES: 'k8s.namespaces' } }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sClusterPermission: (...a: unknown[]) => m.clusterPerm(...a) }))
vi.mock('@/lib/k8s/namespaceScope', () => ({ requireK8sNamespaceScope: (...a: unknown[]) => m.nsScope(...a) }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: () => m.tenant() }))
vi.mock('@/lib/k8s/repository', () => ({ getClusterWithCredential: (...a: unknown[]) => m.cluster(...a) }))
vi.mock('@/lib/k8s/orchestrator', () => ({ credToInput: (a: { clusterId: string }) => ({ clusterId: a.clusterId }) }))
vi.mock('@/lib/k8s/projects/repository', () => ({ getProject: (...a: unknown[]) => m.get(...a) }))
vi.mock('@/lib/k8s/projects/network', () => ({ resyncProject: (...a: unknown[]) => m.resync(...a) }))
vi.mock('@/lib/audit', () => ({ audit: (...a: unknown[]) => m.audit(...a) }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_s: unknown, h: unknown) => h }))

import { POST } from './route'

const params = { id: 'c1', projectId: 'p1' }
const denied = new Response(null, { status: 403 })

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.clusterPerm.mockResolvedValue(null)
  m.tenant.mockResolvedValue({ ok: true, tenantId: 't1' })
  m.cluster.mockResolvedValue({ row: { name: 'prod', credentialVersion: 1 }, credential: {} })
  m.get.mockResolvedValue({ id: 'p1', name: 'shop', networkIsolation: true, namespaces: ['a1', 'a2'] })
  m.resync.mockResolvedValue([])
})

describe('POST the isolation of a project again', () => {
  it('writes it again in each namespace, for the cluster\'s administrator, and audits it', async () => {
    const res = await callRoute(POST, { params })
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ reapplied: ['a1', 'a2'], networkErrors: [] })
    expect(m.resync).toHaveBeenCalledWith('t1', 'c1', 'p1', { clusterId: 'c1' }, { force: true })
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ resourceId: 'p1', status: 'success' }))
  })

  it('lets an owner of the project in, nobody else', async () => {
    m.clusterPerm.mockResolvedValue(denied)
    m.nsScope.mockResolvedValue({ scope: { all: false, projects: [{ id: 'p1' }] } })
    expect((await callRoute(POST, { params })).status).toBe(200)
    m.nsScope.mockResolvedValue({ scope: { all: true } })
    expect((await callRoute(POST, { params })).status).toBe(200)
    m.nsScope.mockResolvedValue({ scope: { all: false, projects: [{ id: 'p2' }] } })
    expect(await callRoute(POST, { params })).toBe(denied)
    m.nsScope.mockResolvedValue({ response: denied })
    expect(await callRoute(POST, { params })).toBe(denied)
    const unauth = new Response(null, { status: 401 })
    m.clusterPerm.mockResolvedValue(unauth)
    expect(await callRoute(POST, { params })).toBe(unauth)
  })

  it('says when the isolation is off, the project or cluster unknown, and names the namespaces the cluster refused', async () => {
    m.resync.mockResolvedValue([{ namespace: 'a2', error: 'forbidden' }])
    const res = await callRoute(POST, { params })
    expect(res.status).toBe(502)
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ status: 'failure' }))
    m.get.mockResolvedValue({ id: 'p1', name: 'shop', networkIsolation: false, namespaces: [] })
    expect(await readJson(await callRoute(POST, { params }))).toEqual({ error: 'isolation_off' })
    m.get.mockResolvedValue(null)
    expect((await callRoute(POST, { params })).status).toBe(404)
    m.cluster.mockResolvedValue(null)
    expect((await callRoute(POST, { params })).status).toBe(404)
    const t = new Response(null, { status: 401 })
    m.tenant.mockResolvedValue({ ok: false, response: t })
    expect(await callRoute(POST, { params })).toBe(t)
  })
})
