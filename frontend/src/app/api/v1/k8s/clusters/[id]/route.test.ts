import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const requireK8sPermissionMock = vi.fn()
const resolveStrictTenantMock = vi.fn()
const getWithCredMock = vi.fn()
const replaceCredMock = vi.fn()
const updateMetaMock = vi.fn()
const persistHealthMock = vi.fn()
const deleteClusterMock = vi.fn()
const deleteClusterNodesMock = vi.fn()
const fetchHealthMock = vi.fn()
const invalidateMock = vi.fn()
const auditMock = vi.fn()

// The API token guard is covered by routeGuard.test.ts and writeContract.test.ts.
vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sPermission: (...a: any[]) => requireK8sPermissionMock(...a), requireK8sClusterPermission: (...a: any[]) => requireK8sPermissionMock(...a), requireK8sTenantPermission: (...a: any[]) => requireK8sPermissionMock(...a), requireK8sSharedPermission: (...a: any[]) => requireK8sPermissionMock(...a), k8sClusterPerimeter: async () => ({ all: true }), inPerimeter: () => true }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view', K8S_MANAGE: 'k8s.manage' } }))
const requireK8sProvisionMock = vi.fn()
const provisionTargetMock = vi.fn()
const destroyClusterNodesMock = vi.fn()
const destroyRunMock = vi.fn()
const detachRunMock = vi.fn()
const getNodeMappingMock = vi.fn()
const linkableMock = vi.fn()
vi.mock('@/lib/k8s/linkedConnection', async orig => ({ ...(await orig<typeof import('@/lib/k8s/linkedConnection')>()), linkableConnection: (...a: any[]) => linkableMock(...a) }))
vi.mock('@/lib/k8s/requireK8sProvision', () => ({ requireK8sProvision: (...a: any[]) => requireK8sProvisionMock(...a) }))
vi.mock('@/lib/k8s/provisionAccess', () => ({ requireProvisionTarget: (...a: any[]) => provisionTargetMock(...a) }))
vi.mock('@/lib/k8s/server/destroyClusterNodes', () => ({ destroyClusterNodes: (...a: any[]) => destroyClusterNodesMock(...a) }))
vi.mock('@/lib/k8s/provisionOrchestrator', () => ({ destroyProvisionRun: (...a: any[]) => destroyRunMock(...a), detachProvisionRun: (...a: any[]) => detachRunMock(...a) }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: (...a: any[]) => resolveStrictTenantMock(...a) }))
vi.mock('@/lib/k8s/repository', () => ({
  getClusterWithCredential: (...a: any[]) => getWithCredMock(...a),
  replaceCredential: (...a: any[]) => replaceCredMock(...a),
  updateMeta: (...a: any[]) => updateMetaMock(...a),
  persistHealth: (...a: any[]) => persistHealthMock(...a),
  deleteCluster: (...a: any[]) => deleteClusterMock(...a),
  deleteClusterNodes: (...a: any[]) => deleteClusterNodesMock(...a),
  getNodeMapping: (...a: any[]) => getNodeMappingMock(...a),
  toMemberView: (r: any) => ({ id: r.id, name: r.name, member: true }),
}))
// The caller's scope on the cluster: the whole of it unless a test says otherwise.
const scopeMock = vi.fn()
vi.mock('@/lib/k8s/namespaceScope', () => ({ requireK8sNamespaceScope: (...a: any[]) => scopeMock(...a) }))
const checkConnectivityMock = vi.fn()
vi.mock('@/lib/k8s/orchestrator', () => ({ fetchHealth: (...a: any[]) => fetchHealthMock(...a), invalidateClient: (...a: any[]) => invalidateMock(...a), checkConnectivity: (...a: any[]) => checkConnectivityMock(...a), checkNodeAccess: (...a: any[]) => nodeAccessMock(...a) }))
const nodeAccessMock = vi.fn()
const requireQuotaMock = vi.fn()
const clusterNodesMock = vi.fn()
const quotaTx = { fake: 'quota-tx' }
vi.mock('@/lib/k8s/license/nodeUsage', () => ({
  // The real one counts and writes in one locked transaction (nodeUsage.test.ts).
  withK8sNodeQuota: async (requested: any, write: (tx: unknown) => Promise<unknown>) => {
    const n = typeof requested === 'number' ? requested : await requested(quotaTx)
    const refused = await requireQuotaMock(n)
    return refused ? { ok: false, response: refused } : { ok: true, value: await write(quotaTx) }
  },
  clusterNodesOf: (...a: any[]) => clusterNodesMock(...a),
  refusalCode: async (r: Response) => { const b = await r.clone().json(); return b.code ?? b.error },
}))
import { _audience } from '@/lib/k8s/license/audience'
const seesFigures = vi.fn()
beforeEach(() => {
  checkConnectivityMock.mockReset().mockResolvedValue({ ok: true, value: { state: 'healthy', nodesReady: 5, nodesTotal: 5 } })
  requireQuotaMock.mockReset().mockResolvedValue(null)
  clusterNodesMock.mockReset().mockResolvedValue(3)
  nodeAccessMock.mockReset().mockResolvedValue({ reachable: true, allowed: true, subject: null })
  seesFigures.mockReset().mockResolvedValue(true)
  vi.spyOn(_audience, 'canSeeQuotaFigures').mockImplementation(() => seesFigures())
})
vi.mock('@/lib/audit', () => ({ audit: (...a: any[]) => auditMock(...a) }))
const removeRulesMock = vi.fn()
vi.mock('@/lib/k8s/infra/drsRules', () => ({ removeClusterRules: (...a: any[]) => removeRulesMock(...a) }))
const csiVolumesMock = vi.fn()
const cleanupMock = vi.fn()
const deleteAssignmentsMock = vi.fn(async (..._a: unknown[]) => {})
vi.mock('@/lib/k8s/projects/repository', () => ({ deleteClusterAssignments: (...a: any[]) => deleteAssignmentsMock(...a) }))
const relayRemovedMock = vi.fn()
vi.mock('@/lib/k8s/userAccess/hooks', () => ({ clusterClosed: async () => ({ checked: 0, failed: 0 }), relayClusterRemoved: (...a: any[]) => relayRemovedMock(...a) }))
vi.mock('@/lib/k8s/infra/cleanup', () => ({ clusterCsiVolumes: (...a: any[]) => csiVolumesMock(...a), cleanupClusterInfra: (...a: any[]) => cleanupMock(...a) }))
beforeEach(() => {
  removeRulesMock.mockReset().mockResolvedValue(undefined)
  csiVolumesMock.mockReset().mockResolvedValue([])
  cleanupMock.mockReset().mockResolvedValue({ items: [], commands: [] })
  relayRemovedMock.mockReset().mockResolvedValue(null)
})

