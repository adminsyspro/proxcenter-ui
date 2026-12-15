import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  detect: vi.fn(), nodeVms: vi.fn(), conn: vi.fn(), ensure: vi.fn(), labels: vi.fn(), pve: vi.fn(), scope: vi.fn(),
  helm: vi.fn(), op: vi.fn(), getBricks: vi.fn(), putBrick: vi.fn(), setStatus: vi.fn(), getId: vi.fn(), saveId: vi.fn(), patchSc: vi.fn(), remove: vi.fn(), finish: vi.fn(),
}))
const projectOf = vi.hoisted(() => vi.fn())
vi.mock('@/lib/k8s/projects/repository', () => ({ projectOfNamespace: (...a: unknown[]) => projectOf(...a) }))
vi.mock('./detect', () => ({ detectInfra: (...a: unknown[]) => m.detect(...a) }))
vi.mock('./uninstall', () => ({ finishUninstall: (...a: unknown[]) => m.finish(...a) }))
vi.mock('./labels', () => ({ syncTopologyLabels: (...a: unknown[]) => m.labels(...a) }))
vi.mock('./pveIdentity', async o => ({ ...(await o<typeof import('./pveIdentity')>()), ensureCsiIdentity: (...a: unknown[]) => m.ensure(...a), removeCsiIdentity: (...a: unknown[]) => m.remove(...a) }))
vi.mock('./repo', () => ({ getBricks: (...a: unknown[]) => m.getBricks(...a), putBrick: (...a: unknown[]) => m.putBrick(...a), setBrickStatus: (...a: unknown[]) => m.setStatus(...a), getCsiIdentity: (...a: unknown[]) => m.getId(...a), saveCsiIdentity: (...a: unknown[]) => m.saveId(...a) }))
vi.mock('@/lib/k8s/server/nodeVms', () => ({ resolveNodeVms: (...a: unknown[]) => m.nodeVms(...a) }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: (...a: unknown[]) => m.conn(...a) }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: (...a: unknown[]) => m.pve(...a), PveApplicationError: class extends Error {} }))
vi.mock('@/lib/tenant/infraScope', () => ({ getTenantInfrastructureScope: (...a: unknown[]) => m.scope(...a) }))
vi.mock('@/lib/k8s/helm/actions', () => ({ startHelmInstall: (...a: unknown[]) => m.helm(...a), getHelmOperation: (...a: unknown[]) => m.op(...a) }))
const pol = vi.hoisted(() => ({ restore: vi.fn(), discovery: vi.fn() }))
vi.mock('@/lib/k8s/policies/settings', () => ({ restorePolicies: (...a: unknown[]) => pol.restore(...a) }))
vi.mock('@/lib/k8s/server/discovery', () => ({ clearDiscoveryCache: () => pol.discovery() }))
vi.mock('@/lib/k8s/server/client', () => ({ buildKubeClient: () => ({ ok: true, makeApiClient: () => ({ patchStorageClass: m.patchSc }) }) }))

import { refreshBrickStatus, startBrickInstall } from './install'

const ctx = {
  tenantId: 'default', clusterId: 'c1', clusterName: 'lab', by: 'a@b',
  input: { clusterId: 'c1', credentialVersion: 1, server: 'https://10.42.0.85:6443', cred: { type: 'token' as const, value: 't' } },
  cred: { apiServerUrl: 'https://10.42.0.85:6443', credentialType: 'token', credential: 't', insecureSkipTlsVerify: false } as any,
}
const empty = { csi: 'absent', metallb: 'absent', otherLb: null, serviceLb: false, defaultClass: null, csiVolumes: [], lbServices: 0, nodes: [{ name: 'cp', internalIP: '10.42.0.85' }, { name: 'w1', internalIP: '10.42.0.86' }] }
const linked = { nodes: [{ node: 'cp', link: 'recorded', connectionId: 'k', pveNode: 'pve2', vmid: 101 }, { node: 'w1', link: 'name', connectionId: 'k', pveNode: 'pve3', vmid: 102 }] }
const conn = { id: 'k', name: 'PVE-PROD', baseUrl: 'https://10.42.0.101:8006', apiToken: 'x', insecureDev: true, behindProxy: false }
const identity = { connectionId: 'k', pveUser: 'pxc-csi-lab@pve', tokenId: 'pxc-csi-lab@pve!csi', secret: 's3cret', managed: true, storages: ['ZFS-Pool'], vmids: [101, 102] }

