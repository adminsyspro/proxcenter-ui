import { beforeEach, describe, expect, it, vi } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const m = vi.hoisted(() => ({
  clusterPerm: vi.fn(),
  view: vi.fn(),
  principal: vi.fn(),
  tenant: vi.fn(),
  cluster: vi.fn(),
  list: vi.fn(),
  create: vi.fn(),
  get: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  addNs: vi.fn(),
  removeNs: vi.fn(),
  label: vi.fn(),
  hold: vi.fn(),
  access: vi.fn(),
  audit: vi.fn(),
  sync: vi.fn(),
  resync: vi.fn(),
}))

vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view', K8S_MANAGE: 'k8s.manage' } }))
vi.mock('@/lib/auth/principal', () => ({ getPrincipal: () => m.principal() }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sClusterPermission: (...a: unknown[]) => m.clusterPerm(...a) }))
vi.mock('@/lib/k8s/requireK8sViewCluster', () => ({ requireK8sViewCluster: (...a: unknown[]) => m.view(...a) }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: () => m.tenant() }))
vi.mock('@/lib/k8s/repository', () => ({ getClusterWithCredential: (...a: unknown[]) => m.cluster(...a) }))
vi.mock('@/lib/k8s/orchestrator', () => ({ credToInput: (a: { clusterId: string }) => ({ clusterId: a.clusterId }) }))
vi.mock('@/lib/k8s/projects/repository', () => ({
  listProjects: (...a: unknown[]) => m.list(...a),
  createProject: (...a: unknown[]) => m.create(...a),
  getProject: (...a: unknown[]) => m.get(...a),
  updateProject: (...a: unknown[]) => m.update(...a),
  deleteProject: (...a: unknown[]) => m.remove(...a),
  addProjectNamespace: (...a: unknown[]) => m.addNs(...a),
  removeProjectNamespace: (...a: unknown[]) => m.removeNs(...a),
}))
vi.mock('@/lib/k8s/server/namespaceOps', () => ({ setProjectLabel: (...a: unknown[]) => m.label(...a), holdToProjectPodSecurity: (...a: unknown[]) => m.hold(...a) }))
vi.mock('@/lib/k8s/projects/access', () => ({ projectAccess: (...a: unknown[]) => m.access(...a) }))
const ruleState = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => 'Enforce'))
vi.mock('@/lib/k8s/policies/settings', () => ({ exposureRuleState: (...a: unknown[]) => ruleState(...a) }))
vi.mock('@/lib/k8s/projects/exposure', () => ({ getMemberExposure: async (tenantId: string, clusterId: string) => (tenantId === 't1' && clusterId === 'c1' ? { nodePort: false, loadBalancer: true } : null) }))
vi.mock('@/lib/audit', () => ({ audit: (...a: unknown[]) => m.audit(...a) }))
vi.mock('@/lib/k8s/server/networkIsolation', () => ({ syncProjectNetwork: (...a: unknown[]) => m.sync(...a) }))
vi.mock('@/lib/k8s/projects/network', () => ({ resyncProject: (...a: unknown[]) => m.resync(...a) }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_s: unknown, h: unknown) => h }))

import { GET, POST } from './route'
import { DELETE as DELETE_PROJECT, PATCH } from './[projectId]/route'
import { DELETE as DELETE_NS, POST as ADD_NS } from './[projectId]/namespaces/route'

const project = { id: 'p1', name: 'web', description: null, quota: null, networkIsolation: false, namespaces: ['web-prod'], members: null, createdAt: '2026-12-09T00:00:00.000Z' }
const member = { all: false, namespaces: new Set(['web-prod']), projects: [{ id: 'p1', name: 'web' }] }
const denied = new Response(null, { status: 403 })
const params = { id: 'c1' }
const pParams = { id: 'c1', projectId: 'p1' }

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.clusterPerm.mockResolvedValue(null)
  m.view.mockResolvedValue({ ok: true, tenantId: 't1', scope: { all: true } })
  m.principal.mockResolvedValue({ ok: true, principal: { kind: 'session', userId: 'u1', tenantId: 't1' } })
  m.tenant.mockResolvedValue({ ok: true, tenantId: 't1' })
  m.cluster.mockResolvedValue({ row: { id: 'c1', name: 'prod', credentialVersion: 1 }, credential: {} })
  m.list.mockResolvedValue([project])
  m.get.mockResolvedValue(project)
  m.access.mockResolvedValue({ all: true, view: null, manage: null, exec: null, namespaceProjects: null })
  m.label.mockResolvedValue({ ok: true, value: { labelled: true } })
  m.hold.mockResolvedValue({ ok: true, value: { level: 'baseline', raised: false } })
  m.audit.mockResolvedValue('a1')
  m.sync.mockResolvedValue({ errors: [] })
  m.resync.mockResolvedValue([])
})

