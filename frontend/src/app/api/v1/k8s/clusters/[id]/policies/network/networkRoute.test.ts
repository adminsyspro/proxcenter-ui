import { beforeEach, describe, expect, it, vi } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const m = vi.hoisted(() => ({
  helm: vi.fn(), clusterPerm: vi.fn(), nsScope: vi.fn(), read: vi.fn(), list: vi.fn(), enforced: vi.fn(),
  projectNet: vi.fn(), system: vi.fn(), write: vi.fn(), remove: vi.fn(), audit: vi.fn(),
}))

vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view', K8S_MANAGE: 'k8s.manage', K8S_NAMESPACES: 'k8s.namespaces' } }))
vi.mock('@/lib/k8s/helm/routeAccess', () => ({
  requireHelmCluster: (...a: unknown[]) => m.helm(...a),
  readFailure: (code: string) => new Response(JSON.stringify({ error: code }), { status: code === 'forbidden' ? 403 : 502 }),
}))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sClusterPermission: (...a: unknown[]) => m.clusterPerm(...a) }))
vi.mock('@/lib/k8s/namespaceScope', () => ({ requireK8sNamespaceScope: (...a: unknown[]) => m.nsScope(...a) }))
vi.mock('@/lib/k8s/projects/repository', () => ({ listProjects: (...a: unknown[]) => m.list(...a), projectNetworkOfNamespace: (...a: unknown[]) => m.projectNet(...a) }))
vi.mock('@/lib/k8s/policies/settings', () => ({ enforcedRules: (...a: unknown[]) => m.enforced(...a) }))
vi.mock('@/lib/k8s/server/networkIsolation', () => ({
  readClusterNetwork: (...a: unknown[]) => m.read(...a), readSystemSources: (...a: unknown[]) => m.system(...a),
  writePresetPolicy: (...a: unknown[]) => m.write(...a), removePresetPolicy: (...a: unknown[]) => m.remove(...a),
}))
vi.mock('@/lib/audit', () => ({ audit: (...a: unknown[]) => m.audit(...a) }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_s: unknown, h: unknown) => h }))

import { DELETE, GET, POST } from './route'

const params = { id: 'c1' }
const denied = new Response(null, { status: 403 })
const owner = { all: false, namespaces: new Set(['a1', 'a2']), projects: [{ id: 'p1', name: 'shop' }] }
const NETWORK = {
  namespaces: [{ name: 'a1', labels: {} }, { name: 'b', labels: {} }, { name: 'kube-system', labels: {} }],
  raw: [], isolating: [], workloads: new Map(), system: { ingress: [{ namespace: 'kube-system', workload: 'traefik', selector: { app: 'traefik' } }], monitoring: [] }, truncated: false,
}

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.helm.mockResolvedValue({ ok: true, tenantId: 't1', clusterId: 'c1', clusterName: 'prod', input: { clusterId: 'c1' }, scope: { all: true } })
  m.clusterPerm.mockResolvedValue(null)
  m.read.mockResolvedValue({ ok: true, value: NETWORK })
  m.list.mockResolvedValue([{ id: 'p1', name: 'shop', networkIsolation: true, namespaces: ['a1'] }])
  m.enforced.mockResolvedValue([])
  m.system.mockResolvedValue(NETWORK.system)
  m.write.mockResolvedValue({ ok: true, replaced: false })
  m.remove.mockResolvedValue({ ok: true })
})

describe('GET the network of a cluster', () => {
  it('reads the whole cluster for its administrator, who writes anywhere but in Kubernetes\' own namespaces', async () => {
    m.enforced.mockResolvedValue(['protect-proxcenter-objects'])
    const res = await callRoute(GET, { params })
    expect(res.status).toBe(200)
    const body = await readJson(res) as any
    expect(m.helm).toHaveBeenCalledWith('c1', 'k8s.view', { projects: true })
    expect(m.read).toHaveBeenCalledWith({ clusterId: 'c1' }, null)
    expect(m.list).toHaveBeenCalledWith('t1', 'c1')
    expect(body.namespaces.map((n: any) => [n.name, n.isolation])).toEqual([['a1', 'missing'], ['b', null], ['kube-system', null]])
    expect(body.editable).toEqual(['a1', 'b'])
    expect(body.reapply).toEqual(['p1'])
    expect(body.guardedByKyverno).toBe(true)
    expect(body.scope).toBe('cluster')
  })

  it('reads a project member\'s namespaces only; an owner writes in its projects\'', async () => {
    m.helm.mockResolvedValue({ ok: true, tenantId: 't1', clusterId: 'c1', clusterName: 'prod', input: { clusterId: 'c1' }, scope: { all: false, namespaces: new Set(['a2', 'a1']), projects: [{ id: 'p1' }] } })
    m.clusterPerm.mockResolvedValue(denied)
    m.nsScope.mockResolvedValue({ scope: owner })
    const body = await readJson(await callRoute(GET, { params })) as any
    expect(m.read).toHaveBeenCalledWith({ clusterId: 'c1' }, ['a1', 'a2'])
    expect(m.list).toHaveBeenCalledWith('t1', 'c1', { only: ['p1'] })
    expect(body.editable).toEqual(['a1'])
    expect(body.scope).toBe('projects')
    // A member who owns nothing reads only.
    m.nsScope.mockResolvedValue({ response: denied })
    expect((await readJson(await callRoute(GET, { params })) as any).editable).toEqual([])
    expect((await readJson(await callRoute(GET, { params })) as any).reapply).toEqual([])
  })

  it('stops at the refusal, and says when the cluster cannot be read', async () => {
    m.read.mockResolvedValue({ ok: false, errorCode: 'forbidden' })
    expect((await callRoute(GET, { params })).status).toBe(403)
    m.helm.mockResolvedValue({ ok: false, response: denied })
    expect(await callRoute(GET, { params })).toBe(denied)
  })
})

