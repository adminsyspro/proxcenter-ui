import { beforeEach, describe, expect, it, vi } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const m = vi.hoisted(() => ({
  helm: vi.fn(), getBricks: vi.fn(), refresh: vi.fn(), detect: vi.fn(), scope: vi.fn(), getId: vi.fn(), saveId: vi.fn(), delId: vi.fn(), delBrick: vi.fn(),
  nodeVms: vi.fn(), versions: vi.fn(), start: vi.fn(), uninstall: vi.fn(), remove: vi.fn(), conn: vi.fn(), region: vi.fn(), labels: vi.fn(), syncAcl: vi.fn(),
  perm: vi.fn(), finish: vi.fn(), op: vi.fn(), setStatus: vi.fn(),
}))
vi.mock('@/lib/k8s/helm/routeAccess', () => ({ requireHelmCluster: (...a: unknown[]) => m.helm(...a) }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view', K8S_MANAGE: 'k8s.manage', CONNECTION_MANAGE: 'connection.manage' }, getRBACContext: async () => ({ principal: { userEmail: 'a@b' } }), checkPermission: (...a: unknown[]) => m.perm(...a) }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_o: unknown, h: unknown) => h }))
vi.mock('@/lib/k8s/infra/repo', () => ({
  getBricks: (...a: unknown[]) => m.getBricks(...a), getCsiIdentity: (...a: unknown[]) => m.getId(...a), saveCsiIdentity: (...a: unknown[]) => m.saveId(...a),
  deleteCsiIdentity: (...a: unknown[]) => m.delId(...a), deleteBrick: (...a: unknown[]) => m.delBrick(...a), setBrickStatus: (...a: unknown[]) => m.setStatus(...a),
}))
vi.mock('@/lib/k8s/infra/install', () => ({ refreshBrickStatus: (...a: unknown[]) => m.refresh(...a), startBrickInstall: (...a: unknown[]) => m.start(...a), regionOf: (...a: unknown[]) => m.region(...a) }))
vi.mock('@/lib/k8s/infra/detect', () => ({ detectInfra: (...a: unknown[]) => m.detect(...a) }))
vi.mock('@/lib/k8s/infra/labels', () => ({ syncTopologyLabels: (...a: unknown[]) => m.labels(...a) }))
vi.mock('@/lib/k8s/infra/pveIdentity', async o => ({ ...(await o<typeof import('@/lib/k8s/infra/pveIdentity')>()), removeCsiIdentity: (...a: unknown[]) => m.remove(...a), syncCsiAcl: (...a: unknown[]) => m.syncAcl(...a) }))
vi.mock('@/lib/tenant/infraScope', () => ({ getTenantInfrastructureScope: (...a: unknown[]) => m.scope(...a) }))
vi.mock('@/lib/k8s/server/nodeVms', () => ({ resolveNodeVms: (...a: unknown[]) => m.nodeVms(...a) }))
vi.mock('@/lib/k8s/helm/actions', () => ({ listHelmBricks: (...a: unknown[]) => m.versions(...a), startHelmUninstall: (...a: unknown[]) => m.uninstall(...a), getHelmOperation: (...a: unknown[]) => m.op(...a) }))
vi.mock('@/lib/k8s/infra/uninstall', () => ({ finishUninstall: (...a: unknown[]) => m.finish(...a) }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: (...a: unknown[]) => m.conn(...a) }))
const pol = vi.hoisted(() => ({ remove: vi.fn(), restore: vi.fn() }))
vi.mock('@/lib/k8s/policies/cluster', () => ({ removeOurPolicies: (...a: unknown[]) => pol.remove(...a) }))
vi.mock('@/lib/k8s/policies/settings', () => ({ restorePolicies: (...a: unknown[]) => pol.restore(...a) }))

import { DELETE, GET, POST } from './route'
import { POST as SYNC } from './sync/route'
import { GET as VOLUMES } from './volumes/route'

const access = { ok: true, tenantId: 'default', clusterId: 'c1', clusterName: 'lab', credential: { apiServerUrl: 'https://10.42.0.85:6443' }, input: { clusterId: 'c1' } }
const detection = { csi: 'proxcenter', metallb: 'absent', otherLb: null, serviceLb: false, defaultClass: null, csiVolumes: [], lbServices: 0, nodes: [{ name: 'cp', internalIP: '10.42.0.85', zone: 'pve2' }] }
const identity = { connectionId: 'k', pveUser: 'pxc-csi-lab@pve', tokenId: 'pxc-csi-lab@pve!csi', secret: 's3cret', managed: true, storages: ['ZFS-Pool'], vmids: [101] }
const call = (h: any, method: 'GET' | 'POST' | 'DELETE' = 'GET', body?: any, searchParams?: Record<string, string>) => callRoute(h, { params: { id: 'c1' }, method, body, searchParams })

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.helm.mockResolvedValue(access)
  m.getBricks.mockResolvedValue([{ brick: 'csi', status: 'installing', operationId: 'op1', options: { storages: ['ZFS-Pool'] }, updatedBy: 'a', updatedAt: 'x' }])
  m.refresh.mockImplementation(async (_t: unknown, _c: unknown, row: any) => ({ ...row, status: 'installed', version: '0.5.17' }))
  m.detect.mockResolvedValue(detection)
  m.scope.mockResolvedValue({ kind: 'provider' })
  m.getId.mockResolvedValue(identity)
  m.nodeVms.mockResolvedValue({ nodes: [{ node: 'cp', link: 'recorded', connectionId: 'k', pveNode: 'pve2', vmid: 101 }] })
  m.versions.mockResolvedValue({ 'proxmox-csi': '0.5.17', metallb: '0.16.2' })
  m.uninstall.mockResolvedValue({ ok: true, value: { id: 'op9' } })
  m.remove.mockResolvedValue({ removed: ['user pxc-csi-lab@pve'], left: [], commands: [] })
  m.conn.mockResolvedValue({ id: 'k' })
  m.region.mockResolvedValue('pve-prod')
  m.labels.mockResolvedValue([])
  m.perm.mockResolvedValue(null)
  m.op.mockResolvedValue({ ok: true, value: { id: 'op9', status: 'succeeded' } })
  m.finish.mockResolvedValue({ items: [], commands: [] })
})

