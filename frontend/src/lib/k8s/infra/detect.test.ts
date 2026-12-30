import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  CoreV1Api: { listNode: vi.fn(), listPersistentVolume: vi.fn(), listServiceForAllNamespaces: vi.fn(), patchNode: vi.fn() },
  StorageV1Api: { listCSIDriver: vi.fn(), listStorageClass: vi.fn() },
  ApiextensionsV1Api: { listCustomResourceDefinition: vi.fn(), readCustomResourceDefinition: vi.fn() },
  AppsV1Api: { listNamespacedDaemonSet: vi.fn() },
  CustomObjectsApi: { listClusterCustomObject: vi.fn() },
}))
const registry = vi.hoisted(() => new Map<unknown, unknown>())
vi.mock('@/lib/k8s/server/client', () => ({ buildKubeClient: () => ({ ok: true, makeApiClient: (c: unknown) => registry.get(c) }) }))

import { ApiextensionsV1Api, AppsV1Api, CoreV1Api, CustomObjectsApi, StorageV1Api } from '@kubernetes/client-node'
import { detectInfra, loadBalancerPresent } from './detect'
import { syncTopologyLabels, topologyPatches } from './labels'

const input = { clusterId: 'c1', credentialVersion: 1, server: 'https://k', cred: { type: 'token' as const, value: 't' } }
const node = (name: string, ip: string, extra: any = {}) => ({ metadata: { name, labels: extra.labels ?? {}, annotations: extra.annotations ?? {} }, status: { addresses: [{ type: 'InternalIP', address: ip }], nodeInfo: { kubeletVersion: extra.version ?? 'v1.33.1' } } })

registry.set(CoreV1Api, api.CoreV1Api).set(StorageV1Api, api.StorageV1Api).set(ApiextensionsV1Api, api.ApiextensionsV1Api).set(AppsV1Api, api.AppsV1Api).set(CustomObjectsApi, api.CustomObjectsApi)

beforeEach(() => {
  for (const g of Object.values(api)) for (const f of Object.values(g)) f.mockReset().mockResolvedValue({ items: [] })
  api.CoreV1Api.listNode.mockResolvedValue({ items: [node('cp', '10.42.0.85'), node('w1', '10.42.0.86')] })
})