beforeEach(() => {
  projectOf.mockReset().mockResolvedValue(null)
  for (const f of Object.values(m)) f.mockReset()
  m.detect.mockResolvedValue(empty)
  m.nodeVms.mockResolvedValue(linked)
  m.conn.mockResolvedValue(conn)
  m.getBricks.mockResolvedValue([])
  m.getId.mockResolvedValue(null)
  m.scope.mockResolvedValue({ kind: 'provider' })
  m.ensure.mockResolvedValue({ ok: true, identity })
  m.pve.mockImplementation(async (_c: unknown, path: string) => {
    if (path === '/cluster/status') return [{ type: 'cluster', name: 'pve-prod' }, { type: 'node', name: 'pve2' }]
    // The VM disk storages of each node.
    if (/^\/nodes\/pve[23]\/storage\?content=images&enabled=1$/.test(path)) return [{ storage: 'ZFS-Pool' }, { storage: 'R177-Thin' }]
    return []
  })
  m.remove.mockResolvedValue({ removed: ['user pxc-csi-lab@pve'], left: [], commands: [] })
  m.helm.mockResolvedValue({ ok: true, value: { id: 'op1', status: 'running' } })
  m.labels.mockResolvedValue(['cp'])
  m.patchSc.mockResolvedValue({})
})