const cred = { apiServerUrl: 'https://10.0.0.1:6443', insecureSkipTlsVerify: false, credentialType: 'token', credential: 't', contextName: 'ctx' }

beforeEach(() => {
  requireK8sProvisionMock.mockReset().mockResolvedValue(null)
  provisionTargetMock.mockReset().mockResolvedValue(null)
  destroyClusterNodesMock.mockReset().mockResolvedValue({ results: [{ vmid: 9001, nodeName: 'dev-cp-1', status: 'destroyed' }], allOk: true })
  destroyRunMock.mockReset().mockResolvedValue({ ok: true, value: { status: 'destroying' } })
  getNodeMappingMock.mockReset().mockResolvedValue([{ nodeName: 'dev-cp-1', connectionId: 'conn-a', vmid: 9001 }, { nodeName: 'dev-w-1', connectionId: 'conn-a', vmid: 9002 }])
  requireK8sPermissionMock.mockReset().mockResolvedValue(null)
  scopeMock.mockReset().mockImplementation(async () => {
    const denied = await requireK8sPermissionMock()
    return denied ? { response: denied } : { scope: { all: true } }
  })
  resolveStrictTenantMock.mockReset().mockResolvedValue({ ok: true, tenantId: 't1' })
  getWithCredMock.mockReset().mockResolvedValue({ row: { id: 'c1', name: 'dev', credentialVersion: 1 }, credential: cred })
  fetchHealthMock.mockReset().mockResolvedValue({ ok: true, value: { state: 'healthy', version: 'v1.30.0' } })
  auditMock.mockReset().mockResolvedValue('a1')
  deleteClusterMock.mockReset().mockResolvedValue(undefined)
  deleteClusterNodesMock.mockReset().mockResolvedValue(0)
})

