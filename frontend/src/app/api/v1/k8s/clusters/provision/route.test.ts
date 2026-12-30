import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const requireK8sProvisionMock = vi.fn()
const resolveStrictTenantMock = vi.fn()
const startProvisionMock = vi.fn()
const auditMock = vi.fn()

// The API token guard is covered by routeGuard.test.ts and writeContract.test.ts.
vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/k8s/requireK8sProvision', () => ({ requireK8sProvision: (...a: any[]) => requireK8sProvisionMock(...a) }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: (...a: any[]) => resolveStrictTenantMock(...a) }))
vi.mock('@/lib/k8s/provisionOrchestrator', () => ({ startProvision: (...a: any[]) => startProvisionMock(...a) }))
vi.mock('@/lib/audit', () => ({ audit: (...a: any[]) => auditMock(...a) }))
const provisionTargetMock = vi.fn()
const listClustersMock = vi.fn()
vi.mock('@/lib/k8s/repository', () => ({ listClusters: (...a: any[]) => listClustersMock(...a) }))
vi.mock('@/lib/k8s/provisionAccess', () => ({ requireProvisionTarget: (...a: any[]) => provisionTargetMock(...a) }))
const snippetCheckMock = vi.fn()
vi.mock('@/lib/k8s/provision/snippetStorage', () => ({ checkSnippetStorage: (...a: any[]) => snippetCheckMock(...a) }))
const takenVmidsMock = vi.fn()
vi.mock('@/lib/k8s/provision/vmidCheck', () => ({ takenVmids: (...a: any[]) => takenVmidsMock(...a) }))
const recordBricksMock = vi.fn()
vi.mock('@/lib/k8s/infra/repo', () => ({ recordRunBricks: (...a: any[]) => recordBricksMock(...a) }))
vi.mock('@/lib/k8s/infra/actor', () => ({ actorName: async () => 'a@b' }))
const permMock = vi.fn()
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { CONNECTION_MANAGE: 'connection.manage' }, checkPermission: (...a: any[]) => permMock(...a) }))

const validBody = {
  clusterName: 'demo',
  connectionId: 'conn-1',
  distro: 'talos',
  pveNode: 'pve1',
  imageDatastore: 'local',
  vmDatastore: 'local-lvm',
  bridge: 'vmbr0',
  vlan: 0,
  subnetPrefix: 24,
  gateway: '10.0.0.1',
  dns: ['1.1.1.1'],
  talosVersion: 'v1.13.5',
  kubernetesVersion: '1.36.2',
  schematicId: 'schema-1',
  controlPlane: [{ name: 'cp-1', ip: '10.0.0.10', vmid: 100 }],
  workers: [],
  cpCores: 2,
  cpMemory: 4096,
  cpDisk: 20,
  workerCores: 2,
  workerMemory: 4096,
  workerDisk: 40,
}

beforeEach(() => {
  permMock.mockReset().mockResolvedValue(null)
  listClustersMock.mockReset().mockResolvedValue([{ id: 'x', name: 'other' }])
  provisionTargetMock.mockReset().mockResolvedValue(null)
  requireK8sProvisionMock.mockReset().mockResolvedValue(null)
  resolveStrictTenantMock.mockReset().mockResolvedValue({ ok: true, tenantId: 't1' })
  startProvisionMock.mockReset().mockResolvedValue({ ok: true, value: { runId: 'run-1', status: 'queued' } })
  auditMock.mockReset().mockResolvedValue('a1')
  snippetCheckMock.mockReset().mockResolvedValue('ok')
  takenVmidsMock.mockReset().mockResolvedValue([])
})


import { _audience } from '@/lib/k8s/license/audience'
// Provider side by default (the figures); a test turns the caller into a tenant.
const seesFigures = vi.fn()
beforeEach(() => { seesFigures.mockReset().mockResolvedValue(true); vi.spyOn(_audience, 'canSeeQuotaFigures').mockImplementation(() => seesFigures()) })