describe('GET infra', () => {
  it('shows each brick with its state, what the cluster has, the identity without its token, and the drift', async () => {
    const body: any = await readJson(await call(GET))
    expect(m.helm).toHaveBeenCalledWith('c1', 'k8s.view')
    expect(body.bricks).toEqual([expect.objectContaining({ brick: 'csi', status: 'installed', version: '0.5.17' })])
    expect(body.detection.csi).toBe('proxcenter')
    expect(body.identity).toEqual({ managed: true, pveUser: 'pxc-csi-lab@pve', tokenId: 'pxc-csi-lab@pve!csi', storages: ['ZFS-Pool'], vmids: [101] })
    expect(JSON.stringify(body)).not.toContain('s3cret')
    expect(body.eligibility).toEqual({ vdcTenant: false, connectionId: 'k', unlinked: [], severalConnections: false })
    expect(body.versions).toEqual({ csi: '0.5.17', metallb: '0.16.2' })
    expect(body.drift).toEqual({ acl: false, labels: false })
    expect(body.subnetHint).toBe('10.42.0.0/24')
  })

  it('still answers when the cluster cannot be read', async () => {
    m.detect.mockRejectedValue(new Error('connect ECONNREFUSED'))
    const body: any = await readJson(await call(GET))
    expect(body.detection).toBeNull()
    expect(body.detectionError).toBe('unreachable')
    expect(body.bricks).toHaveLength(1)
  })
})

describe('POST infra', () => {
  it('installs with k8s.manage and answers 202 with the operation', async () => {
    m.start.mockResolvedValue({ ok: true, operationId: 'op2' })
    const res = await call(POST, 'POST', { brick: 'metallb', options: { range: '10.42.0.200-10.42.0.210', cidr: '10.42.0.0/24' } })
    expect(res.status).toBe(202)
    expect(m.helm).toHaveBeenCalledWith('c1', 'k8s.manage')
    expect(m.start.mock.calls[0][1]).toBe('metallb')
    expect(m.start.mock.calls[0][0]).toMatchObject({ clusterId: 'c1', clusterName: 'lab', by: 'a@b' })
  })

  it('passes a refusal on with its status and details, and refuses a malformed body', async () => {
    m.start.mockResolvedValue({ ok: false, status: 403, code: 'pve_rights', missing: ['User.Modify'], commands: ['pveum x'] })
    const res = await call(POST, 'POST', { brick: 'csi', options: { storages: ['ZFS-Pool'] } })
    expect(res.status).toBe(403)
    expect(await readJson(res)).toMatchObject({ error: 'pve_rights', missing: ['User.Modify'], commands: ['pveum x'] })
    for (const bad of [{ brick: 'nginx' }, { brick: 'csi', options: { storages: 'x' } }, { brick: 'csi', options: { storages: ['a'], pastedToken: { tokenId: 'no-bang', secret: 's' } } }, { brick: 'metallb', options: { range: 3 } },
      // A token id ends in the pveum commands shown to the admin: Proxmox identifiers only.
      ...["u;id@pve!csi", "u@pve$(id)!csi", "u'@pve!csi", 'u`id`@pve!csi', 'u|x@pve!csi'].map(tokenId => ({ brick: 'csi', options: { storages: ['a'], pastedToken: { tokenId, secret: 's' } } }))]) {
      expect((await call(POST, 'POST', bad)).status, JSON.stringify(bad)).toBe(400)
    }
  })
})