const params = { id: 'c1' }

describe('GET [id]', () => {
  it('403 when gate denies', async () => {
    requireK8sPermissionMock.mockResolvedValue(new Response('no', { status: 403 }))
    const GET = (await import('./route')).GET
    const res = await callRoute(GET, { params })
    expect(res.status).toBe(403)
  })
  it('404 when not in tenant', async () => {
    getWithCredMock.mockResolvedValue(null)
    const GET = (await import('./route')).GET
    const res = await callRoute(GET, { params })
    expect(res.status).toBe(404)
  })
  it('returns cluster (no credential field)', async () => {
    const GET = (await import('./route')).GET
    const res = await callRoute(GET, { params })
    const json: any = await readJson(res)
    expect(json.cluster.name).toBe('dev')
    expect(JSON.stringify(json)).not.toContain('"credential"')
  })
  it('hands a project member the cluster\'s name and state only, with or without a live check', async () => {
    scopeMock.mockResolvedValue({ scope: { all: false, namespaces: new Set(['web']), projects: [{ id: 'p1', name: 'web' }] } })
    fetchHealthMock.mockResolvedValue({ ok: true, value: { state: 'healthy', version: 'v1.30.0', nodesReady: 2, nodesTotal: 3 } })
    const GET = (await import('./route')).GET
    expect(((await readJson(await callRoute(GET, { params }))) as any).cluster).toEqual({ id: 'c1', name: 'dev', member: true })
    const live: any = await readJson(await callRoute(GET, { params, searchParams: { refresh: '1' } }))
    expect(live.cluster.member).toBe(true)
    expect(live.health).toEqual({ state: 'healthy' })
  })
  it('?refresh=1 runs and persists health', async () => {
    const GET = (await import('./route')).GET
    const res = await callRoute(GET, { params, searchParams: { refresh: '1' } })
    const json: any = await readJson(res)
    expect(json.cluster.healthState ?? json.health.state).toBe('healthy')
    expect(persistHealthMock).toHaveBeenCalled()
  })
  it('?refresh=1 returns the post-persist cluster row, not the stale pre-persist snapshot', async () => {
    // Never-checked cluster: the row read before the probe is stale.
    getWithCredMock.mockResolvedValue({
      row: { id: 'c1', name: 'dev', credentialVersion: 1, healthState: 'unknown', lastHealthAt: null },
      credential: cred,
    })
    persistHealthMock.mockResolvedValue({
      id: 'c1', name: 'dev', credentialVersion: 1,
      healthState: 'healthy', version: 'v1.30.0',
      lastHealthAt: '2026-07-04T00:00:00.000Z',
      healthDetail: { nodesReady: 3, nodesTotal: 3 },
    })
    const GET = (await import('./route')).GET
    const res = await callRoute(GET, { params, searchParams: { refresh: '1' } })
    const json: any = await readJson(res)
    expect(json.cluster.healthState).toBe('healthy')
    expect(json.cluster.lastHealthAt).toBeTruthy()
    expect(json.health.state).toBe('healthy')
    expect(JSON.stringify(json)).not.toContain('credentialEnc')
  })
})