describe('POST /api/v1/k8s/clusters/provision', () => {
  it('403 when the enterprise/permission guard denies (before checking tenant or calling startProvision)', async () => {
    requireK8sProvisionMock.mockResolvedValue(new Response('no', { status: 403 }))
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { body: validBody })
    expect(res.status).toBe(403)
    expect(resolveStrictTenantMock).not.toHaveBeenCalled()
    expect(startProvisionMock).not.toHaveBeenCalled()
  })

  it('403 when tenant invalid', async () => {
    resolveStrictTenantMock.mockResolvedValue({ ok: false, response: new Response('no', { status: 403 }) })
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { body: validBody })
    expect(res.status).toBe(403)
    expect(startProvisionMock).not.toHaveBeenCalled()
  })

  it('400 when required fields are missing (clusterName)', async () => {
    const POST = (await import('./route')).POST
    const { clusterName, ...rest } = validBody
    const res = await callRoute(POST, { body: rest })
    expect(res.status).toBe(400)
    expect(startProvisionMock).not.toHaveBeenCalled()
  })

  it('400 when connectionId is missing', async () => {
    const POST = (await import('./route')).POST
    const { connectionId, ...rest } = validBody
    const res = await callRoute(POST, { body: rest })
    expect(res.status).toBe(400)
  })

  it('400 when controlPlane is empty', async () => {
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { body: { ...validBody, controlPlane: [] } })
    expect(res.status).toBe(400)
  })

  it('valid body -> calls startProvision, returns 202 {runId,status}, audits success', async () => {
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { body: validBody })
    expect(res.status).toBe(202)
    expect(await readJson(res)).toEqual({ runId: 'run-1', status: 'queued' })
    expect(startProvisionMock).toHaveBeenCalledTimes(1)
    expect(startProvisionMock.mock.calls[0][0]).toEqual(validBody)
    expect(typeof startProvisionMock.mock.calls[0][1]).toBe('string')
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({
      action: 'provision', category: 'k8s', resourceName: 'demo', status: 'success',
    }))
  })

  it('refuses a VMID another guest of the cluster holds, before any VM is created', async () => {
    takenVmidsMock.mockResolvedValue([101])
    const POST = (await import('./route')).POST
    const body = { ...validBody, workers: [{ name: 'w-1', ip: '10.0.0.11', vmid: 101 }] }
    const res = await callRoute(POST, { body })
    expect(res.status).toBe(409)
    expect(await readJson(res)).toEqual({ error: 'vmid_taken', vmids: [101] })
    expect(takenVmidsMock).toHaveBeenCalledWith('conn-1', [100, 101])
    expect(startProvisionMock).not.toHaveBeenCalled()
  })

  it('deploys when Proxmox cannot say which VMIDs are taken', async () => {
    takenVmidsMock.mockResolvedValue(null)
    const POST = (await import('./route')).POST
    expect((await callRoute(POST, { body: validBody })).status).toBe(202)
  })

  it('uses the X-Idempotency-Key header when supplied instead of generating one', async () => {
    const POST = (await import('./route')).POST
    await callRoute(POST, { body: validBody, headers: { 'X-Idempotency-Key': 'client-key-1' } })
    expect(startProvisionMock).toHaveBeenCalledWith(validBody, 'client-key-1')
  })

  it('generates a distinct idempotency key per call when the header is absent', async () => {
    const POST = (await import('./route')).POST
    await callRoute(POST, { body: validBody })
    await callRoute(POST, { body: validBody })
    const k1 = startProvisionMock.mock.calls[0][1]
    const k2 = startProvisionMock.mock.calls[1][1]
    expect(k1).not.toBe(k2)
  })

  it('maps an "Orchestrator 409" failure to 409 and audits failure', async () => {
    startProvisionMock.mockResolvedValue({ ok: false, error: 'Orchestrator 409: cluster name already active' })
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { body: validBody })
    expect(res.status).toBe(409)
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'failure' }))
  })

  it('checks the caller may create VMs on the target connection before anything reaches the orchestrator', async () => {
    provisionTargetMock.mockResolvedValue(new Response(JSON.stringify({ error: 'connection_not_found' }), { status: 404 }))
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { body: validBody })
    expect(res.status).toBe(404)
    expect(provisionTargetMock).toHaveBeenCalledWith('t1', validBody.connectionId, 'create')
    expect(startProvisionMock).not.toHaveBeenCalled()
  })

  it('answers a refusal with the code the UI translates, not the orchestrator text', async () => {
    startProvisionMock.mockResolvedValue({ ok: false, error: 'Orchestrator 409: {"error":"another kubernetes deployment is in progress on this proxmox connection","code":"connection_busy"}' })
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { body: validBody })
    expect(res.status).toBe(409)
    expect(await readJson(res)).toEqual({ error: 'connection_busy' })
  })

  it('passes the K8S node quota refusal of the orchestrator on, with its figures', async () => {
    startProvisionMock.mockResolvedValue({ ok: false, error: 'Orchestrator 403: {"error":"K8S_NODE_QUOTA","licensed":10,"used":8,"requested":3}' })
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { body: validBody })
    expect(res.status).toBe(403)
    expect(await readJson(res)).toEqual({ error: 'K8S_NODE_QUOTA', licensed: 10, used: 8, requested: 3 })
  })

  it('passes the K8S node quota refusal on without its figures to a tenant caller', async () => {
    seesFigures.mockResolvedValue(false)
    startProvisionMock.mockResolvedValue({ ok: false, error: 'Orchestrator 403: {"error":"K8S_NODE_QUOTA","licensed":10,"used":8,"requested":3}' })
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { body: validBody })
    expect(res.status).toBe(403)
    expect(await readJson(res)).toEqual({ error: 'K8S_NODE_QUOTA' })
  })

  it('passes on the 503 of a node count the orchestrator cannot read', async () => {
    startProvisionMock.mockResolvedValue({ ok: false, error: 'Orchestrator 503: {"error":"the Kubernetes nodes in use cannot be counted","code":"k8s_node_count_unavailable"}' })
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { body: validBody })
    expect(res.status).toBe(503)
    expect(await readJson(res)).toEqual({ error: 'k8s_node_count_unavailable' })
  })

  it('passes on the sentence of a validation refusal and the 422 of a missing SSH access', async () => {
    startProvisionMock.mockResolvedValue({ ok: false, error: 'Orchestrator 400: {"error":"invalid provision request: pod cidr 10.42.0.0/16 overlaps the node network 10.42.0.0/24","code":"invalid_request"}' })
    const POST = (await import('./route')).POST
    let res = await callRoute(POST, { body: validBody })
    expect(res.status).toBe(400)
    expect(await readJson(res)).toEqual({ error: 'invalid_request', message: 'invalid provision request: pod cidr 10.42.0.0/16 overlaps the node network 10.42.0.0/24' })

    startProvisionMock.mockResolvedValue({ ok: false, error: 'Orchestrator 422: {"error":"ssh access ...","code":"ssh_access_required"}' })
    res = await callRoute(POST, { body: validBody })
    expect(res.status).toBe(422)
    expect(await readJson(res)).toEqual({ error: 'ssh_access_required' })
  })

  it('never passes on the text of an orchestrator fault', async () => {
    startProvisionMock.mockResolvedValue({ ok: false, error: 'Orchestrator 500: {"error":"pq: password authentication failed"}' })
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { body: validBody })
    expect(res.status).toBe(502)
    expect(await readJson(res)).toEqual({ error: 'unavailable' })
  })

  it('maps an "Orchestrator 400" failure to 400', async () => {
    startProvisionMock.mockResolvedValue({ ok: false, error: 'Orchestrator 400: bad request' })
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { body: validBody })
    expect(res.status).toBe(400)
  })

  it('maps an unrecognized orchestrator failure to 502', async () => {
    startProvisionMock.mockResolvedValue({ ok: false, error: 'Orchestrator unavailable' })
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { body: validBody })
    expect(res.status).toBe(502)
  })

  it('400 when distro is missing', async () => {
    const POST = (await import('./route')).POST
    const { distro, ...rest } = validBody as any
    const res = await callRoute(POST, { body: rest })
    expect(res.status).toBe(400)
    expect(startProvisionMock).not.toHaveBeenCalled()
  })

  it.each(['nonsense', 'Talos', ''])('400 when distro is %j (not provisionable)', async bad => {
    const POST = (await import('./route')).POST
    const res = await callRoute(POST, { body: { ...validBody, distro: bad } })
    expect(res.status).toBe(400)
    expect(startProvisionMock).not.toHaveBeenCalled()
  })

  it('202 for a k3s body: proxies it to startProvision unchanged', async () => {
    const POST = (await import('./route')).POST
    const k3sBody = {
      ...validBody,
      distro: 'k3s',
      talosVersion: undefined,
      kubernetesVersion: undefined,
      schematicId: undefined,
      k3sVersion: 'v1.36.2+k3s1',
      osImageUrl: 'https://cloud-images.ubuntu.com/releases/noble/release/ubuntu-24.04-server-cloudimg-amd64.img',
      osImageChecksum: '5fa5b05e5ec239858c4531485d6023b0896448c2df7c63b34f8dae6ea6051a44',
      snippetDatastore: 'local',
    }
    const res = await callRoute(POST, { body: k3sBody })
    expect(res.status).toBe(202)
    expect(startProvisionMock.mock.calls[0][0]).toMatchObject({ distro: 'k3s', snippetDatastore: 'local' })
  })

  it('202 for an rke2 body: proxies it to startProvision unchanged', async () => {
    const POST = (await import('./route')).POST
    const rke2Body = {
      ...validBody,
      distro: 'rke2',
      talosVersion: undefined,
      kubernetesVersion: undefined,
      schematicId: undefined,
      rke2Version: 'v1.35.6+rke2r1',
      osImageUrl: 'https://cloud-images.ubuntu.com/releases/noble/release/ubuntu-24.04-server-cloudimg-amd64.img',
      osImageChecksum: '5fa5b05e5ec239858c4531485d6023b0896448c2df7c63b34f8dae6ea6051a44',
      snippetDatastore: 'local',
    }
    const res = await callRoute(POST, { body: rke2Body })
    expect(res.status).toBe(202)
    expect(startProvisionMock.mock.calls[0][0]).toMatchObject({ distro: 'rke2', snippetDatastore: 'local' })
  })

  it('202 for a kubeadm body: proxies it to startProvision unchanged', async () => {
    const POST = (await import('./route')).POST
    const kubeadmBody = {
      ...validBody,
      distro: 'kubeadm',
      talosVersion: undefined,
      kubernetesVersion: undefined,
      schematicId: undefined,
      kubeadmVersion: '1.34.9',
      cni: 'calico',
      controlPlaneVip: '10.17.17.108',
      podCIDR: '10.244.0.0/16',
      osImageUrl: 'https://cloud-images.ubuntu.com/releases/noble/release/ubuntu-24.04-server-cloudimg-amd64.img',
      osImageChecksum: '5fa5b05e5ec239858c4531485d6023b0896448c2df7c63b34f8dae6ea6051a44',
      snippetDatastore: 'local',
    }
    const res = await callRoute(POST, { body: kubeadmBody })
    expect(res.status).toBe(202)
    expect(startProvisionMock.mock.calls[0][0]).toMatchObject({ distro: 'kubeadm', controlPlaneVip: '10.17.17.108', snippetDatastore: 'local' })
  })

  it('409 when a cluster of the tenant already holds the name, before anything is deployed', async () => {
    listClustersMock.mockResolvedValue([{ id: 'x', name: validBody.clusterName }])
    const res = await callRoute((await import('./route')).POST, { body: validBody })
    expect(res.status).toBe(409)
    expect(await readJson(res)).toEqual({ error: 'cluster_name_taken' })
    expect(startProvisionMock).not.toHaveBeenCalled()
  })

  it('refuses a shared snippet storage before anything is built: the join tokens would be readable from it', async () => {
    const k3s = { ...validBody, distro: 'k3s', snippetDatastore: 'nfs-shared', k3sVersion: 'v1.37.2+k3s1' }
    snippetCheckMock.mockResolvedValue('shared')
    const POST = (await import('./route')).POST
    const res = await callRoute(POST as any, { method: 'POST', body: k3s })
    expect(res.status).toBe(400)
    expect(await readJson(res)).toEqual({ error: 'snippet_storage_shared' })
    expect(snippetCheckMock).toHaveBeenCalledWith('conn-1', 'pve1', 'nfs-shared')
    expect(startProvisionMock).not.toHaveBeenCalled()
    snippetCheckMock.mockResolvedValue('missing')
    expect(await readJson(await callRoute(POST as any, { method: 'POST', body: k3s }))).toEqual({ error: 'snippet_storage_missing' })
  })

  it('checks the snippet storage on every host the nodes use, and names none twice', async () => {
    snippetCheckMock.mockReset().mockResolvedValue('ok')
    const k3s = {
      ...validBody, distro: 'k3s', snippetDatastore: 'local', k3sVersion: 'v1.37.2+k3s1',
      controlPlane: [{ name: 'c-1', ip: '10.0.0.10', vmid: 100, pveNode: 'pve2' }],
      workers: [{ name: 'w-1', ip: '10.0.0.11', vmid: 101, pveNode: 'pve3' }, { name: 'w-2', ip: '10.0.0.12', vmid: 102 }],
    }
    const POST = (await import('./route')).POST
    expect((await callRoute(POST as any, { method: 'POST', body: k3s })).status).toBe(202)
    expect(snippetCheckMock.mock.calls.map(c => c[1]).sort()).toEqual(['pve1', 'pve2', 'pve3'])
    snippetCheckMock.mockReset().mockImplementation(async (_c: string, node: string) => (node === 'pve3' ? 'missing' : 'ok'))
    expect(await readJson(await callRoute(POST as any, { method: 'POST', body: k3s }))).toEqual({ error: 'snippet_storage_missing' })
  })

  it('does not check snippets for Talos, which has none', async () => {
    const POST = (await import('./route')).POST
    await callRoute(POST as any, { method: 'POST', body: validBody })
    expect(snippetCheckMock).not.toHaveBeenCalled()
    expect(startProvisionMock).toHaveBeenCalled()
  })
})

