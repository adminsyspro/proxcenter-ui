import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const requireK8sProvisionMock = vi.fn()
const resolveStrictTenantMock = vi.fn()
const getProvisionRunMock = vi.fn()
const recoverProvisionRunMock = vi.fn()
const listClustersMock = vi.fn()
const createClusterMock = vi.fn()
const recordNodeMappingMock = vi.fn()
const listKubeconfigContextsMock = vi.fn()
const sanitizeKubeconfigMock = vi.fn()
const auditMock = vi.fn()
const getPrincipalMock = vi.fn()

// The API token guard is covered by routeGuard.test.ts and writeContract.test.ts.
vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/k8s/requireK8sProvision', () => ({ requireK8sProvision: (...a: any[]) => requireK8sProvisionMock(...a) }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: (...a: any[]) => resolveStrictTenantMock(...a) }))
vi.mock('@/lib/k8s/provisionOrchestrator', () => ({
  getProvisionRun: (...a: any[]) => getProvisionRunMock(...a),
  recoverProvisionRun: (...a: any[]) => recoverProvisionRunMock(...a),
}))
vi.mock('@/lib/k8s/repository', () => ({
  listClusters: (...a: any[]) => listClustersMock(...a),
  createClusterForRun: async (t: string, input: unknown, tx?: unknown) => {
    createTxs.push(tx)
    const existing = await existingForRunMock()
    return existing ? { id: existing, created: false } : { id: await createClusterMock(t, input), created: true }
  },
  recordNodeMapping: (...a: any[]) => recordNodeMappingMock(...a),
}))
vi.mock('@/lib/k8s/kubeconfig', () => ({
  listKubeconfigContexts: (...a: any[]) => listKubeconfigContextsMock(...a),
  sanitizeKubeconfig: (...a: any[]) => sanitizeKubeconfigMock(...a),
}))
vi.mock('@/lib/audit', () => ({ audit: (...a: any[]) => auditMock(...a) }))
vi.mock('@/lib/auth/principal', () => ({ getPrincipal: (...a: any[]) => getPrincipalMock(...a) }))
const installRunBricksMock = vi.fn()
vi.mock('@/lib/k8s/infra/runBricks', () => ({ installRunBricks: (...a: any[]) => installRunBricksMock(...a) }))
vi.mock('@/lib/k8s/infra/actor', () => ({ actorName: async () => 'a@b' }))
beforeEach(() => { installRunBricksMock.mockReset().mockResolvedValue({ started: [], failed: [] }) })
const requireQuotaMock = vi.fn()
const quotaTx = { fake: 'quota-tx' }
const createTxs: unknown[] = []
const runNodesMock = vi.fn()
const existingForRunMock = vi.fn()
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
beforeEach(() => {
  requireQuotaMock.mockReset().mockResolvedValue(null)
  runNodesMock.mockReset().mockResolvedValue(0)
  existingForRunMock.mockReset().mockResolvedValue(null)
  createTxs.length = 0
})
const syncRulesMock = vi.fn()
vi.mock('@/lib/k8s/infra/drsRules', async (orig) => ({ ...(await orig<any>()), syncClusterRulesQuietly: (...a: any[]) => syncRulesMock(...a) }))
beforeEach(() => { syncRulesMock.mockReset().mockResolvedValue(undefined) })

const completedRun = {
  run: { id: 'run-1', status: 'completed', phase: 'done', progress: 100, distro: 'talos', clusterName: 'demo', connectionId: 'conn-1' },
  outputs: {
    kubeconfig: 'kc-text',
    talosconfig: 'tc-text',
    nodes: [
      { name: 'cp-1', role: 'controlplane', vmid: 100, ip: '10.0.0.10' },
      { name: 'wk-1', role: 'worker', vmid: 101, ip: '10.0.0.11' },
    ],
  },
}

const sanitizedCred = {
  apiServerUrl: 'https://10.0.0.10:6443',
  insecureSkipTlsVerify: false,
  credentialType: 'token' as const,
  credential: 'tok',
  contextName: 'admin@demo',
}