describe('PATCH [id] and the Proxmox connection of a cluster', () => {
  const imported = { row: { id: 'c1', name: 'dev', credentialVersion: 1, source: 'imported', proxmoxConnectionId: null }, credential: cred }
  const deployed = { row: { id: 'c1', name: 'dev', credentialVersion: 1, source: 'deployed', provisioningRunId: 'run-7', proxmoxConnectionId: 'conn-a' }, credential: cred }
  const patch = async (body: Record<string, unknown>) => callRoute((await import('./route')).PATCH, { params, body: body as any })

  it('links an imported cluster only to a connection of the tenant the caller may view', async () => {
    getWithCredMock.mockResolvedValue(imported)
    linkableMock.mockResolvedValue({ ok: true, id: 'conn-b' })
    expect((await patch({ proxmoxConnectionId: 'conn-b' })).status).toBe(200)
    expect(linkableMock).toHaveBeenCalledWith('t1', 'conn-b')
    expect(updateMetaMock).toHaveBeenCalledWith('t1', 'c1', { proxmoxConnectionId: 'conn-b' })

    updateMetaMock.mockClear()
    linkableMock.mockResolvedValue({ ok: false })
    const res = await patch({ proxmoxConnectionId: 'conn-of-another-tenant' })
    expect(res.status).toBe(400)
    expect(await readJson(res)).toEqual({ error: 'invalid_connection' })
    expect(updateMetaMock).not.toHaveBeenCalled()
  })

  it('never moves the connection of a deployed cluster: its VM rights are checked on it', async () => {
    getWithCredMock.mockResolvedValue(deployed)
    const res = await patch({ proxmoxConnectionId: 'conn-b', name: 'renamed' })
    expect(res.status).toBe(409)
    expect(await readJson(res)).toEqual({ error: 'deployed_connection' })
    expect(updateMetaMock).not.toHaveBeenCalled()
    expect(linkableMock).not.toHaveBeenCalled()
    // Its name still changes, and naming its own connection again changes nothing.
    expect((await patch({ name: 'renamed', proxmoxConnectionId: 'conn-a' })).status).toBe(200)
    expect(updateMetaMock).toHaveBeenCalledWith('t1', 'c1', { name: 'renamed' })
  })

  it('takes a name only as a short text', async () => {
    getWithCredMock.mockResolvedValue(imported)
    for (const name of ['', '   ', 42, { a: 1 }, 'x'.repeat(200)]) {
      updateMetaMock.mockClear()
      expect((await patch({ name })).status, JSON.stringify(name)).toBe(400)
      expect(updateMetaMock).not.toHaveBeenCalled()
    }
    expect((await patch({ name: '  prod  ' })).status).toBe(200)
    expect(updateMetaMock).toHaveBeenCalledWith('t1', 'c1', { name: 'prod' })
  })

  it('writes the refusal of a kubeconfig itself, so the audit row never holds the document', async () => {
    getWithCredMock.mockResolvedValue(imported)
    const res = await patch({ kubeconfig: 'apiVersion: v1\nkind: Config\nusers:\n- name: u\n  user: {token: secret-token-value, exec: {command: /bin/sh}}\n', context: 'ctx' })
    expect(res.status).toBe(400)
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'update', resourceId: 'c1', status: 'failure' }))
    expect(JSON.stringify(auditMock.mock.calls)).not.toContain('secret-token-value')
  })
})