describe('POST a rule of the Network tab', () => {
  it('writes the preset in the namespace, the project\'s namespaces and ingress controllers filled in, and audits it', async () => {
    m.projectNet.mockResolvedValue({ id: 'p1', name: 'shop', networkIsolation: true, namespaces: ['a1', 'a2'] })
    const res = await callRoute(POST, { params, body: { namespace: 'a1', preset: 'same-project' } })
    expect(res.status).toBe(201)
    expect(await readJson(res)).toEqual({ name: 'proxcenter-allow-same-project', replaced: false })
    const policy = m.write.mock.calls[0][1]
    expect(policy.metadata).toMatchObject({ name: 'proxcenter-allow-same-project', namespace: 'a1' })
    expect(policy.spec.ingress[0].from[0].namespaceSelector.matchExpressions[0].values).toEqual(['a1', 'a2'])
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'create', resourceType: 'kubernetesNetworkPolicy', status: 'success' }))
    m.write.mockResolvedValue({ ok: true, replaced: true })
    const again = await callRoute(POST, { params, body: { namespace: 'a1', preset: 'from-ingress' } })
    expect(again.status).toBe(200)
    expect(m.write.mock.calls[1][1].spec.ingress[0].from[0].podSelector).toEqual({ matchLabels: { app: 'traefik' } })
    await callRoute(POST, { params, body: { namespace: 'a1', preset: 'cidr', cidr: '10.0.0.0/8', ports: [{ port: 443 }] } })
    expect(m.audit).toHaveBeenLastCalledWith(expect.objectContaining({ details: expect.objectContaining({ cidr: '10.0.0.0/8', ports: [{ protocol: 'TCP', port: 443 }] }) }))
  })

  it('refuses a bad request, a namespace of Kubernetes, one outside the owner\'s projects, and says why a preset cannot be written', async () => {
    expect((await callRoute(POST, { params, body: { namespace: 'Bad', preset: 'deny-all' } })).status).toBe(400)
    expect((await callRoute(POST, { params, body: { namespace: 'a1', preset: 'egress-dns' } })).status).toBe(400)
    expect(await readJson(await callRoute(POST, { params, body: { namespace: 'kube-system', preset: 'deny-all' } }))).toEqual({ error: 'protected' })
    m.projectNet.mockResolvedValue(null)
    const outside = await callRoute(POST, { params, body: { namespace: 'b', preset: 'same-project' } })
    expect(outside.status).toBe(409)
    expect(await readJson(outside)).toEqual({ error: 'not_in_project' })
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ status: 'failure' }))
    m.write.mockResolvedValue({ ok: false, errorCode: 'foreign_policy' })
    expect((await callRoute(POST, { params, body: { namespace: 'b', preset: 'deny-all' } })).status).toBe(409)
    m.write.mockResolvedValue({ ok: false, errorCode: 'unreachable' })
    expect((await callRoute(POST, { params, body: { namespace: 'b', preset: 'deny-all' } })).status).toBe(502)
    m.clusterPerm.mockResolvedValue(denied)
    m.nsScope.mockResolvedValue({ scope: owner })
    expect((await callRoute(POST, { params, body: { namespace: 'b', preset: 'deny-all' } })).status).toBe(403)
    m.write.mockResolvedValue({ ok: true, replaced: false })
    expect((await callRoute(POST, { params, body: { namespace: 'a1', preset: 'deny-all' } })).status).toBe(201)
    m.nsScope.mockResolvedValue({ scope: { all: true } })
    expect((await callRoute(POST, { params, body: { namespace: 'b', preset: 'deny-all' } })).status).toBe(201)
    m.helm.mockResolvedValue({ ok: false, response: denied })
    expect(await callRoute(POST, { params, body: { namespace: 'a1', preset: 'deny-all' } })).toBe(denied)
  })
})

describe('DELETE a rule of the Network tab', () => {
  it('removes one of the tab\'s rules, never the project\'s isolation nor a policy of another name', async () => {
    const res = await callRoute(DELETE, { params, body: { namespace: 'a1', name: 'proxcenter-deny-all' } })
    expect(res.status).toBe(200)
    expect(m.remove).toHaveBeenCalledWith({ clusterId: 'c1' }, 'a1', 'proxcenter-deny-all')
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'delete', status: 'success' }))
    for (const name of ['proxcenter-project-isolation', 'team-policy', 42]) {
      expect(await readJson(await callRoute(DELETE, { params, body: { namespace: 'a1', name } }))).toEqual({ error: 'not_removable' })
    }
    m.remove.mockResolvedValue({ ok: false, errorCode: 'not_found' })
    expect((await callRoute(DELETE, { params, body: { namespace: 'a1', name: 'proxcenter-deny-all' } })).status).toBe(404)
    expect(m.audit).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'failure' }))
    m.helm.mockResolvedValue({ ok: false, response: denied })
    expect(await callRoute(DELETE, { params, body: { namespace: 'a1', name: 'proxcenter-deny-all' } })).toBe(denied)
  })
})