beforeEach(() => {
  requireK8sProvisionMock.mockReset().mockResolvedValue(null)
  resolveStrictTenantMock.mockReset().mockResolvedValue({ ok: true, tenantId: 't1' })
  getProvisionRunMock.mockReset().mockResolvedValue({ ok: true, value: completedRun })
  recoverProvisionRunMock.mockReset()
  listClustersMock.mockReset().mockResolvedValue([])
  createClusterMock.mockReset().mockResolvedValue('new-cluster-id')
  recordNodeMappingMock.mockReset().mockResolvedValue(undefined)
  listKubeconfigContextsMock.mockReset().mockReturnValue({ ok: true, value: ['admin@demo'] })
  sanitizeKubeconfigMock.mockReset().mockReturnValue({ ok: true, value: sanitizedCred })
  auditMock.mockReset().mockResolvedValue('a1')
  getPrincipalMock.mockReset().mockResolvedValue({ ok: true, principal: { kind: 'session', userId: 'u1', tenantId: 't1', connectionIds: null } })
})

const body = { clusterName: 'demo', connectionId: 'conn-1' }


import { _audience } from '@/lib/k8s/license/audience'
// Provider side by default (the figures); a test turns the caller into a tenant.
const seesFigures = vi.fn()
beforeEach(() => { seesFigures.mockReset().mockResolvedValue(true); vi.spyOn(_audience, 'canSeeQuotaFigures').mockImplementation(() => seesFigures()) })

