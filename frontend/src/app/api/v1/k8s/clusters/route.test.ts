import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const requireK8sPermissionMock = vi.fn()
const resolveStrictTenantMock = vi.fn()
const listClustersMock = vi.fn()
const createClusterMock = vi.fn()
const auditMock = vi.fn()

// The API token guard is covered by routeGuard.test.ts and writeContract.test.ts.
vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sPermission: (...a: any[]) => requireK8sPermissionMock(...a), requireK8sClusterPermission: (...a: any[]) => requireK8sPermissionMock(...a), requireK8sTenantPermission: (...a: any[]) => requireK8sPermissionMock(...a), requireK8sSharedPermission: (...a: any[]) => requireK8sPermissionMock(...a), k8sClusterPerimeter: (...a: any[]) => perimeterMock(...a), inPerimeter: (p: any, id: string) => p.all || p.clusters.has(id) }))
const perimeterMock = vi.fn()
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view', K8S_MANAGE: 'k8s.manage' } }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: (...a: any[]) => resolveStrictTenantMock(...a) }))
vi.mock('@/lib/k8s/repository', () => ({ listClusters: (...a: any[]) => listClustersMock(...a), createCluster: (t: string, input: unknown, tx?: unknown) => { createTxs.push(tx); return createClusterMock(t, input) }, toMemberView: (r: any) => ({ id: r.id, name: r.name, member: true }) }))
vi.mock('@/lib/audit', () => ({ audit: (...a: any[]) => auditMock(...a) }))
const checkConnectivityMock = vi.fn()
const requireQuotaMock = vi.fn()
const nodeAccessMock = vi.fn()
vi.mock('@/lib/k8s/orchestrator', () => ({ checkConnectivity: (...a: any[]) => checkConnectivityMock(...a), checkNodeAccess: (...a: any[]) => nodeAccessMock(...a) }))
const quotaTx = { fake: 'quota-tx' }
const createTxs: unknown[] = []
const runNodesMock = vi.fn()
vi.mock('@/lib/k8s/license/nodeUsage', () => ({
  // The real one counts and writes in one locked transaction (nodeUsage.test.ts).
  withK8sNodeQuota: async (requested: any, write: (tx: unknown) => Promise<unknown>) => {
    const n = typeof requested === 'number' ? requested : await requested(quotaTx)
    const refused = await requireQuotaMock(n)
    return refused ? { ok: false, response: refused } : { ok: true, value: await write(quotaTx) }
  },
  runNodesOf: (...a: any[]) => runNodesMock(...a),
  refusalCode: async (r: Response) => { const b = await r.clone().json(); return b.code ?? b.error },
}))

const tokenKubeconfig = `apiVersion: v1\nkind: Config\ncurrent-context: ctx\nclusters:\n- name: c1\n  cluster:\n    server: https://10.0.0.1:6443\ncontexts:\n- name: ctx\n  context: { cluster: c1, user: u1 }\nusers:\n- name: u1\n  user:\n    token: abc`

beforeEach(() => {
  requireK8sPermissionMock.mockReset().mockResolvedValue(null)
  perimeterMock.mockReset().mockResolvedValue({ all: true })
  resolveStrictTenantMock.mockReset().mockResolvedValue({ ok: true, tenantId: 't1' })
  listClustersMock.mockReset().mockResolvedValue([{ id: 'c1', name: 'dev' }])
  createClusterMock.mockReset().mockResolvedValue('new-id')
  auditMock.mockReset().mockResolvedValue('a1')
  checkConnectivityMock.mockReset().mockResolvedValue({ ok: true, value: { state: 'healthy', nodesReady: 3, nodesTotal: 3 } })
  requireQuotaMock.mockReset().mockResolvedValue(null)
  nodeAccessMock.mockReset().mockResolvedValue({ reachable: true, allowed: true, subject: null })
  createTxs.length = 0
})