describe('GET the projects of a cluster', () => {
  it('lists them all, with members, for a caller who views the whole cluster', async () => {
    const res = await callRoute(GET, { params })
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({
      projects: [project], access: { all: true, view: null, manage: null, exec: null, namespaceProjects: null },
      // How the cluster lets its project members expose a Service: read by the form and by the projects view.
      memberExposure: { nodePort: false, loadBalancer: true },
      // Whether the cluster holds the members to it too (Kyverno rule 4): for whoever sees the whole cluster.
      exposurePolicy: 'Enforce',
    })
    expect(ruleState).toHaveBeenCalledWith('t1', 'c1')
    expect(m.view).toHaveBeenCalledWith('c1', { projects: true })
    expect(m.list).toHaveBeenCalledWith('t1', 'c1', { withMembers: true })
  })

  it("lists a project member's own only, without counting members", async () => {
    m.view.mockResolvedValue({ ok: true, tenantId: 't1', scope: member })
    ruleState.mockClear()
    const body = await readJson(await callRoute(GET, { params })) as Record<string, unknown>
    expect(m.list).toHaveBeenCalledWith('t1', 'c1', { only: ['p1'] })
    expect(body.exposurePolicy).toBeUndefined()
    expect(ruleState).not.toHaveBeenCalled()
  })

  it('stops at the refusal', async () => {
    m.view.mockResolvedValue({ ok: false, response: denied })
    expect(await callRoute(GET, { params })).toBe(denied)
  })
})

describe('POST a project', () => {
  it('creates it with k8s.manage on the cluster, and audits it', async () => {
    m.create.mockResolvedValue({ ok: true, project })
    const res = await callRoute(POST, { params, body: { name: 'web', quota: { cpu: '4', memory: '8Gi', pods: 50 } } })
    expect(res.status).toBe(201)
    expect(m.clusterPerm).toHaveBeenCalledWith('k8s.manage', 'c1')
    expect(m.create).toHaveBeenCalledWith('t1', 'c1', { name: 'web', description: null, quota: { cpu: '4', memory: '8Gi', pods: 50 } }, 'u1')
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'create', resourceType: 'kubernetesProject', resourceId: 'p1', status: 'success' }))
  })

  it('isolates it on the network unless told otherwise, and refuses a setting that is not a boolean', async () => {
    m.create.mockResolvedValue({ ok: true, project })
    await callRoute(POST, { params, body: { name: 'web' } })
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ networkIsolation: true }) }))
    await callRoute(POST, { params, body: { name: 'open', networkIsolation: false } })
    expect(m.create).toHaveBeenLastCalledWith('t1', 'c1', { name: 'open', description: null, quota: null, networkIsolation: false }, 'u1')
    const bad = await callRoute(POST, { params, body: { name: 'web', networkIsolation: 'yes' } })
    expect(bad.status).toBe(400)
    expect(await readJson(bad)).toEqual({ error: 'invalid_network_isolation' })
    // A new project has no namespace yet: nothing to write in the cluster.
    expect(m.sync).not.toHaveBeenCalled()
  })

  it('refuses a bad name, a taken one, a missing permission, a cluster of another tenant', async () => {
    expect((await callRoute(POST, { params, body: { name: 'Web' } })).status).toBe(400)
    m.create.mockResolvedValue({ ok: false, error: 'conflict' })
    expect((await callRoute(POST, { params, body: { name: 'web' } })).status).toBe(409)
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ status: 'failure' }))
    m.cluster.mockResolvedValue(null)
    expect((await callRoute(POST, { params, body: { name: 'web' } })).status).toBe(404)
    m.clusterPerm.mockResolvedValue(denied)
    expect(await callRoute(POST, { params, body: { name: 'web' } })).toBe(denied)
  })
})