describe('POST /api/v1/k8s/clusters/provision/[runId]/register', () => {
  it('403 when the guard denies', async () => {
    requireK8sProvisionMock.mockResolvedValue(new Response('no', { status: 403 }))
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { params: { runId: 'run-1' }, body })
    expect(res.status).toBe(403)
    expect(getProvisionRunMock).not.toHaveBeenCalled()
  })

  it('403 when tenant invalid', async () => {
    resolveStrictTenantMock.mockResolvedValue({ ok: false, response: new Response('no', { status: 403 }) })
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { params: { runId: 'run-1' }, body })
    expect(res.status).toBe(403)
  })

  it('502 when the run carries no cluster name or connection', async () => {
    const POST = (await import('./route')).POST
    getProvisionRunMock.mockResolvedValue({ ok: true, value: { ...completedRun, run: { ...completedRun.run, clusterName: '' } } })
    expect((await callRoute(POST, { params: { runId: 'run-1' }, body })).status).toBe(502)
    getProvisionRunMock.mockResolvedValue({ ok: true, value: { ...completedRun, run: { ...completedRun.run, connectionId: undefined } } })
    expect((await callRoute(POST, { params: { runId: 'run-1' }, body })).status).toBe(502)
    expect(createClusterMock).not.toHaveBeenCalled()
  })

  it('registers under the name and connection of the run, whatever the browser sends', async () => {
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { params: { runId: 'run-1' }, body: { clusterName: 'other', connectionId: 'someone-elses-conn' } })
    expect(res.status).toBe(201)
    expect(createClusterMock).toHaveBeenCalledWith('t1', expect.objectContaining({ name: 'demo', proxmoxConnectionId: 'conn-1', provisioningRunId: 'run-1' }))
    expect(recordNodeMappingMock).toHaveBeenCalledWith('new-cluster-id', expect.arrayContaining([expect.objectContaining({ connectionId: 'conn-1' })]))
  })

  it('sets the DRS rules of a run spread over several hosts', async () => {
    const layout = {
      controlPlane: [{ name: 'cp-1', ip: '10.0.0.10', vmid: 100, pveNode: 'pve2' }, { name: 'cp-2', ip: '10.0.0.12', vmid: 102 }, { name: 'cp-3', ip: '10.0.0.13', vmid: 103, pveNode: 'pve3' }],
      workers: [], pveNode: 'pve1', gateway: '', subnetPrefix: 24, workerCores: 2, workerMemory: 2048, workerDisk: 10, changeable: true,
    }
    getProvisionRunMock.mockResolvedValue({ ok: true, value: { ...completedRun, run: { ...completedRun.run, layout } } })
    const POST = (await import('./route')).POST
    expect((await callRoute(POST, { params: { runId: 'run-1' } })).status).toBe(201)
    expect(syncRulesMock).toHaveBeenCalledWith({
      clusterId: 'new-cluster-id', clusterName: 'demo', connectionId: 'conn-1',
      controlPlane: [{ vmid: 100, pveNode: 'pve2' }, { vmid: 102, pveNode: 'pve1' }, { vmid: 103, pveNode: 'pve3' }], workers: [],
    })
  })

  it('starts the bricks ticked in the wizard on the server, and registers whatever happens to them', async () => {
    const POST = (await import('./route')).POST
    installRunBricksMock.mockResolvedValue({ started: ['metallb'], failed: ['csi'] })
    const res = await callRoute(POST, { params: { runId: 'run-1' } })
    expect(res.status).toBe(201)
    expect(installRunBricksMock).toHaveBeenCalledWith('t1', 'new-cluster-id', 'run-1', 'a@b')
    expect(await readJson(res)).toEqual({ clusterId: 'new-cluster-id', bricks: { started: ['metallb'], failed: ['csi'] } })
    installRunBricksMock.mockRejectedValue(new Error('boom'))
    createClusterMock.mockResolvedValue('second-id')
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    expect((await callRoute(POST, { params: { runId: 'run-1' } })).status).toBe(201)
    // The failure is written down, not swallowed.
    expect(log).toHaveBeenCalledWith(expect.stringContaining('second-id'), 'boom')
    log.mockRestore()
  })

  it('idempotent: the cluster already registered for the run short-circuits to 200', async () => {
    const POST = (await import('./route')).POST
    listClustersMock.mockResolvedValue([{ id: 'by-run', name: 'renamed', provisioningRunId: 'run-1' }])
    const res = await callRoute(POST, { params: { runId: 'run-1' }, body })
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ clusterId: 'by-run', alreadyRegistered: true })
    expect(createClusterMock).not.toHaveBeenCalled()
  })

  it('409 when another cluster already holds the name: never handed out as this run\'s cluster', async () => {
    const POST = (await import('./route')).POST
    listClustersMock.mockResolvedValue([{ id: 'imported-id', name: 'demo', provisioningRunId: null }])
    const res = await callRoute(POST, { params: { runId: 'run-1' }, body })
    expect(res.status).toBe(409)
    expect(await readJson(res)).toEqual({ error: 'cluster_name_taken' })
    expect(createClusterMock).not.toHaveBeenCalled()
  })

  it('409 when the run is not completed', async () => {
    getProvisionRunMock.mockResolvedValue({ ok: true, value: { run: { id: 'run-1', status: 'running', phase: 'p', progress: 40, clusterName: 'demo', connectionId: 'conn-1' } } })
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { params: { runId: 'run-1' }, body })
    expect(res.status).toBe(409)
    expect(createClusterMock).not.toHaveBeenCalled()
  })

  it('409 when the run is completed but outputs are missing', async () => {
    getProvisionRunMock.mockResolvedValue({ ok: true, value: { run: { id: 'run-1', status: 'completed', phase: 'done', progress: 100, clusterName: 'demo', connectionId: 'conn-1' } } })
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { params: { runId: 'run-1' }, body })
    expect(res.status).toBe(409)
  })

  it('maps a getProvisionRun failure via orchestratorStatus (e.g. "Orchestrator 404")', async () => {
    getProvisionRunMock.mockResolvedValue({ ok: false, error: 'Orchestrator 404: run not found' })
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { params: { runId: 'missing' }, body })
    expect(res.status).toBe(404)
  })

  it('reads the kubeconfig again when the orchestrator no longer holds it (restarted)', async () => {
    getProvisionRunMock.mockResolvedValue({ ok: true, value: { ...completedRun, outputs: { ...completedRun.outputs, kubeconfig: '' } } })
    recoverProvisionRunMock.mockResolvedValue({ ok: true, value: completedRun })
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { params: { runId: 'run-1' }, body })
    expect(res.status).toBe(201)
    expect(recoverProvisionRunMock).toHaveBeenCalledWith('run-1')
    expect(listKubeconfigContextsMock).toHaveBeenCalledWith(completedRun.outputs.kubeconfig)
  })

  it('424 secrets_unavailable when the kubeconfig cannot be read again, and audits it', async () => {
    getProvisionRunMock.mockResolvedValue({ ok: true, value: { ...completedRun, outputs: { ...completedRun.outputs, kubeconfig: '' } } })
    recoverProvisionRunMock.mockResolvedValue({ ok: false, error: 'Orchestrator 424: {"error":"x","code":"secrets_unavailable"}' })
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { params: { runId: 'run-1' }, body })
    expect(res.status).toBe(424)
    expect(await readJson(res)).toEqual({ error: 'secrets_unavailable' })
    expect(createClusterMock).not.toHaveBeenCalled()
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'failure', details: { error: 'secrets_unavailable' } }))

    recoverProvisionRunMock.mockResolvedValue({ ok: true, value: { ...completedRun, outputs: { ...completedRun.outputs, kubeconfig: '' } } })
    expect((await callRoute(POST, { params: { runId: 'run-1' }, body })).status).toBe(424)
  })

  it('does not read the kubeconfig again when the orchestrator holds it', async () => {
    const POST = (await import('./route')).POST
    await callRoute(POST, { params: { runId: 'run-1' }, body })
    expect(recoverProvisionRunMock).not.toHaveBeenCalled()
  })

  it('400 when the kubeconfig has no contexts', async () => {
    listKubeconfigContextsMock.mockReturnValue({ ok: false, error: 'no contexts' })
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { params: { runId: 'run-1' }, body })
    expect(res.status).toBe(400)
    expect(createClusterMock).not.toHaveBeenCalled()
  })

  it('400 + audit failure when sanitizeKubeconfig rejects', async () => {
    sanitizeKubeconfigMock.mockReturnValue({ ok: false, error: 'rejected', rejections: ['bad field'] })
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { params: { runId: 'run-1' }, body })
    expect(res.status).toBe(400)
    expect(await readJson(res)).toEqual({ error: 'rejected', rejections: ['bad field'] })
    expect(createClusterMock).not.toHaveBeenCalled()
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'failure', category: 'k8s' }))
  })

  it('success: creates the cluster with the sanitized credential, records the node mapping, audits, returns 201', async () => {
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { params: { runId: 'run-1' }, body })

    expect(listKubeconfigContextsMock).toHaveBeenCalledWith('kc-text')
    expect(sanitizeKubeconfigMock).toHaveBeenCalledWith('kc-text', 'admin@demo')
    expect(createClusterMock).toHaveBeenCalledWith('t1', expect.objectContaining({
      name: 'demo',
      distro: 'talos',
      source: 'deployed',
      cred: sanitizedCred,
      proxmoxConnectionId: 'conn-1',
      createdBy: 'u1',
    }))
    expect(recordNodeMappingMock).toHaveBeenCalledWith('new-cluster-id', [
      { name: 'cp-1', vmid: 100, connectionId: 'conn-1' },
      { name: 'wk-1', vmid: 101, connectionId: 'conn-1' },
    ])
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({
      action: 'create', category: 'k8s', resourceId: 'new-cluster-id', resourceName: 'demo', status: 'success',
    }))
    expect(res.status).toBe(201)
    expect(await readJson(res)).toEqual({ clusterId: 'new-cluster-id' })
  })

  it('success with no session: createdBy is null (does not block registration)', async () => {
    getPrincipalMock.mockResolvedValue({ ok: true })
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { params: { runId: 'run-1' }, body })
    expect(res.status).toBe(201)
    expect(createClusterMock).toHaveBeenCalledWith('t1', expect.objectContaining({ createdBy: null }))
  })

  it('an API token registers the cluster in the name of the account whose rights bound it', async () => {
    getPrincipalMock.mockResolvedValue({ ok: true, principal: { kind: 'token', tenantId: 't1', tokenId: 'tok', creatorUserId: 'sa-user', connectionIds: null } })
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { params: { runId: 'run-1' }, body })
    expect(res.status).toBe(201)
    expect(createClusterMock).toHaveBeenCalledWith('t1', expect.objectContaining({ createdBy: 'sa-user' }))
  })

  it('k3s run: registers the cluster with distro k3s (no talosconfig in outputs)', async () => {
    getProvisionRunMock.mockResolvedValue({
      ok: true,
      value: {
        run: { id: 'run-1', status: 'completed', phase: 'done', progress: 100, distro: 'k3s', clusterName: 'demo', connectionId: 'conn-1' },
        outputs: {
          kubeconfig: 'kc-text',
          nodes: [{ name: 'demo-cp-1', role: 'controlplane', vmid: 100, ip: '10.0.0.10' }],
        },
      },
    })
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { params: { runId: 'run-1' }, body })
    expect(res.status).toBe(201)
    expect(createClusterMock).toHaveBeenCalledWith('t1', expect.objectContaining({ distro: 'k3s' }))
  })

  it('422 when the run status has no distro (never silently registers as talos)', async () => {
    getProvisionRunMock.mockResolvedValue({
      ok: true,
      value: {
        run: { id: 'run-1', status: 'completed', phase: 'done', progress: 100, clusterName: 'demo', connectionId: 'conn-1' },
        outputs: completedRun.outputs,
      },
    })
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { params: { runId: 'run-1' }, body })
    expect(res.status).toBe(422)
    expect(createClusterMock).not.toHaveBeenCalled()
  })

  it('rke2 run: registers the cluster with distro rke2 (not 422)', async () => {
    getProvisionRunMock.mockResolvedValue({
      ok: true,
      value: {
        run: { id: 'run-1', status: 'completed', phase: 'done', progress: 100, distro: 'rke2', clusterName: 'demo', connectionId: 'conn-1' },
        outputs: {
          kubeconfig: 'kc-text',
          nodes: [{ name: 'demo-cp-1', role: 'controlplane', vmid: 100, ip: '10.0.0.10' }],
        },
      },
    })
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { params: { runId: 'run-1' }, body })
    expect(res.status).toBe(201)
    expect(createClusterMock).toHaveBeenCalledWith('t1', expect.objectContaining({ distro: 'rke2', source: 'deployed' }))
  })

  it('kubeadm run: registers the cluster with distro kubeadm (not 422)', async () => {
    getProvisionRunMock.mockResolvedValue({
      ok: true,
      value: {
        run: { id: 'run-1', status: 'completed', phase: 'done', progress: 100, distro: 'kubeadm', clusterName: 'demo', connectionId: 'conn-1' },
        outputs: {
          kubeconfig: 'kc-text',
          nodes: [{ name: 'demo-cp-1', role: 'controlplane', vmid: 100, ip: '10.0.0.10' }],
        },
      },
    })
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { params: { runId: 'run-1' }, body })
    expect(res.status).toBe(201)
    expect(createClusterMock).toHaveBeenCalledWith('t1', expect.objectContaining({ distro: 'kubeadm', source: 'deployed' }))
  })

  it('422 when the run status carries an unknown distro', async () => {
    getProvisionRunMock.mockResolvedValue({
      ok: true,
      value: {
        run: { id: 'run-1', status: 'completed', phase: 'done', progress: 100, distro: 'microk8s', clusterName: 'demo', connectionId: 'conn-1' },
        outputs: completedRun.outputs,
      },
    })
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { params: { runId: 'run-1' }, body })
    expect(res.status).toBe(422)
    expect(createClusterMock).not.toHaveBeenCalled()
  })

  it('recordNodeMapping uses the clusterId returned by createCluster, never a client-supplied id', async () => {
    createClusterMock.mockResolvedValue('server-assigned-id')
    const POST = (await import('./route')).POST
    await callRoute(POST, { params: { runId: 'run-1' }, body: { ...body, clusterId: 'client-supplied-evil-id' } })
    expect(recordNodeMappingMock).toHaveBeenCalledWith('server-assigned-id', expect.anything())
  })

  it('requests only the nodes beyond those the run already counts, and registers in the quota transaction', async () => {
    const POST = (await import('./route')).POST
    runNodesMock.mockResolvedValue(2)
    expect((await callRoute(POST, { params: { runId: 'run-1' } })).status).toBe(201)
    expect(runNodesMock).toHaveBeenCalledWith(quotaTx, 'run-1')
    expect(requireQuotaMock).toHaveBeenLastCalledWith(0)
    expect(createTxs).toEqual([quotaTx])
    runNodesMock.mockResolvedValue(1)
    await callRoute(POST, { params: { runId: 'run-1' } })
    expect(requireQuotaMock).toHaveBeenLastCalledWith(1)
  })
  it('requests every node read when the run cannot be read', async () => {
    const POST = (await import('./route')).POST
    expect((await callRoute(POST, { params: { runId: 'run-1' } })).status).toBe(201)
    expect(requireQuotaMock).toHaveBeenCalledWith(2)
  })
  it('refuses the registration over the quota, with the contract body, and registers nothing', async () => {
    requireQuotaMock.mockResolvedValue(Response.json({ error: 'K8S_NODE_QUOTA', licensed: 5, used: 4, requested: 2 }, { status: 403 }))
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { params: { runId: 'run-1' } })
    expect(res.status).toBe(403)
    expect(await readJson(res)).toEqual({ error: 'K8S_NODE_QUOTA', licensed: 5, used: 4, requested: 2 })
    expect(createClusterMock).not.toHaveBeenCalled()
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'failure', details: { error: 'K8S_NODE_QUOTA' } }))
  })
  it('strips the figures of a quota refusal for a tenant caller', async () => {
    seesFigures.mockResolvedValue(false)
    requireQuotaMock.mockResolvedValue(Response.json({ error: 'K8S_NODE_QUOTA', licensed: 5, used: 4, requested: 2 }, { status: 403 }))
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { params: { runId: 'run-1' } })
    expect(res.status).toBe(403)
    expect(await readJson(res)).toEqual({ error: 'K8S_NODE_QUOTA' })
  })
  it('refuses a run whose nodes cannot be counted', async () => {
    getProvisionRunMock.mockResolvedValue({ ok: true, value: { ...completedRun, outputs: { ...completedRun.outputs, nodes: [] } } })
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { params: { runId: 'run-1' } })
    expect(res.status).toBe(422)
    expect(await readJson(res)).toEqual({ error: 'k8s_run_nodes_unknown' })
    expect(createClusterMock).not.toHaveBeenCalled()
  })
  it('a registration that finds, under the lock, the cluster a concurrent one made answers it as already registered', async () => {
    existingForRunMock.mockResolvedValue('c-concurrent')
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { params: { runId: 'run-1' } })
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ clusterId: 'c-concurrent', alreadyRegistered: true })
    expect(createClusterMock).not.toHaveBeenCalled()
    expect(recordNodeMappingMock).not.toHaveBeenCalled()
  })
  it('a run already registered answers 200 without a quota check', async () => {
    listClustersMock.mockResolvedValue([{ id: 'c-existing', name: 'demo', provisioningRunId: 'run-1' }])
    const POST = (await import('./route')).POST
    expect((await callRoute(POST, { params: { runId: 'run-1' } })).status).toBe(200)
    expect(requireQuotaMock).not.toHaveBeenCalled()
  })
})