describe('PATCH [id]', () => {
  it('403 when gate denies', async () => {
    requireK8sPermissionMock.mockResolvedValue(new Response('no', { status: 403 }))
    const PATCH = (await import('./route')).PATCH
    const res = await callRoute(PATCH, { params, body: { name: 'new-name' } })
    expect(res.status).toBe(403)
  })
  it('replacing credential bumps version + invalidates cache', async () => {
    const PATCH = (await import('./route')).PATCH
    const kc = `apiVersion: v1\nkind: Config\ncurrent-context: ctx\nclusters:\n- name: c1\n  cluster:\n    server: https://10.0.0.1:6443\ncontexts:\n- name: ctx\n  context: { cluster: c1, user: u1 }\nusers:\n- name: u1\n  user:\n    token: new`
    const res = await callRoute(PATCH, { params, body: { kubeconfig: kc, context: 'ctx' } })
    expect(res.status).toBe(200)
    expect(replaceCredMock).toHaveBeenCalled()
    expect(invalidateMock).toHaveBeenCalledWith('c1')
  })

  describe('rotating the credential of the same cluster (same API server) is never refused', () => {
    const kc = `apiVersion: v1\nkind: Config\ncurrent-context: ctx\nclusters:\n- name: c1\n  cluster:\n    server: https://10.0.0.1:6443/\ncontexts:\n- name: ctx\n  context: { cluster: c1, user: u1 }\nusers:\n- name: u1\n  user:\n    token: rotated`
    beforeEach(() => {
      getWithCredMock.mockResolvedValue({ row: { id: 'c1', name: 'dev', credentialVersion: 1, apiServerUrl: 'https://10.0.0.1:6443' }, credential: cred })
    })
    it('replaces without a quota check and stores the nodes the new credential reads', async () => {
      requireQuotaMock.mockImplementation(async () => Response.json({ error: 'K8S_NODE_QUOTA', licensed: 1, used: 9, requested: 9 }, { status: 403 }))
      const PATCH = (await import('./route')).PATCH
      const res = await callRoute(PATCH, { params, body: { kubeconfig: kc, context: 'ctx' } })
      expect(res.status).toBe(200)
      expect(requireQuotaMock).not.toHaveBeenCalled()
      expect(replaceCredMock).toHaveBeenCalledWith('t1', 'c1', expect.objectContaining({ credential: 'rotated' }), { nodes: { ready: 5, total: 5 } })
      expect(invalidateMock).toHaveBeenCalledWith('c1')
    })
    it('replaces even when the nodes cannot be read (a namespace-limited credential), keeping the last count', async () => {
      checkConnectivityMock.mockResolvedValue({ ok: false, error: 'auth_failed', value: { state: 'auth_failed' } })
      const PATCH = (await import('./route')).PATCH
      const res = await callRoute(PATCH, { params, body: { kubeconfig: kc, context: 'ctx' } })
      expect(res.status).toBe(200)
      expect(replaceCredMock).toHaveBeenCalledWith('t1', 'c1', expect.objectContaining({ credential: 'rotated' }), {})
    })
  })

  describe('the K8S add-on quota on a kubeconfig of another cluster', () => {
    const kc = `apiVersion: v1\nkind: Config\ncurrent-context: ctx\nclusters:\n- name: c1\n  cluster:\n    server: https://10.0.0.1:6443\ncontexts:\n- name: ctx\n  context: { cluster: c1, user: u1 }\nusers:\n- name: u1\n  user:\n    token: new`
    it('requests the nodes beyond those the cluster already counts, and replaces in the quota transaction', async () => {
      const PATCH = (await import('./route')).PATCH
      const res = await callRoute(PATCH, { params, body: { kubeconfig: kc, context: 'ctx' } })
      expect(res.status).toBe(200)
      expect(clusterNodesMock).toHaveBeenCalledWith(quotaTx, 'c1')
      expect(requireQuotaMock).toHaveBeenCalledWith(2)
      expect(replaceCredMock).toHaveBeenCalledWith('t1', 'c1', expect.objectContaining({ apiServerUrl: 'https://10.0.0.1:6443' }), { tx: quotaTx, nodes: { ready: 5, total: 5 } })
    })
    it('a kubeconfig pointing at another API server goes through the quota', async () => {
      getWithCredMock.mockResolvedValue({ row: { id: 'c1', name: 'dev', credentialVersion: 1, apiServerUrl: 'https://10.9.9.9:6443' }, credential: cred })
      const PATCH = (await import('./route')).PATCH
      expect((await callRoute(PATCH, { params, body: { kubeconfig: kc, context: 'ctx' } })).status).toBe(200)
      expect(requireQuotaMock).toHaveBeenCalledWith(2)
    })
    it('a smaller cluster requests nothing', async () => {
      checkConnectivityMock.mockResolvedValue({ ok: true, value: { state: 'healthy', nodesReady: 1, nodesTotal: 1 } })
      const PATCH = (await import('./route')).PATCH
      expect((await callRoute(PATCH, { params, body: { kubeconfig: kc, context: 'ctx' } })).status).toBe(200)
      expect(requireQuotaMock).toHaveBeenCalledWith(0)
    })
    it('refuses a kubeconfig whose nodes cannot be counted, and keeps the old one', async () => {
      checkConnectivityMock.mockResolvedValue({ ok: true, value: { state: 'unknown', version: 'v1.30.0' } })
      const PATCH = (await import('./route')).PATCH
      const res = await callRoute(PATCH, { params, body: { kubeconfig: kc, context: 'ctx' } })
      expect(res.status).toBe(422)
      expect(await readJson(res)).toEqual({ error: 'k8s_nodes_uncountable' })
      expect(replaceCredMock).not.toHaveBeenCalled()
      expect(invalidateMock).not.toHaveBeenCalled()
    })
    it('refuses a kubeconfig of another cluster that may not read the nodes, naming the identity to bind', async () => {
      checkConnectivityMock.mockResolvedValue({ ok: true, value: { state: 'unknown', version: 'v1.30.0' } })
      nodeAccessMock.mockResolvedValue({ reachable: true, allowed: false, subject: { kind: 'User', name: 'jane' } })
      const PATCH = (await import('./route')).PATCH
      const res = await callRoute(PATCH, { params, body: { kubeconfig: kc, context: 'ctx' } })
      expect(res.status).toBe(422)
      expect(await readJson(res)).toEqual({ error: 'k8s_nodes_forbidden', subject: { kind: 'User', name: 'jane' } })
      expect(replaceCredMock).not.toHaveBeenCalled()
    })
    it('refuses another cluster that does not answer, to retry once reachable', async () => {
      checkConnectivityMock.mockResolvedValue({ ok: false, error: 'unreachable', value: { state: 'unreachable' } })
      const PATCH = (await import('./route')).PATCH
      const res = await callRoute(PATCH, { params, body: { kubeconfig: kc, context: 'ctx' } })
      expect(res.status).toBe(503)
      expect(await readJson(res)).toEqual({ error: 'k8s_cluster_unreachable' })
    })
    it('refuses over the quota and keeps the old kubeconfig; a tenant caller gets no figures', async () => {
      requireQuotaMock.mockImplementation(async () => Response.json({ error: 'K8S_NODE_QUOTA', licensed: 4, used: 3, requested: 2 }, { status: 403 }))
      const PATCH = (await import('./route')).PATCH
      let res = await callRoute(PATCH, { params, body: { kubeconfig: kc, context: 'ctx' } })
      expect(res.status).toBe(403)
      expect(await readJson(res)).toEqual({ error: 'K8S_NODE_QUOTA', licensed: 4, used: 3, requested: 2 })
      seesFigures.mockResolvedValue(false)
      res = await callRoute(PATCH, { params, body: { kubeconfig: kc, context: 'ctx' } })
      expect(await readJson(res)).toEqual({ error: 'K8S_NODE_QUOTA' })
      expect(replaceCredMock).not.toHaveBeenCalled()
      expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'update', status: 'failure', details: { error: 'K8S_NODE_QUOTA' } }))
    })
  })
})