describe('DELETE infra', () => {
  it('refuses to remove the CSI driver while its volumes exist, and lists them', async () => {
    m.detect.mockResolvedValue({ ...detection, csiVolumes: [{ pv: 'p', namespace: 'shop', claim: 'db', size: '1Gi', region: 'r', zone: 'z', storage: 's', volume: 'v' }] })
    const res = await call(DELETE, 'DELETE', undefined, { brick: 'csi' })
    expect(res.status).toBe(409)
    expect(await readJson(res)).toMatchObject({ error: 'volumes_exist', volumes: [expect.objectContaining({ claim: 'db' })] })
    expect(m.uninstall).not.toHaveBeenCalled()
  })

  it('uninstalls, then removes the identity and forgets the brick once the chart is gone', async () => {
    const body: any = await readJson(await call(DELETE, 'DELETE', undefined, { brick: 'csi' }))
    expect(m.uninstall.mock.calls[0].slice(2)).toEqual(['csi-proxmox', 'proxmox-csi-plugin', false])
    expect(m.op).toHaveBeenCalledWith('op9')
    expect(m.finish).toHaveBeenCalledWith('default', 'c1', 'csi', expect.objectContaining({ clusterId: 'c1' }))
    expect(body).toEqual({ ok: true, operationId: 'op9', leftovers: { items: [], commands: [] } })
    m.getBricks.mockResolvedValue([])
    expect((await call(DELETE, 'DELETE', undefined, { brick: 'metallb' })).status).toBe(404)
  })
})