describe('detectInfra', () => {
  it('sees an empty cluster: nothing present, the nodes and their addresses', async () => {
    const d = await detectInfra(input, [])
    expect(d).toMatchObject({ csi: 'absent', metallb: 'absent', otherLb: null, serviceLb: false, defaultClass: null, defaultProvisioner: null, csiVolumes: [], lbServices: 0 })
    expect(d.nodes).toEqual([{ name: 'cp', internalIP: '10.42.0.85' }, { name: 'w1', internalIP: '10.42.0.86' }])
  })

  it('tells what ProxCenter installed from what was installed by hand', async () => {
    api.StorageV1Api.listCSIDriver.mockResolvedValue({ items: [{ metadata: { name: 'csi.proxmox.sinextra.dev' } }] })
    api.ApiextensionsV1Api.listCustomResourceDefinition.mockResolvedValue({ items: [{ metadata: { name: 'ipaddresspools.metallb.io' } }] })
    expect(await detectInfra(input, [])).toMatchObject({ csi: 'foreign', metallb: 'foreign' })
    const rows = [{ brick: 'csi', status: 'installed' }, { brick: 'metallb', status: 'failed' }] as any
    expect(await detectInfra(input, rows)).toMatchObject({ csi: 'proxcenter', metallb: 'proxcenter' })
    // Chosen at deployment but never installed: what is there is not ours.
    expect(await detectInfra(input, [{ brick: 'csi', status: 'pending' }] as any)).toMatchObject({ csi: 'foreign' })
  })

  it('finds another load balancer, k3s\'s own, and the default class', async () => {
    api.ApiextensionsV1Api.listCustomResourceDefinition.mockResolvedValue({ items: [{ metadata: { name: 'ciliumloadbalancerippools.cilium.io' }, spec: { versions: [{ name: 'v2alpha1', served: true, storage: false }, { name: 'v2', served: true, storage: true }] } }] })
    api.CustomObjectsApi.listClusterCustomObject.mockResolvedValue({ items: [{ metadata: { name: 'pool' } }] })
    api.StorageV1Api.listStorageClass.mockResolvedValue({ items: [
      { metadata: { name: 'proxmox-zfs' }, provisioner: 'csi.proxmox.sinextra.dev' },
      { metadata: { name: 'local-path', annotations: { 'storageclass.kubernetes.io/is-default-class': 'true' } }, provisioner: 'rancher.io/local-path' },
    ] })
    api.CoreV1Api.listNode.mockResolvedValue({ items: [node('cp', '10.42.0.85', { version: 'v1.37.2+k3s1', annotations: { 'k3s.io/node-args': '["server","--cluster-init"]' } })] })
    expect(await detectInfra(input, [])).toMatchObject({ otherLb: 'cilium', serviceLb: true, defaultClass: 'local-path', defaultProvisioner: 'rancher.io/local-path' })
    api.CoreV1Api.listNode.mockResolvedValue({ items: [node('cp', '10.42.0.85', { version: 'v1.37.2+k3s1', annotations: { 'k3s.io/node-args': '["server","--disable","servicelb"]' } })] })
    api.ApiextensionsV1Api.listCustomResourceDefinition.mockResolvedValue({ items: [] })
    api.AppsV1Api.listNamespacedDaemonSet.mockResolvedValue({ items: [{ metadata: { name: 'kube-vip-ds' }, spec: { template: { spec: { containers: [{ env: [{ name: 'svc_enable', value: 'true' }] }] } } } }] })
    expect(await detectInfra(input, [])).toMatchObject({ otherLb: 'kube-vip', serviceLb: false })
  })

  it('takes Cilium for a load balancer only when it hands out addresses: its CRD alone, without a pool, does nothing', async () => {
    api.ApiextensionsV1Api.listCustomResourceDefinition.mockResolvedValue({ items: [{ metadata: { name: 'ciliumloadbalancerippools.cilium.io' }, spec: { versions: [{ name: 'v2', served: true, storage: true }] } }] })
    api.CustomObjectsApi.listClusterCustomObject.mockResolvedValue({ items: [] })
    expect(await detectInfra(input, [])).toMatchObject({ otherLb: null })
    expect(api.CustomObjectsApi.listClusterCustomObject).toHaveBeenCalledWith(expect.objectContaining({ group: 'cilium.io', version: 'v2', plural: 'ciliumloadbalancerippools' }))
    api.CustomObjectsApi.listClusterCustomObject.mockResolvedValue({ items: [{ metadata: { name: 'pool' } }] })
    expect(await detectInfra(input, [])).toMatchObject({ otherLb: 'cilium' })
  })

  it('lists the driver\'s volumes with their claim, size and storage, and the exposed services', async () => {
    api.CoreV1Api.listPersistentVolume.mockResolvedValue({ items: [
      { metadata: { name: 'pvc-1' }, spec: { csi: { driver: 'csi.proxmox.sinextra.dev', volumeHandle: 'pve-prod/pve2/ZFS-Pool/vm-9999-pvc-1' }, capacity: { storage: '20Gi' }, claimRef: { namespace: 'shop', name: 'db' } } },
      { metadata: { name: 'pvc-2' }, spec: { hostPath: { path: '/x' }, capacity: { storage: '1Gi' } } },
    ] })
    api.CoreV1Api.listServiceForAllNamespaces.mockResolvedValue({ items: [{ spec: { type: 'LoadBalancer' } }, { spec: { type: 'ClusterIP' } }] })
    const d = await detectInfra(input, [])
    expect(d.csiVolumes).toEqual([{ pv: 'pvc-1', namespace: 'shop', claim: 'db', size: '20Gi', region: 'pve-prod', zone: 'pve2', storage: 'ZFS-Pool', volume: 'vm-9999-pvc-1' }])
    expect(d.lbServices).toBe(1)
  })

  it('keeps only the volumes whose node, storage and volume are Proxmox identifiers: a handle is cluster data, and ends in commands', async () => {
    const pv = (name: string, volumeHandle: string) => ({ metadata: { name }, spec: { csi: { driver: 'csi.proxmox.sinextra.dev', volumeHandle }, capacity: { storage: '1Gi' } } })
    api.CoreV1Api.listPersistentVolume.mockResolvedValue({ items: [
      pv('ok', 'pve-prod/pve2/ZFS-Pool/vm-9999-pvc-ok'),
      pv('semicolon', 'r/pve2/ZFS-Pool/vm-9999-x;id'),
      pv('subshell', 'r/pve2/ZFS-Pool/$(id)'),
      pv('storage', 'r/pve2/a b/vm-9999-pvc-1'),
      pv('node', 'r/pve2`id`/ZFS-Pool/vm-9999-pvc-1'),
      pv('short', 'r/pve2/ZFS-Pool'),
      pv('option', 'r/pve2/ZFS-Pool/-rf'),
    ] })
    const d = await detectInfra(input, [])
    expect(d.csiVolumes.map(v => v.pv)).toEqual(['ok'])
  })
})