describe('DELETE [id]', () => {
  it('403 when gate denies', async () => {
    requireK8sPermissionMock.mockResolvedValue(new Response('no', { status: 403 }))
    const DELETE = (await import('./route')).DELETE
    const res = await callRoute(DELETE, { params })
    expect(res.status).toBe(403)
  })
  it('deletes + invalidates + audits', async () => {
    const DELETE = (await import('./route')).DELETE
    const res = await callRoute(DELETE, { params })
    expect(res.status).toBe(200)
    expect(deleteClusterMock).toHaveBeenCalledWith('t1', 'c1')
    // The assignments naming the cluster or its projects go with it.
    expect(deleteAssignmentsMock).toHaveBeenCalledWith('t1', 'c1')
    expect(invalidateMock).toHaveBeenCalledWith('c1')
    expect(auditMock).toHaveBeenCalled()
  })
  it('delete also cleans the node-mapping rows', async () => {
    const DELETE = (await import('./route')).DELETE
    const res = await callRoute(DELETE, { params })
    expect(res.status).toBe(200)
    expect(deleteClusterNodesMock).toHaveBeenCalledWith('c1')
    expect(deleteClusterMock).toHaveBeenCalledWith('t1', 'c1')
  })
})

describe('DELETE with the VMs of a deployed cluster', () => {
  const deployed = { row: { id: 'c1', name: 'dev', credentialVersion: 1, source: 'deployed', provisioningRunId: 'run-7' }, credential: cred }
  const del = async () => callRoute((await import('./route')).DELETE, { params, searchParams: { destroyNodes: 'true' } })

  it('checks vm.delete on the connection, destroys the VMs by cluster name, then tears down the run', async () => {
    getWithCredMock.mockResolvedValue(deployed)
    const res = await del()
    expect(res.status).toBe(200)
    expect(provisionTargetMock).toHaveBeenCalledTimes(1)
    expect(provisionTargetMock).toHaveBeenCalledWith('t1', 'conn-a', 'delete')
    expect(destroyClusterNodesMock).toHaveBeenCalledWith('t1', 'c1', 'dev')
    expect(destroyRunMock).toHaveBeenCalledWith('run-7')
    expect(deleteClusterMock).toHaveBeenCalledWith('t1', 'c1')
    expect(removeRulesMock).toHaveBeenCalledWith('c1')
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'success', details: { destroyedNodes: true, runTornDown: true } }))
  })

  it('refuses without vm.delete on the connection, and destroys nothing', async () => {
    getWithCredMock.mockResolvedValue(deployed)
    provisionTargetMock.mockResolvedValue(new Response('no', { status: 403 }))
    const res = await del()
    expect(res.status).toBe(403)
    expect(destroyClusterNodesMock).not.toHaveBeenCalled()
    expect(deleteClusterMock).not.toHaveBeenCalled()
  })

  it('keeps the cluster and the run when a VM could not be destroyed', async () => {
    getWithCredMock.mockResolvedValue(deployed)
    destroyClusterNodesMock.mockResolvedValue({ results: [{ vmid: 9002, nodeName: 'dev-w-1', status: 'error', error: 'vm 9002 is no longer node dev-w-1 of cluster dev' }], allOk: false })
    const res = await del()
    expect(res.status).toBe(409)
    expect(((await readJson(res)) as any).results[0].error).toContain('no longer node')
    expect(deleteClusterMock).not.toHaveBeenCalled()
    expect(destroyRunMock).not.toHaveBeenCalled()
  })

  it('removing it with its VMs kept detaches its run: the K8S node quota stops counting it', async () => {
    getWithCredMock.mockResolvedValue(deployed)
    detachRunMock.mockResolvedValue({ ok: true })
    const res = await callRoute((await import('./route')).DELETE, { params })
    expect(res.status).toBe(200)
    expect(destroyClusterNodesMock).not.toHaveBeenCalled()
    expect(destroyRunMock).not.toHaveBeenCalled()
    expect(detachRunMock).toHaveBeenCalledWith('run-7')
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'success', details: { destroyedNodes: false, runDetached: true } }))
  })

  it('a run the orchestrator could not detach is said in the audit; the cluster is removed all the same', async () => {
    getWithCredMock.mockResolvedValue(deployed)
    detachRunMock.mockResolvedValue({ ok: false, error: 'orchestrator down' })
    const res = await callRoute((await import('./route')).DELETE, { params })
    expect(res.status).toBe(200)
    expect(deleteClusterMock).toHaveBeenCalledWith('t1', 'c1')
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ details: { destroyedNodes: false, runDetached: false } }))
  })

  it('ignores the flag on an imported cluster: no VM and no run touched', async () => {
    const res = await del()
    expect(res.status).toBe(200)
    expect(requireK8sProvisionMock).not.toHaveBeenCalled()
    expect(destroyClusterNodesMock).not.toHaveBeenCalled()
    expect(destroyRunMock).not.toHaveBeenCalled()
    expect(detachRunMock).not.toHaveBeenCalled()
  })
})

