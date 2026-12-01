import { describe, expect, it } from 'vitest'
import type { K8sTopologyEdge, K8sTopologyResource } from '@/lib/k8s/topologyTypes'
import { collectClaimNames, collectSecretNames, linkPodSpecRefs, missingSecrets, parseProxmoxVolumeHandle } from './topologyRefs'

const podSpec = {
  imagePullSecrets: [{ name: 'regcred' }],
  containers: [{
    env: [{ name: 'P', valueFrom: { secretKeyRef: { name: 'db-creds', key: 'password' } } }],
    envFrom: [{ secretRef: { name: 'api-env' } }, { configMapRef: { name: 'cfg' } }],
  }],
  initContainers: [{ envFrom: [{ secretRef: { name: 'init-env' } }] }],
  volumes: [
    { name: 'tls', secret: { secretName: 'tls-cert' } },
    { name: 'proj', projected: { sources: [{ secret: { name: 'proj-secret' } }, { configMap: { name: 'cfg' } }] } },
    { name: 'data', persistentVolumeClaim: { claimName: 'data' } },
  ],
}

const workload = (over: Partial<K8sTopologyResource> = {}): K8sTopologyResource => ({
  id: 'shop/deployment/web', uid: 'w1', kind: 'deployment', name: 'web', namespace: 'shop', groupKey: 'shop/web', healthy: true, ...over,
})