describe('PATCH and DELETE a project', () => {
  it('a new name is written on its namespaces', async () => {
    m.update.mockResolvedValue({ ok: true, project: { ...project, name: 'shop' }, renamedFrom: 'web' })
    const res = await callRoute(PATCH, { params: pParams, body: { name: 'shop' } })
    expect(res.status).toBe(200)
    expect(m.label).toHaveBeenCalledWith({ clusterId: 'c1' }, 'web-prod', 'shop')
    expect(((await readJson(res)) as { labelErrors: string[] }).labelErrors).toEqual([])
  })

  it('writes or removes the isolation in its namespaces when switched, or renamed while on, and names those the cluster refused', async () => {
    const on = { ...project, networkIsolation: true }
    m.update.mockResolvedValue({ ok: true, project: on, renamedFrom: null, isolationChanged: true })
    m.resync.mockResolvedValue([{ namespace: 'web-prod', error: 'forbidden' }])
    const res = await callRoute(PATCH, { params: pParams, body: { name: 'web', networkIsolation: true } })
    expect(m.update).toHaveBeenCalledWith('t1', 'c1', 'p1', { name: 'web', description: null, quota: null, networkIsolation: true })
    expect(m.resync).toHaveBeenCalledWith('t1', 'c1', 'p1', { clusterId: 'c1' }, { force: true })
    expect(((await readJson(res)) as { networkErrors: unknown[] }).networkErrors).toEqual([{ namespace: 'web-prod', error: 'forbidden' }])
    m.resync.mockClear()
    m.update.mockResolvedValue({ ok: true, project: { ...on, name: 'shop' }, renamedFrom: 'web', isolationChanged: false })
    await callRoute(PATCH, { params: pParams, body: { name: 'shop' } })
    expect(m.resync).toHaveBeenCalledTimes(1)
    m.resync.mockClear()
    m.update.mockResolvedValue({ ok: true, project, renamedFrom: 'x', isolationChanged: false })
    await callRoute(PATCH, { params: pParams, body: { name: 'web' } })
    expect(m.resync).not.toHaveBeenCalled()
  })

  it('the same name touches no label; a conflict is 409; an unknown project 404', async () => {
    m.update.mockResolvedValue({ ok: true, project, renamedFrom: null })
    expect((await callRoute(PATCH, { params: pParams, body: { name: 'web', description: 'x' } })).status).toBe(200)
    expect(m.label).not.toHaveBeenCalled()
    m.update.mockResolvedValue({ ok: false, error: 'conflict' })
    expect((await callRoute(PATCH, { params: pParams, body: { name: 'shop' } })).status).toBe(409)
    m.get.mockResolvedValue(null)
    expect((await callRoute(PATCH, { params: pParams, body: { name: 'shop' } })).status).toBe(404)
  })

  it('deleting it takes the label off its namespaces and names those the cluster refused', async () => {
    m.remove.mockResolvedValue({ name: 'web', namespaces: ['web-prod', 'web-dev'] })
    m.label.mockImplementation(async (_i: unknown, ns: string) => (ns === 'web-dev' ? { ok: false, errorCode: 'forbidden' } : { ok: true }))
    const res = await callRoute(DELETE_PROJECT, { params: pParams })
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ deleted: true, labelErrors: ['web-dev'], networkErrors: [] })
    expect(m.remove).toHaveBeenCalledWith('t1', 'c1', 'p1')
    // Its isolation and "same project" rules go with it.
    expect(m.sync).toHaveBeenCalledWith({ clusterId: 'c1' }, { name: 'web', namespaces: [], networkIsolation: false }, { removed: ['web-prod', 'web-dev'] })
    expect(m.label).toHaveBeenCalledWith({ clusterId: 'c1' }, 'web-prod', null)
  })

  it('needs k8s.manage on the whole cluster', async () => {
    m.clusterPerm.mockResolvedValue(denied)
    expect(await callRoute(DELETE_PROJECT, { params: pParams })).toBe(denied)
    expect(m.remove).not.toHaveBeenCalled()
  })
})