import { _audience } from '@/lib/k8s/license/audience'
// Provider side by default (the figures); a test turns the caller into a tenant.
const seesFigures = vi.fn()
beforeEach(() => { seesFigures.mockReset().mockResolvedValue(true); vi.spyOn(_audience, 'canSeeQuotaFigures').mockImplementation(() => seesFigures()) })

describe('GET /api/v1/k8s/clusters', () => {
  it('403 when gate denies', async () => {
    requireK8sPermissionMock.mockResolvedValue(new Response('no', { status: 403 }))
    const GET = (await import('./route')).GET
    const res = await callRoute(GET)
    expect(res.status).toBe(403)
  })
  it('403 when tenant invalid', async () => {
    resolveStrictTenantMock.mockResolvedValue({ ok: false, response: new Response('no', { status: 403 }) })
    const GET = (await import('./route')).GET
    const res = await callRoute(GET)
    expect(res.status).toBe(403)
  })
  it('reduces a cluster seen only through a project to its name and state', async () => {
    listClustersMock.mockResolvedValue([{ id: 'c1', name: 'dev', apiServerUrl: 'https://a' }, { id: 'c2', name: 'web', apiServerUrl: 'https://b' }, { id: 'c3', name: 'other' }])
    // With its projects: c1 and c2; as a whole: c1 only.
    perimeterMock.mockImplementation(async (_p: string, opts?: { projects?: boolean }) => ({ all: false, clusters: new Set(opts?.projects ? ['c1', 'c2'] : ['c1']) }))
    const GET = (await import('./route')).GET
    const json: any = await readJson(await callRoute(GET))
    expect(json.clusters).toEqual([{ id: 'c1', name: 'dev', apiServerUrl: 'https://a' }, { id: 'c2', name: 'web', member: true }])
  })
  it('lists for tenant', async () => {
    const GET = (await import('./route')).GET
    const res = await callRoute(GET)
    expect(res.status).toBe(200)
    expect(((await readJson(res)) as any).clusters[0].name).toBe('dev')
    expect(listClustersMock).toHaveBeenCalledWith('t1')
  })
})