describe('topology references', () => {
  it('reads every secret a pod uses, by name only', () => {
    expect([...collectSecretNames(podSpec)].sort()).toEqual(['api-env', 'db-creds', 'init-env', 'proj-secret', 'regcred', 'tls-cert'])
    expect([...collectClaimNames(podSpec)]).toEqual(['data'])
  })

  it('finds the secrets a pod waits for because they do not exist', () => {
    const pod = { metadata: { namespace: 'shop' }, status: { containerStatuses: [{ state: { waiting: { reason: 'CreateContainerConfigError', message: 'secret "api-env" not found' } } }] } }
    expect(missingSecrets([pod]).get('shop')).toEqual(new Set(['api-env']))
  })

  it('reads the Proxmox storage of a volume of the Proxmox CSI driver only', () => {
    expect(parseProxmoxVolumeHandle('csi.proxmox.sinextra.dev', 'lab/pve2/local-lvm/vm-9999-pvc-1')).toEqual({ region: 'lab', node: 'pve2', storage: 'local-lvm', disk: 'vm-9999-pvc-1' })
    expect(parseProxmoxVolumeHandle('rancher.io/local-path', 'lab/pve2/local-lvm/x')).toBeNull()
    expect(parseProxmoxVolumeHandle('csi.proxmox.sinextra.dev', 'garbage')).toBeNull()
  })

  it('links a workload to its secrets, its claims and their volumes, and its autoscaler', () => {
    const resources: K8sTopologyResource[] = [workload()]
    const edges: K8sTopologyEdge[] = []
    linkPodSpecRefs({
      workloads: [{ id: 'shop/deployment/web', kind: 'deployment', name: 'web', namespace: 'shop', podSpec }],
      pods: [{ metadata: { namespace: 'shop' }, status: { containerStatuses: [{ state: { waiting: { message: 'secret "api-env" not found' } } }] } }],
      pvcs: [{ metadata: { uid: 'c1', namespace: 'shop', name: 'data' }, spec: { storageClassName: 'proxmox', volumeName: 'pv-1', resources: { requests: { storage: '1Gi' } } }, status: { phase: 'Bound', capacity: { storage: '1Gi' } } }],
      pvs: [{ metadata: { uid: 'v1', name: 'pv-1' }, spec: { csi: { driver: 'csi.proxmox.sinextra.dev', volumeHandle: 'lab/pve2/local-lvm/vm-9999-pvc-1' }, capacity: { storage: '1Gi' } }, status: { phase: 'Bound' } }],
      hpas: [{ metadata: { uid: 'h1', namespace: 'shop', name: 'web' }, spec: { scaleTargetRef: { kind: 'Deployment', name: 'web' }, minReplicas: 1, maxReplicas: 3 }, status: { currentReplicas: 2 } }],
      resources,
      edges,
    })
    const byId = Object.fromEntries(resources.map(r => [r.id, r]))
    expect(byId['shop/secret/api-env']).toMatchObject({ kind: 'secret', healthy: false, reason: 'NotFound', groupKey: 'shop/web' })
    expect(byId['shop/secret/db-creds']).toMatchObject({ kind: 'secret', healthy: true })
    expect(byId['shop/pvc/data']).toMatchObject({ kind: 'pvc', healthy: true, subline: '1Gi · proxmox' })
    expect(byId['/pv/pv-1']).toMatchObject({ kind: 'pv', healthy: true, groupKey: 'shop/web', storage: { driver: 'csi.proxmox.sinextra.dev', proxmox: { region: 'lab', node: 'pve2', storage: 'local-lvm' } }, subline: '1Gi' })
    expect(byId['shop/hpa/web']).toMatchObject({ kind: 'hpa', healthy: true, subline: '1–3 · 2' })
    expect(edges).toEqual(expect.arrayContaining([
      { source: 'shop/secret/api-env', target: 'shop/deployment/web', rel: 'configures' },
      { source: 'shop/deployment/web', target: 'shop/pvc/data', rel: 'mounts' },
      { source: 'shop/pvc/data', target: '/pv/pv-1', rel: 'claims' },
      { source: 'shop/hpa/web', target: 'shop/deployment/web', rel: 'scales' },
    ]))
  })

  it('stops at the claim when it waits for a volume, and at the volume of another driver', () => {
    const resources: K8sTopologyResource[] = [workload()]
    const edges: K8sTopologyEdge[] = []
    linkPodSpecRefs({
      workloads: [{ id: 'shop/deployment/web', kind: 'deployment', name: 'web', namespace: 'shop', podSpec: { containers: [], volumes: [{ persistentVolumeClaim: { claimName: 'pending' } }, { persistentVolumeClaim: { claimName: 'local' } }] } }],
      pods: [],
      pvcs: [
        { metadata: { uid: 'c1', namespace: 'shop', name: 'pending' }, spec: { storageClassName: 'nope', resources: { requests: { storage: '1Gi' } } }, status: { phase: 'Pending' } },
        { metadata: { uid: 'c2', namespace: 'shop', name: 'local' }, spec: { storageClassName: 'local-path', volumeName: 'pv-l' }, status: { phase: 'Bound', capacity: { storage: '2Gi' } } },
      ],
      pvs: [{ metadata: { uid: 'v2', name: 'pv-l' }, spec: { csi: undefined, hostPath: { path: '/x' }, storageClassName: 'local-path', capacity: { storage: '2Gi' } }, status: { phase: 'Bound' } }],
      hpas: [],
      resources,
      edges,
    })
    const byId = Object.fromEntries(resources.map(r => [r.id, r]))
    expect(byId['shop/pvc/pending']).toMatchObject({ healthy: false, reason: 'Pending' })
    expect(edges.filter(e => e.source === 'shop/pvc/pending')).toEqual([])
    expect(byId['/pv/pv-l']).toMatchObject({ healthy: true, subline: '2Gi · local-path' })
    expect(byId['/pv/pv-l'].storage?.proxmox).toBeUndefined()
  })

  it('shares a secret used by two apps, and leaves a workload without references alone', () => {
    const resources: K8sTopologyResource[] = [workload(), workload({ id: 'shop/deployment/api', uid: 'w2', name: 'api', groupKey: 'shop/api' }), workload({ id: 'shop/deployment/bare', uid: 'w3', name: 'bare', groupKey: 'shop/bare' })]
    const edges: K8sTopologyEdge[] = []
    const spec = { containers: [{ envFrom: [{ secretRef: { name: 'common' } }] }] }
    linkPodSpecRefs({
      workloads: [
        { id: 'shop/deployment/web', kind: 'deployment', name: 'web', namespace: 'shop', podSpec: spec },
        { id: 'shop/deployment/api', kind: 'deployment', name: 'api', namespace: 'shop', podSpec: spec },
        { id: 'shop/deployment/bare', kind: 'deployment', name: 'bare', namespace: 'shop', podSpec: { containers: [] } },
      ],
      pods: [], pvcs: [], pvs: [], hpas: [], resources, edges,
    })
    expect(resources.filter(r => r.kind === 'secret')).toEqual([expect.objectContaining({ id: 'shop/secret/common', groupKey: 'shared' })])
    expect(edges).toHaveLength(2)
  })

  it('ignores a workload that is not on the graph, like a ReplicaSet folded into its Deployment', () => {
    const resources: K8sTopologyResource[] = [workload()]
    const edges: K8sTopologyEdge[] = []
    const spec = { containers: [{ envFrom: [{ secretRef: { name: 'env' } }] }], volumes: [{ persistentVolumeClaim: { claimName: 'data' } }] }
    linkPodSpecRefs({
      workloads: [
        { id: 'shop/deployment/web', kind: 'deployment', name: 'web', namespace: 'shop', podSpec: spec },
        { id: 'shop/replicaset/web-1', kind: 'replicaset', name: 'web-1', namespace: 'shop', podSpec: spec },
      ],
      pods: [], pvcs: [], pvs: [], hpas: [], resources, edges,
    })
    expect(resources.filter(r => r.kind !== 'deployment').map(r => [r.kind, r.groupKey])).toEqual([['secret', 'shop/web'], ['pvc', 'shop/web']])
    expect(edges.every(e => !e.source.includes('replicaset') && !e.target.includes('replicaset'))).toBe(true)
  })

  it('reads the Secrets of CSI, storage plugin volumes too', () => {
    const names = collectSecretNames({ volumes: [
      { csi: { driver: 'd', nodePublishSecretRef: { name: 'csi-s' } } },
      { cephfs: { secretRef: { name: 'ceph-s' } } }, { rbd: { secretRef: { name: 'rbd-s' } } }, { iscsi: { secretRef: { name: 'iscsi-s' } } },
      { azureFile: { secretName: 'az-s' } }, { flexVolume: { secretRef: { name: 'flex-s' } } },
    ] })
    expect([...names].sort()).toEqual(['az-s', 'ceph-s', 'csi-s', 'flex-s', 'iscsi-s', 'rbd-s'])
  })

  it('draws a claim it could not read as unknown, not missing', () => {
    const resources: K8sTopologyResource[] = [workload()]
    const edges: K8sTopologyEdge[] = []
    linkPodSpecRefs({ workloads: [{ id: 'shop/deployment/web', kind: 'deployment', name: 'web', namespace: 'shop', podSpec: { volumes: [{ persistentVolumeClaim: { claimName: 'data' } }] } }], pods: [], pvcs: [], pvs: [], hpas: [], resources, edges, claimsIncomplete: true })
    expect(resources.find(r => r.kind === 'pvc')).toMatchObject({ healthy: true, incomplete: true })
    expect(resources.find(r => r.kind === 'pvc')!.reason).toBeUndefined()
  })

  it('takes the claims of the pods as well as of the template', () => {
    const resources: K8sTopologyResource[] = [workload()]
    const edges: K8sTopologyEdge[] = []
    linkPodSpecRefs({ workloads: [{ id: 'shop/deployment/web', kind: 'deployment', name: 'web', namespace: 'shop', podSpec: { containers: [] }, podSpecs: [{ volumes: [{ persistentVolumeClaim: { claimName: 'data-web-0' } }] }] }], pods: [], pvcs: [], pvs: [], hpas: [], resources, edges })
    expect(resources.map(r => r.id)).toContain('shop/pvc/data-web-0')
  })
})