describe('the namespaces of a project', () => {
  it('puts one in, labelled; never one of Kubernetes, one of another project, or one the cluster has not', async () => {
    m.addNs.mockResolvedValue({ ok: true })
    expect((await callRoute(ADD_NS, { params: pParams, body: { namespace: 'web-dev' } })).status).toBe(201)
    expect(m.addNs).toHaveBeenCalledWith('p1', 'c1', 'web-dev')
    expect(m.label).toHaveBeenCalledWith({ clusterId: 'c1' }, 'web-dev', 'web')
    expect((await callRoute(ADD_NS, { params: pParams, body: { namespace: 'kube-system' } })).status).toBe(409)
    expect((await callRoute(ADD_NS, { params: pParams, body: { namespace: 'Bad Name' } })).status).toBe(400)
    m.addNs.mockResolvedValue({ ok: false, error: 'conflict' })
    const other = await callRoute(ADD_NS, { params: pParams, body: { namespace: 'shop' } })
    expect(other.status).toBe(409)
    expect(await readJson(other)).toEqual({ error: 'in_other_project' })
    m.addNs.mockResolvedValue({ ok: true })
    m.label.mockResolvedValue({ ok: false, errorCode: 'not_found' })
    expect((await callRoute(ADD_NS, { params: pParams, body: { namespace: 'ghost' } })).status).toBe(404)
    // Not recorded when the cluster does not have it.
    expect(m.removeNs).toHaveBeenCalledWith('p1', 'c1', 'ghost')
  })

  it('holds a namespace to the project Pod Security level before it joins, and records a raise', async () => {
    m.addNs.mockResolvedValue({ ok: true })
    m.hold.mockResolvedValue({ ok: true, value: { level: 'baseline', raised: true } })
    expect((await callRoute(ADD_NS, { params: pParams, body: { namespace: 'legacy' } })).status).toBe(201)
    expect(m.hold).toHaveBeenCalledWith({ clusterId: 'c1' }, 'legacy')
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ status: 'success', details: expect.objectContaining({ addNamespace: 'legacy', podSecurityRaised: 'baseline' }) }))
    // The level cannot be set: the namespace does not join.
    m.hold.mockResolvedValue({ ok: false, errorCode: 'forbidden' })
    m.label.mockClear()
    expect((await callRoute(ADD_NS, { params: pParams, body: { namespace: 'locked' } })).status).toBe(403)
    expect(m.label).not.toHaveBeenCalled()
    expect(m.removeNs).toHaveBeenCalledWith('p1', 'c1', 'locked')
  })

  it('keeps the project\'s network in step as a namespace joins or leaves, naming the namespaces the cluster refused', async () => {
    m.addNs.mockResolvedValue({ ok: true })
    m.resync.mockResolvedValue([{ namespace: 'web-dev', error: 'forbidden' }])
    const added = await callRoute(ADD_NS, { params: pParams, body: { namespace: 'web-dev' } })
    expect(await readJson(added)).toEqual({ added: 'web-dev', networkErrors: [{ namespace: 'web-dev', error: 'forbidden' }] })
    expect(m.resync).toHaveBeenCalledWith('t1', 'c1', 'p1', { clusterId: 'c1' }, { membershipChanged: true })
    m.removeNs.mockResolvedValue(true)
    m.resync.mockResolvedValue([])
    await callRoute(DELETE_NS, { params: pParams, body: { namespace: 'web-prod' } })
    expect(m.resync).toHaveBeenLastCalledWith('t1', 'c1', 'p1', { clusterId: 'c1' }, { membershipChanged: true, removed: ['web-prod'] })
  })

  it('takes one out, unlabelled', async () => {
    m.removeNs.mockResolvedValue(true)
    const res = await callRoute(DELETE_NS, { params: pParams, body: { namespace: 'web-prod' } })
    expect(res.status).toBe(200)
    expect(m.label).toHaveBeenCalledWith({ clusterId: 'c1' }, 'web-prod', null)
    m.removeNs.mockResolvedValue(false)
    expect((await callRoute(DELETE_NS, { params: pParams, body: { namespace: 'shop' } })).status).toBe(404)
  })
})