describe('startBrickInstall, CSI', () => {
  it('refuses a vDC tenant before touching anything', async () => {
    m.scope.mockResolvedValue({ kind: 'iaas', vdcScope: {} })
    expect(await startBrickInstall({ ...ctx, tenantId: 't9' }, 'csi', { storages: ['ZFS-Pool'] })).toMatchObject({ ok: false, status: 403, code: 'vdc_tenant' })
    expect(m.detect).not.toHaveBeenCalled()
  })

  it('installs nothing into a namespace a project holds: its members would read the driver\'s Proxmox token', async () => {
    projectOf.mockImplementation(async (_c: string, ns: string) => (ns === 'csi-proxmox' ? { id: 'p1', name: 'team-a' } : null))
    expect(await startBrickInstall(ctx, 'csi', { storages: ['ZFS-Pool'] })).toMatchObject({ ok: false, status: 409, code: 'namespace_in_project' })
    expect(projectOf).toHaveBeenCalledWith(ctx.clusterId, 'csi-proxmox')
    expect(m.detect).not.toHaveBeenCalled()
    expect(m.helm).not.toHaveBeenCalled()
    projectOf.mockImplementation(async (_c: string, ns: string) => (ns === 'metallb-system' ? { id: 'p1', name: 'team-a' } : null))
    expect(await startBrickInstall(ctx, 'metallb', { range: '10.42.0.210-10.42.0.219', cidr: '10.42.0.0/24' })).toMatchObject({ ok: false, status: 409, code: 'namespace_in_project' })
  })

  it('leaves a driver installed by hand alone', async () => {
    m.detect.mockResolvedValue({ ...empty, csi: 'foreign' })
    expect(await startBrickInstall(ctx, 'csi', { storages: ['ZFS-Pool'] })).toMatchObject({ ok: false, status: 409, code: 'present_foreign' })
  })

  it('needs every node on a VM of one connection, and says which do not', async () => {
    m.nodeVms.mockResolvedValue({ nodes: [linked.nodes[0], { node: 'w1', link: 'none' }] })
    expect(await startBrickInstall(ctx, 'csi', { storages: ['ZFS-Pool'] })).toMatchObject({ ok: false, status: 409, code: 'nodes_unlinked', nodes: ['w1'] })
    m.nodeVms.mockResolvedValue({ nodes: [linked.nodes[0], { ...linked.nodes[1], connectionId: 'other' }] })
    expect(await startBrickInstall(ctx, 'csi', { storages: ['ZFS-Pool'] })).toMatchObject({ ok: false, status: 409, code: 'several_connections' })
    expect(await startBrickInstall(ctx, 'csi', { storages: [] })).toMatchObject({ ok: false, status: 400, code: 'no_storages' })
  })

  it('says a cluster has no node yet instead of blaming its connections (Talos right after its API answers)', async () => {
    m.nodeVms.mockResolvedValue({ nodes: [] })
    expect(await startBrickInstall(ctx, 'csi', { storages: ['ZFS-Pool'] })).toMatchObject({ ok: false, status: 409, code: 'no_nodes' })
  })

  it('gives the pveum commands when the connection may not make the identity, and keeps what was made', async () => {
    m.ensure.mockResolvedValue({ ok: false, missing: ['Permissions.Modify'], commands: ['pveum ...'], partial: ['user u'], identity })
    const r = await startBrickInstall(ctx, 'csi', { storages: ['ZFS-Pool'] })
    expect(r).toMatchObject({ ok: false, status: 403, code: 'pve_rights', missing: ['Permissions.Modify'], commands: ['pveum ...'], partial: ['user u'] })
    expect(m.saveId).toHaveBeenCalledWith('default', 'c1', identity)
    expect(m.helm).not.toHaveBeenCalled()
    expect(m.putBrick.mock.calls[0][3]).toMatchObject({ status: 'failed', error: 'pve_rights' })
  })

  it('installs with the identity, the region and the node zones, and becomes the default class only when asked or when there is none', async () => {
    const r = await startBrickInstall(ctx, 'csi', { storages: ['ZFS-Pool'], defaultStorage: 'ZFS-Pool' })
    expect(r).toEqual({ ok: true, operationId: 'op1' })
    expect(m.ensure.mock.calls[0][1]).toMatchObject({ clusterName: 'lab', clusterId: 'c1', storages: ['ZFS-Pool'], vmids: [101, 102] })
    expect(m.labels).toHaveBeenCalledWith(ctx.input, 'pve-prod', [{ node: 'cp', pveNode: 'pve2' }, { node: 'w1', pveNode: 'pve3' }])
    const [, , brick, values, manifests] = m.helm.mock.calls[0]
    expect(brick).toBe('proxmox-csi')
    expect(values.config.clusters[0]).toEqual({ url: 'https://10.42.0.101:8006/api2/json', insecure: true, token_id: 'pxc-csi-lab@pve!csi', token_secret: 's3cret', region: 'pve-prod' })
    expect(values.storageClass[0].annotations).toEqual({ 'storageclass.kubernetes.io/is-default-class': 'true' })
    expect(manifests).toEqual([])
    expect(m.putBrick.mock.calls.at(-1)?.[3]).toMatchObject({ status: 'installing', operationId: 'op1' })
    // Another default class: ours stays plain unless asked, and when asked the other one loses its mark.
    m.detect.mockResolvedValue({ ...empty, defaultClass: 'local-path' })
    await startBrickInstall(ctx, 'csi', { storages: ['ZFS-Pool'], defaultStorage: 'ZFS-Pool' })
    expect(m.helm.mock.calls[1][3].storageClass[0].annotations).toBeUndefined()
    expect(m.patchSc).not.toHaveBeenCalled()
    await startBrickInstall(ctx, 'csi', { storages: ['ZFS-Pool'], defaultStorage: 'ZFS-Pool', makeDefault: true })
    expect(m.helm.mock.calls[2][3].storageClass[0].annotations).toBeDefined()
    expect(m.patchSc.mock.calls[0][0]).toEqual({ name: 'local-path', body: { metadata: { annotations: { 'storageclass.kubernetes.io/is-default-class': 'false' } } } })
  })

  it('makes its first class the default when none is chosen and the cluster has no default (RKE2, kubeadm)', async () => {
    await startBrickInstall(ctx, 'csi', { storages: ['R177-Thin', 'ZFS-Pool'] })
    const classes = m.helm.mock.calls[0][3].storageClass
    expect(classes[0].annotations).toEqual({ 'storageclass.kubernetes.io/is-default-class': 'true' })
    expect(classes[1].annotations).toBeUndefined()
    // A cluster that already has a default class (k3s and its local-path) keeps it.
    m.detect.mockResolvedValue({ ...empty, defaultClass: 'local-path' })
    await startBrickInstall(ctx, 'csi', { storages: ['R177-Thin'] })
    expect(m.helm.mock.calls[1][3].storageClass[0].annotations).toBeUndefined()
    expect(m.patchSc).not.toHaveBeenCalled()
  })

  it('keeps the default it gave itself on a later install, where the cluster reads ours as its default class', async () => {
    await startBrickInstall(ctx, 'csi', { storages: ['R177-Thin', 'ZFS-Pool'] })
    m.detect.mockResolvedValue({ ...empty, defaultClass: 'proxmox-r177-thin' })
    await startBrickInstall(ctx, 'csi', { storages: ['R177-Thin', 'ZFS-Pool'] })
    const classes = m.helm.mock.calls[1][3].storageClass
    expect(classes[0].annotations).toEqual({ 'storageclass.kubernetes.io/is-default-class': 'true' })
    expect(classes[1].annotations).toBeUndefined()
    expect(m.patchSc).not.toHaveBeenCalled()
  })

  it('takes a pasted token as is, makes no identity, and returns the ACL commands to run', async () => {
    const r = await startBrickInstall(ctx, 'csi', { storages: ['ZFS-Pool'], pastedToken: { tokenId: 'me@pve!k8s', secret: 'pasted' } })
    expect(r).toMatchObject({ ok: true, operationId: 'op1' })
    expect(r.commands?.[0]).toContain('pveum acl modify /storage/ZFS-Pool')
    expect(m.ensure).not.toHaveBeenCalled()
    expect(m.saveId.mock.calls[0][2]).toMatchObject({ managed: false, tokenId: 'me@pve!k8s', secret: 'pasted', pveUser: 'me@pve' })
    expect(m.helm.mock.calls[0][3].config.clusters[0].token_secret).toBe('pasted')
  })
})