describe('POST provision with infrastructure bricks', () => {
  const k3s = { ...validBody, distro: 'k3s', k3sVersion: 'v1.33.1+k3s1', osImageUrl: 'https://x/img', osImageChecksum: 'a'.repeat(64), snippetDatastore: 'local', workers: [{ name: 'w-1', ip: '10.0.0.11', vmid: 101 }] }

  it('keeps the bricks by run, switches k3s\'s own parts off, and never sends the bricks to the orchestrator', async () => {
    recordBricksMock.mockReset().mockResolvedValue(undefined)
    const res = await callRoute((await import('./route')).POST, { method: 'POST', body: { ...k3s, bricks: { csi: { storages: ['local-lvm'], defaultStorage: 'local-lvm' }, metallb: { range: '10.0.0.200-10.0.0.210' } } } })
    expect(res.status).toBe(202)
    const sent = startProvisionMock.mock.calls[0][0]
    expect(sent.bricks).toBeUndefined()
    expect(sent).toMatchObject({ disableServiceLB: true, disableLocalStorage: true })
    expect(recordBricksMock.mock.calls[0].slice(0, 2)).toEqual(['t1', 'run-1'])
    expect(recordBricksMock.mock.calls[0][2].map((b: any) => b.brick)).toEqual(['csi', 'metallb'])
  })

  it('needs connection.manage on the connection to tick the CSI driver, which makes a Proxmox identity', async () => {
    permMock.mockReset().mockResolvedValue(new Response(null, { status: 403 }))
    startProvisionMock.mockClear()
    const res = await callRoute((await import('./route')).POST, { method: 'POST', body: { ...k3s, bricks: { csi: { storages: ['local-lvm'] } } } })
    expect(res.status).toBe(403)
    expect(await readJson(res)).toEqual({ error: 'connection_manage_required' })
    expect(permMock).toHaveBeenCalledWith('connection.manage', 'connection', k3s.connectionId)
    expect(startProvisionMock).not.toHaveBeenCalled()
    // MetalLB alone makes nothing in Proxmox.
    permMock.mockClear()
    await callRoute((await import('./route')).POST, { method: 'POST', body: { ...k3s, bricks: { metallb: { range: '10.0.0.200-10.0.0.210' } } } })
    expect(permMock).not.toHaveBeenCalled()
    permMock.mockReset().mockResolvedValue(null)
  })

  it('refuses a MetalLB range on a node address before deploying anything', async () => {
    const res = await callRoute((await import('./route')).POST, { method: 'POST', body: { ...k3s, bricks: { metallb: { range: '10.0.0.9-10.0.0.12' } } } })
    expect(res.status).toBe(400)
    expect(await readJson(res)).toEqual({ error: 'range_conflict', reason: 'reserved', address: '10.0.0.10' })
    expect(startProvisionMock).not.toHaveBeenCalled()
  })
})

describe('the fields of a provisioning request', () => {
  it.each([
    { ConnectionID: 'conn-2' },
    { connectionid: 'conn-2' },
    { controlPlane: [{ name: 'cp1', ip: '10.0.0.10', vmid: 101, VMID: 102 }] },
    { ['wor\u212Aers']: [] },
  ])('refuses another spelling of a known one %#', async extra => {
    startProvisionMock.mockClear()
    const res = await callRoute((await import('./route')).POST, { method: 'POST', body: { ...validBody, ...extra } })
    expect(res.status).toBe(400)
    expect(startProvisionMock).not.toHaveBeenCalled()
  })

  it('leaves the unknown ones out', async () => {
    startProvisionMock.mockClear()
    await callRoute((await import('./route')).POST, { method: 'POST', body: { ...validBody, idempotencyKey: 'x', other: 1 } })
    expect(startProvisionMock.mock.calls[0][0]).toEqual(validBody)
  })
})