describe('DELETE and the bricks\' Proxmox leftovers', () => {
  const deployed = { row: { id: 'c1', name: 'dev', credentialVersion: 1, source: 'deployed', provisioningRunId: 'run-7' }, credential: cred }
  const vol = { pv: 'p', namespace: 'shop', claim: 'db', size: '1Gi', region: 'r', zone: 'pve2', storage: 's', volume: 'vm-9999-p' }

  it('reads the CSI volumes before the VMs go, and deletes them only when asked', async () => {
    getWithCredMock.mockResolvedValue(deployed)
    csiVolumesMock.mockResolvedValue([vol])
    const res = await callRoute((await import('./route')).DELETE, { params, searchParams: { destroyNodes: 'true', deleteVolumes: 'true' } })
    expect(res.status).toBe(200)
    expect(cleanupMock).toHaveBeenCalledWith({ tenantId: 't1', clusterId: 'c1', destroyedVms: true, deleteVolumes: true, volumes: [vol] })
    expect(csiVolumesMock.mock.invocationCallOrder[0]).toBeLessThan(destroyClusterNodesMock.mock.invocationCallOrder.at(-1)!)
  })

  it('answers with what is left in Proxmox, and still deletes the cluster', async () => {
    getWithCredMock.mockResolvedValue(deployed)
    cleanupMock.mockResolvedValue({ items: ['user pxc-csi-dev@pve'], commands: ['pveum user delete pxc-csi-dev@pve'] })
    const res = await callRoute((await import('./route')).DELETE, { params, searchParams: { destroyNodes: 'true' } })
    expect(await readJson(res)).toEqual({ ok: true, leftovers: { items: ['user pxc-csi-dev@pve'], commands: ['pveum user delete pxc-csi-dev@pve'] } })
    expect(deleteClusterMock).toHaveBeenCalledWith('t1', 'c1')
    cleanupMock.mockRejectedValue(new Error('pve down'))
    expect(await readJson(await callRoute((await import('./route')).DELETE, { params, searchParams: { destroyNodes: 'true' } }))).toMatchObject({ ok: true, leftovers: { items: ['cleanup_failed'] } })
  })

  it('an unregistered cluster keeps running: no volume read, the identity kept', async () => {
    const res = await callRoute((await import('./route')).DELETE, { params })
    expect(res.status).toBe(200)
    // The reader is told the VMs stay, and reads nothing.
    expect(csiVolumesMock).toHaveBeenCalledWith(expect.anything(), expect.anything(), false)
    expect(cleanupMock).toHaveBeenCalledWith(expect.objectContaining({ destroyedVms: false }))
  })

  it('a cluster that keeps running loses the relay bindings; those it kept are answered with their command, apart from Proxmox\'s', async () => {
    const ok = await callRoute((await import('./route')).DELETE, { params })
    expect(relayRemovedMock).toHaveBeenCalledWith('t1', 'c1', true)
    expect(await readJson(ok)).toEqual({ ok: true })
    relayRemovedMock.mockResolvedValue({ items: ['relay_bindings'], commands: [], clusterCommands: ['kubectl delete x'] })
    const left = await callRoute((await import('./route')).DELETE, { params })
    expect(await readJson(left)).toEqual({ ok: true, leftovers: { items: ['relay_bindings'], commands: [], clusterCommands: ['kubectl delete x'] } })
    expect(deleteClusterMock).toHaveBeenCalledTimes(2)
  })

  it('a cluster whose VMs are destroyed: the relay is told the cluster does not keep running', async () => {
    getWithCredMock.mockResolvedValue(deployed)
    await callRoute((await import('./route')).DELETE, { params, searchParams: { destroyNodes: 'true' } })
    expect(relayRemovedMock).toHaveBeenCalledWith('t1', 'c1', false)
  })
})