describe('startBrickInstall, CSI, what it never allows', () => {
  it('refuses a storage that is not a VM disk storage of the cluster\'s Proxmox nodes', async () => {
    expect(await startBrickInstall(ctx, 'csi', { storages: ['prod-backups'] })).toMatchObject({ ok: false, status: 400, code: 'invalid_storage' })
    expect(m.ensure).not.toHaveBeenCalled()
    expect(m.helm).not.toHaveBeenCalled()
  })

  it('needs connection.manage to make an identity, not to use a token pasted by hand', async () => {
    const denied = { ...ctx, mayCreateIdentity: async () => false }
    expect(await startBrickInstall(denied, 'csi', { storages: ['ZFS-Pool'] })).toMatchObject({ ok: false, status: 403, code: 'connection_manage_required' })
    expect(m.ensure).not.toHaveBeenCalled()
    expect(await startBrickInstall(denied, 'csi', { storages: ['ZFS-Pool'], pastedToken: { tokenId: 'me@pve!k8s', secret: 'p' } })).toMatchObject({ ok: true })
  })

  it('removes the identity it made before taking a pasted token, and says what it could not remove', async () => {
    m.getId.mockResolvedValue(identity)
    m.remove.mockResolvedValue({ removed: [], left: ['user pxc-csi-lab@pve'], commands: ['pveum user delete pxc-csi-lab@pve'] })
    const r = await startBrickInstall(ctx, 'csi', { storages: ['ZFS-Pool'], pastedToken: { tokenId: 'me@pve!k8s', secret: 'p' } })
    expect(m.remove).toHaveBeenCalledWith(conn, identity)
    expect(r.commands).toContain('pveum user delete pxc-csi-lab@pve')
    expect(m.saveId.mock.calls.at(-1)?.[2]).toMatchObject({ managed: false, tokenId: 'me@pve!k8s' })
  })

  it('says a Proxmox failure that is not a refusal as such, with what was made', async () => {
    m.ensure.mockResolvedValue({ ok: false, missing: [], commands: ['pveum ...'], partial: ['user u'], error: 'PVE 500 boom' })
    expect(await startBrickInstall(ctx, 'csi', { storages: ['ZFS-Pool'] })).toMatchObject({ ok: false, status: 502, code: 'pve_error', partial: ['user u'], pveError: 'PVE 500 boom' })
  })

  it('takes the default mark off the other class only once the chart is on its way', async () => {
    m.detect.mockResolvedValue({ ...empty, defaultClass: 'local-path' })
    m.helm.mockResolvedValue({ ok: false, status: 503, code: 'orchestrator_unavailable' })
    await startBrickInstall(ctx, 'csi', { storages: ['ZFS-Pool'], defaultStorage: 'ZFS-Pool', makeDefault: true })
    expect(m.patchSc).not.toHaveBeenCalled()
  })
})