describe('DELETE infra, an uninstall that does not end well or at once', () => {
  it('keeps the identity and the brick when the uninstall fails', async () => {
    m.op.mockResolvedValue({ ok: true, value: { id: 'op9', status: 'failed', error: 'boom' } })
    const res = await call(DELETE, 'DELETE', undefined, { brick: 'csi' })
    expect(res.status).toBe(502)
    expect(await readJson(res)).toMatchObject({ error: 'uninstall_failed' })
    expect(m.finish).not.toHaveBeenCalled()
    expect(m.delId).not.toHaveBeenCalled()
  })

  it('answers while the uninstall still runs, and leaves the end to the next read', async () => {
    vi.useFakeTimers()
    try {
      m.op.mockResolvedValue({ ok: true, value: { id: 'op9', status: 'running' } })
      const pending = call(DELETE, 'DELETE', undefined, { brick: 'csi' })
      await vi.advanceTimersByTimeAsync(60_000)
      const body: any = await readJson(await pending)
      expect(body).toMatchObject({ ok: true, pending: true, operationId: 'op9' })
      expect(m.setStatus).toHaveBeenCalledWith('default', 'c1', 'csi', expect.objectContaining({ status: 'uninstalling', operationId: 'op9' }))
      expect(m.finish).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('POST infra, guards', () => {
  it('lets the install make a Proxmox identity only with connection.manage on that connection', async () => {
    m.start.mockResolvedValue({ ok: true, operationId: 'op1' })
    await call(POST, 'POST', { brick: 'csi', options: { storages: ['ZFS-Pool'] } })
    const ctx = m.start.mock.calls[0][0]
    expect(await ctx.mayCreateIdentity('k')).toBe(true)
    expect(m.perm).toHaveBeenCalledWith('connection.manage', 'connection', 'k')
    m.perm.mockResolvedValue(new Response(null, { status: 403 }))
    expect(await ctx.mayCreateIdentity('k')).toBe(false)
  })

  it('answers 502 when the cluster or Proxmox cannot be reached', async () => {
    m.start.mockRejectedValue(new Error('connect ECONNREFUSED'))
    const res = await call(POST, 'POST', { brick: 'csi', options: { storages: ['ZFS-Pool'] } })
    expect(res.status).toBe(502)
    expect(await readJson(res)).toEqual({ error: 'unreachable' })
  })
})

describe('GET infra, zones', () => {
  it('shows a node whose VM moved to another Proxmox node as drift, so Sync is offered', async () => {
    m.detect.mockResolvedValue({ ...detection, nodes: [{ name: 'cp', internalIP: '10.42.0.85', zone: 'pve2' }] })
    m.nodeVms.mockResolvedValue({ nodes: [{ node: 'cp', link: 'recorded', connectionId: 'k', pveNode: 'pve3', vmid: 101 }] })
    const body: any = await readJson(await call(GET))
    expect(body.drift).toEqual({ acl: false, labels: true })
  })
})

describe('sync and volumes', () => {
  it('sets the zones and follows the node VMs in the ACLs', async () => {
    m.labels.mockResolvedValue(['cp'])
    m.nodeVms.mockResolvedValue({ nodes: [{ node: 'cp', link: 'recorded', connectionId: 'k', pveNode: 'pve3', vmid: 105 }] })
    m.syncAcl.mockResolvedValue({ ok: true, identity: { ...identity, vmids: [105] }, added: ['/vms/105'], removed: ['/vms/101'] })
    const body: any = await readJson(await call(SYNC, 'POST'))
    expect(m.labels).toHaveBeenCalledWith(access.input, 'pve-prod', [{ node: 'cp', pveNode: 'pve3' }])
    expect(m.syncAcl.mock.calls[0][2]).toEqual({ storages: ['ZFS-Pool'], vmids: [105] })
    expect(m.saveId.mock.calls[0][2]).toMatchObject({ vmids: [105] })
    expect(body).toEqual({ labels: ['cp'], acl: { added: ['/vms/105'], removed: ['/vms/101'] } })
  })

  it('never revokes the rights of a node it could not resolve (connection down, no vm.view)', async () => {
    m.getId.mockResolvedValue({ ...identity, vmids: [101, 102] })
    m.detect.mockResolvedValue({ ...detection, nodes: [{ name: 'cp', internalIP: '10.42.0.85' }, { name: 'w1', internalIP: '10.42.0.86' }] })
    m.nodeVms.mockResolvedValue({ nodes: [{ node: 'cp', link: 'recorded', connectionId: 'k', pveNode: 'pve2', vmid: 101 }, { node: 'w1', link: 'none', reason: 'forbidden' }] })
    m.syncAcl.mockResolvedValue({ ok: true, identity: { ...identity, vmids: [101, 102] }, added: [], removed: [] })
    const body: any = await readJson(await call(SYNC, 'POST'))
    expect(m.syncAcl.mock.calls[0][2]).toEqual({ storages: ['ZFS-Pool'], vmids: [101, 102] })
    expect(body.unresolved).toEqual(['w1'])
  })

  it('never grants the driver a VM it only matched by name: a node name is cluster data', async () => {
    // Whoever manages the cluster can create a Node object named like any VM it may view.
    m.getId.mockResolvedValue({ ...identity, vmids: [101] })
    m.detect.mockResolvedValue({ ...detection, nodes: [{ name: 'cp', internalIP: '10.42.0.85' }, { name: 'db-prod', internalIP: '10.9.9.9' }] })
    m.nodeVms.mockResolvedValue({ nodes: [
      { node: 'cp', link: 'recorded', connectionId: 'k', pveNode: 'pve2', vmid: 101 },
      { node: 'db-prod', link: 'name', connectionId: 'k', pveNode: 'pve1', vmid: 4242 },
    ] })
    m.syncAcl.mockResolvedValue({ ok: true, identity: { ...identity, vmids: [101] }, added: [], removed: [] })
    const body: any = await readJson(await call(SYNC, 'POST'))
    expect(m.syncAcl.mock.calls[0][2]).toEqual({ storages: ['ZFS-Pool'], vmids: [101] })
    expect(m.saveId.mock.calls[0][2].vmids).toEqual([101])
    // Said, with the command an administrator may run once the node is checked.
    expect(body.unverified).toEqual([{ node: 'db-prod', vmid: 4242 }])
    expect(body.acl.commands).toEqual([expect.stringContaining('pveum acl modify /vms/4242')])
    expect(JSON.stringify(body.acl.commands)).not.toContain('/vms/101')
  })

  it('keeps a VM matched by name that the driver already holds, and never revokes on a name alone', async () => {
    m.getId.mockResolvedValue({ ...identity, vmids: [101, 102] })
    m.detect.mockResolvedValue({ ...detection, nodes: [{ name: 'cp', internalIP: '10.42.0.85' }, { name: 'w1', internalIP: '10.42.0.86' }] })
    m.nodeVms.mockResolvedValue({ nodes: [
      { node: 'cp', link: 'recorded', connectionId: 'k', pveNode: 'pve2', vmid: 101 },
      { node: 'w1', link: 'name', connectionId: 'k', pveNode: 'pve2', vmid: 102 },
    ] })
    m.syncAcl.mockResolvedValue({ ok: true, identity: { ...identity, vmids: [101, 102] }, added: [], removed: [] })
    const body: any = await readJson(await call(SYNC, 'POST'))
    expect(m.syncAcl.mock.calls[0][2]).toEqual({ storages: ['ZFS-Pool'], vmids: [101, 102] })
    expect(body.unverified).toBeUndefined()
  })

  it('gives the commands for an identity managed by hand', async () => {
    m.getId.mockResolvedValue({ ...identity, managed: false })
    const body: any = await readJson(await call(SYNC, 'POST'))
    expect(m.syncAcl).not.toHaveBeenCalled()
    expect(body.acl.commands[0]).toContain('pveum acl modify /storage/ZFS-Pool')
  })

  it('lists the volumes of the driver for the deletion window', async () => {
    m.detect.mockResolvedValue({ ...detection, csiVolumes: [{ pv: 'p', claim: 'db' }] })
    expect(await readJson(await call(VOLUMES))).toEqual({ volumes: [{ pv: 'p', claim: 'db' }] })
  })
})

describe('Kyverno brick', () => {
  beforeEach(() => {
    pol.remove.mockReset().mockResolvedValue({ ok: true, value: ['disallow-latest'] })
    pol.restore.mockReset().mockResolvedValue('restored')
    m.getBricks.mockResolvedValue([{ brick: 'kyverno', status: 'installed', options: { replicas: 1 } }])
  })

  it('installs with checked options only', async () => {
    m.start.mockResolvedValue({ ok: true, operationId: 'op1' })
    const ok = await call(POST, 'POST', { brick: 'kyverno', options: { replicas: 3, excluded: ['kube-system', 'velero', 'velero'], mirror: 'harbor.lab/kv' } })
    expect(ok.status).toBe(202)
    expect(m.start.mock.calls[0].slice(1)).toEqual(['kyverno', { replicas: 3, excluded: ['kube-system', 'velero'], mirror: 'harbor.lab/kv' }])
    for (const options of [{ replicas: 2, excluded: [] }, { replicas: 1, excluded: ['Bad_NS'] }, { replicas: 1, excluded: [], mirror: 'https://x' }, { replicas: 1 }]) {
      expect((await call(POST, 'POST', { brick: 'kyverno', options })).status).toBe(400)
    }
  })

  it('removes ProxCenter\'s policies before the chart, and stops when it cannot', async () => {
    await call(DELETE, 'DELETE', undefined, { brick: 'kyverno' })
    expect(pol.remove).toHaveBeenCalled()
    expect(m.uninstall.mock.calls[0].slice(2)).toEqual(['kyverno', 'kyverno', false])
    m.uninstall.mockClear()
    pol.remove.mockResolvedValue({ ok: false, errorCode: 'unreachable' })
    expect((await call(DELETE, 'DELETE', undefined, { brick: 'kyverno' })).status).toBe(502)
    expect(m.uninstall).not.toHaveBeenCalled()
  })

  it('writes the rules back when the uninstall fails', async () => {
    m.op.mockResolvedValue({ ok: true, value: { id: 'op9', status: 'failed', error: 'boom' } })
    expect((await call(DELETE, 'DELETE', undefined, { brick: 'kyverno' })).status).toBe(502)
    expect(pol.restore).toHaveBeenCalledWith('default', 'c1', expect.objectContaining({ clusterId: 'c1' }))
  })
})