describe('POST /api/v1/k8s/clusters', () => {
  it('403 when gate denies', async () => {
    requireK8sPermissionMock.mockResolvedValue(new Response('no', { status: 403 }))
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { body: { name: 'dev', kubeconfig: tokenKubeconfig, context: 'ctx' } })
    expect(res.status).toBe(403)
  })
  it('403 when tenant invalid', async () => {
    resolveStrictTenantMock.mockResolvedValue({ ok: false, response: new Response('no', { status: 403 }) })
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { body: { name: 'dev', kubeconfig: tokenKubeconfig, context: 'ctx' } })
    expect(res.status).toBe(403)
  })
  it('creates, audits, returns 201 id', async () => {
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { body: { name: 'dev', kubeconfig: tokenKubeconfig, context: 'ctx', distro: 'k3s' } })
    expect(res.status).toBe(201)
    expect(((await readJson(res)) as any).id).toBe('new-id')
    expect(createClusterMock).toHaveBeenCalledWith('t1', expect.objectContaining({ name: 'dev', distro: 'k3s' }))
    expect(auditMock).toHaveBeenCalled()
  })
  it('400 + audit failure on disallowed auth', async () => {
    const POST = (await import('./route')).POST
    const bad = tokenKubeconfig.replace('token: abc', 'exec:\n      command: aws')
    const res = await callRoute(POST, { body: { name: 'dev', kubeconfig: bad, context: 'ctx' } })
    expect(res.status).toBe(400)
    expect(createClusterMock).not.toHaveBeenCalled()
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'failure', category: 'k8s' }))
  })

  it('checks the K8S node quota with the nodes the cluster answers with, and registers them in its transaction', async () => {
    const POST = (await import('./route')).POST
    await callRoute(POST, { body: { name: 'dev', kubeconfig: tokenKubeconfig, context: 'ctx' } })
    expect(requireQuotaMock).toHaveBeenCalledWith(3)
    expect(createTxs).toEqual([quotaTx])
    expect(createClusterMock).toHaveBeenCalledWith('t1', expect.objectContaining({ nodes: { ready: 3, total: 3 } }))
  })
  it('refuses a kubeconfig that may not read the node list, naming the identity to bind', async () => {
    checkConnectivityMock.mockResolvedValue({ ok: true, value: { state: 'unknown', version: 'v1.30.0' } })
    nodeAccessMock.mockResolvedValue({ reachable: true, allowed: false, subject: { kind: 'ServiceAccount', name: 'ci', namespace: 'apps' } })
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { body: { name: 'dev', kubeconfig: tokenKubeconfig, context: 'ctx' } })
    expect(res.status).toBe(422)
    expect(await readJson(res)).toEqual({ error: 'k8s_nodes_forbidden', subject: { kind: 'ServiceAccount', name: 'ci', namespace: 'apps' } })
    expect(requireQuotaMock).not.toHaveBeenCalled()
    expect(createClusterMock).not.toHaveBeenCalled()
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'failure', details: { error: 'k8s_nodes_forbidden' } }))
  })
  it('refuses a cluster that does not answer, to retry once reachable', async () => {
    checkConnectivityMock.mockResolvedValue({ ok: false, error: 'unreachable', value: { state: 'unreachable' } })
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { body: { name: 'dev', kubeconfig: tokenKubeconfig, context: 'ctx' } })
    expect(res.status).toBe(503)
    expect(await readJson(res)).toEqual({ error: 'k8s_cluster_unreachable' })
    expect(createClusterMock).not.toHaveBeenCalled()
  })
  it('keeps the generic refusal when the right is there but the nodes still cannot be read', async () => {
    checkConnectivityMock.mockResolvedValue({ ok: true, value: { state: 'unknown', version: 'v1.30.0' } })
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { body: { name: 'dev', kubeconfig: tokenKubeconfig, context: 'ctx' } })
    expect(res.status).toBe(422)
    expect(await readJson(res)).toEqual({ error: 'k8s_nodes_uncountable' })
  })
  it('counts a cluster that lists 0 nodes as 0 (nothing added)', async () => {
    checkConnectivityMock.mockResolvedValue({ ok: true, value: { state: 'unknown', nodesReady: 0, nodesTotal: 0 } })
    const POST = (await import('./route')).POST
    expect((await callRoute(POST, { body: { name: 'dev', kubeconfig: tokenKubeconfig, context: 'ctx' } })).status).toBe(201)
    expect(requireQuotaMock).toHaveBeenCalledWith(0)
  })
  it('strips the figures of a quota refusal for a tenant caller', async () => {
    seesFigures.mockResolvedValue(false)
    requireQuotaMock.mockResolvedValue(Response.json({ error: 'K8S_NODE_QUOTA', licensed: 5, used: 4, requested: 3 }, { status: 403 }))
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { body: { name: 'dev', kubeconfig: tokenKubeconfig, context: 'ctx' } })
    expect(res.status).toBe(403)
    expect(await readJson(res)).toEqual({ error: 'K8S_NODE_QUOTA' })
  })
  it('refuses the import over the quota, with the contract body, and registers nothing', async () => {
    requireQuotaMock.mockResolvedValue(Response.json({ error: 'K8S_NODE_QUOTA', licensed: 5, used: 4, requested: 3 }, { status: 403 }))
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { body: { name: 'dev', kubeconfig: tokenKubeconfig, context: 'ctx' } })
    expect(res.status).toBe(403)
    expect(await readJson(res)).toEqual({ error: 'K8S_NODE_QUOTA', licensed: 5, used: 4, requested: 3 })
    expect(createClusterMock).not.toHaveBeenCalled()
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'failure', details: { error: 'K8S_NODE_QUOTA' } }))
  })
})