describe('startBrickInstall, MetalLB', () => {
  const ok = { range: '10.42.0.200-10.42.0.210', cidr: '10.42.0.0/24', gateway: '10.42.0.1' }

  it('refuses beside k3s\'s ServiceLB or another load balancer', async () => {
    m.detect.mockResolvedValue({ ...empty, serviceLb: true })
    expect(await startBrickInstall(ctx, 'metallb', ok)).toMatchObject({ ok: false, status: 409, code: 'servicelb' })
    m.detect.mockResolvedValue({ ...empty, otherLb: 'cilium' })
    expect(await startBrickInstall(ctx, 'metallb', ok)).toMatchObject({ ok: false, status: 409, code: 'other_lb', lb: 'cilium' })
  })

  it('refuses a bad range and one holding a node, the API address or the gateway', async () => {
    expect(await startBrickInstall(ctx, 'metallb', { ...ok, range: '10.42.0.20-10.42.0.10' })).toMatchObject({ ok: false, status: 400, code: 'invalid_range', reason: 'reversed' })
    expect(await startBrickInstall(ctx, 'metallb', { ...ok, range: '10.42.0.80-10.42.0.90' })).toMatchObject({ ok: false, status: 400, code: 'range_conflict', reason: 'reserved', address: '10.42.0.85' })
    expect(await startBrickInstall(ctx, 'metallb', { ...ok, range: '10.42.0.1-10.42.0.3' })).toMatchObject({ code: 'range_conflict', address: '10.42.0.1' })
    expect(await startBrickInstall(ctx, 'metallb', { ...ok, cidr: '10.43.0.0/24' })).toMatchObject({ code: 'range_conflict', reason: 'outside_subnet' })
    expect(m.helm).not.toHaveBeenCalled()
  })

  it('checks the range before reaching the cluster', async () => {
    m.detect.mockRejectedValue(new Error('unreachable'))
    expect(await startBrickInstall(ctx, 'metallb', { ...ok, range: 'not a range' })).toMatchObject({ ok: false, status: 400, code: 'invalid_range' })
  })

  it('keeps the gateway set at deployment when the card gives none', async () => {
    m.getBricks.mockResolvedValue([{ brick: 'metallb', status: 'installed', options: { range: '10.42.0.200-10.42.0.210', cidr: '10.42.0.0/24', gateway: '10.42.0.1' } }])
    expect(await startBrickInstall(ctx, 'metallb', { range: '10.42.0.1-10.42.0.5', cidr: '10.42.0.0/24' })).toMatchObject({ code: 'range_conflict', address: '10.42.0.1' })
  })

  it('keeps a vDC tenant\'s range off its subnet gateway', async () => {
    m.scope.mockResolvedValue({ kind: 'iaas', vdcScope: { vnetsByConnection: new Map([['k', new Set(['vnet1'])]]) } })
    m.pve.mockImplementation(async (_c: unknown, path: string) => (path === '/cluster/sdn/vnets/vnet1/subnets' ? [{ cidr: '192.168.50.0/24', gateway: '192.168.50.1' }] : []))
    expect(await startBrickInstall({ ...ctx, tenantId: 't9' }, 'metallb', { range: '192.168.50.1-192.168.50.9', cidr: '192.168.50.0/24' })).toMatchObject({ code: 'range_conflict', address: '192.168.50.1' })
  })

  it('keeps a vDC tenant inside its own networks', async () => {
    m.scope.mockResolvedValue({ kind: 'iaas', vdcScope: { vnetsByConnection: new Map([['k', new Set(['vnet1'])]]) } })
    m.pve.mockImplementation(async (_c: unknown, path: string) => (path === '/cluster/sdn/vnets/vnet1/subnets' ? [{ cidr: '192.168.50.0/24' }] : []))
    expect(await startBrickInstall({ ...ctx, tenantId: 't9' }, 'metallb', ok)).toMatchObject({ ok: false, status: 400, code: 'outside_vdc' })
    expect(await startBrickInstall({ ...ctx, tenantId: 't9' }, 'metallb', { range: '192.168.50.200-192.168.50.210', cidr: '192.168.50.0/24' })).toMatchObject({ ok: true })
  })

  it('installs the chart then the pool', async () => {
    expect(await startBrickInstall(ctx, 'metallb', ok)).toEqual({ ok: true, operationId: 'op1' })
    const [, , brick, , manifests] = m.helm.mock.calls[0]
    expect(brick).toBe('metallb')
    expect(manifests).toHaveLength(2)
    expect(manifests[0]).toContain('10.42.0.200-10.42.0.210')
  })
})