describe('loadBalancerPresent', () => {
  const absent = () => Promise.reject(Object.assign(new Error('not found'), { code: 404 }))
  beforeEach(() => { api.ApiextensionsV1Api.readCustomResourceDefinition.mockReset().mockImplementation(absent) })

  it('is false on a cluster with nothing that hands out addresses', async () => {
    expect(await loadBalancerPresent(input)).toBe(false)
    // Without the volumes and the Services the full detection lists.
    expect(api.CoreV1Api.listPersistentVolume).not.toHaveBeenCalled()
    expect(api.CoreV1Api.listServiceForAllNamespaces).not.toHaveBeenCalled()
    expect(api.ApiextensionsV1Api.listCustomResourceDefinition).not.toHaveBeenCalled()
  })

  it('sees MetalLB, k3s\'s ServiceLB unless disabled, kube-vip, and Cilium once it has a pool', async () => {
    api.ApiextensionsV1Api.readCustomResourceDefinition.mockImplementation(({ name }: { name: string }) => (name === 'ipaddresspools.metallb.io' ? Promise.resolve({ metadata: { name } }) : absent()))
    expect(await loadBalancerPresent(input)).toBe(true)

    api.ApiextensionsV1Api.readCustomResourceDefinition.mockImplementation(absent)
    api.CoreV1Api.listNode.mockResolvedValue({ items: [node('cp', '10.42.0.85', { version: 'v1.37.2+k3s1', annotations: { 'k3s.io/node-args': '["server"]' } })] })
    expect(await loadBalancerPresent(input)).toBe(true)
    api.CoreV1Api.listNode.mockResolvedValue({ items: [node('cp', '10.42.0.85', { version: 'v1.37.2+k3s1', annotations: { 'k3s.io/node-args': '["server","--disable=traefik,servicelb"]' } })] })
    expect(await loadBalancerPresent(input)).toBe(false)

    api.AppsV1Api.listNamespacedDaemonSet.mockResolvedValue({ items: [{ spec: { template: { spec: { containers: [{ env: [{ name: 'svc_enable', value: 'true' }] }] } } } }] })
    expect(await loadBalancerPresent(input)).toBe(true)
    api.AppsV1Api.listNamespacedDaemonSet.mockResolvedValue({ items: [] })

    api.ApiextensionsV1Api.readCustomResourceDefinition.mockImplementation(({ name }: { name: string }) => (name === 'ciliumloadbalancerippools.cilium.io' ? Promise.resolve({ metadata: { name }, spec: { versions: [{ name: 'v2', served: true, storage: true }] } }) : absent()))
    api.CustomObjectsApi.listClusterCustomObject.mockResolvedValue({ items: [] })
    expect(await loadBalancerPresent(input)).toBe(false)
    api.CustomObjectsApi.listClusterCustomObject.mockResolvedValue({ items: [{ metadata: { name: 'pool' } }] })
    expect(await loadBalancerPresent(input)).toBe(true)
  })

  it('a cluster that does not answer is a failure, not "no load balancer"', async () => {
    api.ApiextensionsV1Api.readCustomResourceDefinition.mockRejectedValue(Object.assign(new Error('forbidden'), { code: 403 }))
    await expect(loadBalancerPresent(input)).rejects.toThrow('forbidden')
  })
})

describe('topology labels', () => {
  it('asks for the region and the zone each node lacks, nothing for a node already right or unlinked', () => {
    const nodes: { name: string; labels: Record<string, string> }[] = [
      { name: 'cp', labels: { 'topology.kubernetes.io/region': 'pve-prod', 'topology.kubernetes.io/zone': 'pve1' } },
      { name: 'w1', labels: { 'topology.kubernetes.io/region': 'pve-prod', 'topology.kubernetes.io/zone': 'pve2' } },
      { name: 'w2', labels: {} },
    ]
    const links = [{ node: 'cp', pveNode: 'pve1' }, { node: 'w1', pveNode: 'pve3' }, { node: 'w2', pveNode: undefined }]
    expect(topologyPatches(nodes, links, 'pve-prod')).toEqual([{ name: 'w1', labels: { 'topology.kubernetes.io/region': 'pve-prod', 'topology.kubernetes.io/zone': 'pve3' } }])
  })

  it('patches the nodes that moved and says which', async () => {
    api.CoreV1Api.listNode.mockResolvedValue({ items: [node('cp', '10.42.0.85', { labels: { 'topology.kubernetes.io/zone': 'pve1' } })] })
    const changed = await syncTopologyLabels(input, 'pve-prod', [{ node: 'cp', pveNode: 'pve2' }])
    expect(changed).toEqual(['cp'])
    expect(api.CoreV1Api.patchNode.mock.calls[0][0]).toEqual({ name: 'cp', body: { metadata: { labels: { 'topology.kubernetes.io/region': 'pve-prod', 'topology.kubernetes.io/zone': 'pve2' } } } })
  })
})