describe('refreshBrickStatus', () => {
  it('ends an uninstall left running once the chart is gone, and puts back a brick whose uninstall failed', async () => {
    const row = { brick: 'csi', status: 'uninstalling', operationId: 'op9', options: {}, version: '0.5.17', updatedBy: 'a', updatedAt: '' } as any
    m.op.mockResolvedValue({ ok: true, value: { status: 'running' } })
    expect(await refreshBrickStatus('default', 'c1', row)).toEqual(row)
    m.op.mockResolvedValue({ ok: true, value: { status: 'succeeded' } })
    m.finish.mockResolvedValue({ items: [], commands: [] })
    expect(await refreshBrickStatus('default', 'c1', row)).toBeNull()
    expect(m.finish).toHaveBeenCalledWith('default', 'c1', 'csi', undefined)
    m.op.mockResolvedValue({ ok: true, value: { status: 'failed', error: 'boom' } })
    expect(await refreshBrickStatus('default', 'c1', row)).toMatchObject({ status: 'installed', error: 'uninstall_failed' })
    expect(m.setStatus).toHaveBeenLastCalledWith('default', 'c1', 'csi', expect.objectContaining({ status: 'installed', error: 'uninstall_failed' }))
  })

  it('reads the operation of an install in progress', async () => {
    const row = { brick: 'csi', status: 'installing', operationId: 'op1', options: {}, updatedBy: 'a', updatedAt: '' } as any
    m.op.mockResolvedValue({ ok: true, value: { status: 'succeeded', version: '0.5.17' } })
    expect(await refreshBrickStatus('default', 'c1', row)).toMatchObject({ status: 'installed', version: '0.5.17' })
    m.op.mockResolvedValue({ ok: true, value: { status: 'failed', error: 'boom' } })
    expect(await refreshBrickStatus('default', 'c1', row)).toMatchObject({ status: 'failed', error: 'boom' })
    m.op.mockResolvedValue({ ok: false, status: 404, code: 'not_found' })
    expect(await refreshBrickStatus('default', 'c1', row)).toMatchObject({ status: 'failed', error: 'operation_lost' })
    expect((await refreshBrickStatus('default', 'c1', { ...row, status: 'installed' }))?.status).toBe('installed')
  })
})

describe('startBrickInstall, Kyverno', () => {
  const options = { replicas: 3 as const, excluded: ['kube-system', 'velero'], mirror: 'harbor.lab/kv' }

  it('installs the chart with its values and keeps the options', async () => {
    expect(await startBrickInstall(ctx, 'kyverno', options)).toEqual({ ok: true, operationId: 'op1' })
    const [, , brick, values, manifests] = m.helm.mock.calls[0]
    expect(brick).toBe('kyverno')
    expect(values).toMatchObject({ global: { image: { registry: 'harbor.lab/kv' } }, admissionController: { replicas: 3 } })
    expect(manifests).toEqual([])
    expect(m.putBrick).toHaveBeenCalledWith('default', 'c1', 'kyverno', expect.objectContaining({ status: 'installing', options }), 'a@b')
  })

  it('never takes over a Kyverno installed by hand, nor goes next to Gatekeeper, nor into a project\'s namespace', async () => {
    m.detect.mockResolvedValue({ ...empty, kyverno: 'foreign' })
    expect(await startBrickInstall(ctx, 'kyverno', options)).toMatchObject({ ok: false, status: 409, code: 'present_foreign' })
    m.detect.mockResolvedValue({ ...empty, kyverno: 'absent', gatekeeper: true })
    expect(await startBrickInstall(ctx, 'kyverno', options)).toMatchObject({ ok: false, status: 409, code: 'gatekeeper' })
    projectOf.mockResolvedValue({ id: 'p1' })
    expect(await startBrickInstall(ctx, 'kyverno', options)).toMatchObject({ ok: false, code: 'namespace_in_project' })
    expect(m.helm).not.toHaveBeenCalled()
  })
})

describe('refreshBrickStatus, Kyverno', () => {
  beforeEach(() => { pol.restore.mockReset().mockResolvedValue('restored'); pol.discovery.mockReset() })

  it('reads the API groups again once installed, so the explorer offers the Policies view', async () => {
    m.op.mockResolvedValue({ ok: true, value: { status: 'succeeded', version: '3.10.0' } })
    const row = { brick: 'kyverno', status: 'installing', operationId: 'op1', options: {}, version: null, updatedBy: 'a', updatedAt: '' } as any
    expect(await refreshBrickStatus('default', 'c1', row)).toMatchObject({ status: 'installed', version: '3.10.0' })
    expect(pol.discovery).toHaveBeenCalledTimes(1)
  })

  it('writes the rules back when the uninstall failed: Kyverno stayed, its policies went first', async () => {
    m.op.mockResolvedValue({ ok: true, value: { status: 'failed', error: 'boom' } })
    const row = { brick: 'kyverno', status: 'uninstalling', operationId: 'op9', options: {}, version: '3.10.0', updatedBy: 'a', updatedAt: '' } as any
    expect(await refreshBrickStatus('default', 'c1', row, ctx.input)).toMatchObject({ status: 'installed', error: 'uninstall_failed' })
    expect(pol.restore).toHaveBeenCalledWith('default', 'c1', ctx.input)
  })
})
