import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  pvcs: vi.fn(), services: vi.fn(), detect: vi.fn(), bricks: vi.fn(), manifest: vi.fn(),
}))
vi.mock('@/lib/k8s/server/client', () => ({
  buildKubeClient: () => ({ ok: true, makeApiClient: () => ({ listNamespacedPersistentVolumeClaim: m.pvcs, listNamespacedService: m.services }) }),
}))
vi.mock('@/lib/k8s/infra/detect', () => ({ detectInfra: (...a: unknown[]) => m.detect(...a) }))
vi.mock('@/lib/k8s/infra/repo', () => ({ getBricks: (...a: unknown[]) => m.bricks(...a) }))
vi.mock('@/lib/k8s/server/helm', () => ({ getHelmReleaseManifest: (...a: unknown[]) => m.manifest(...a) }))

import { readReleaseProxmox } from './releaseProxmox'

const input: any = { clusterId: 'c1', credentialVersion: 1 }
const pvc = (name: string, labels: Record<string, string> = {}) => ({ metadata: { name, namespace: 'cache', labels } })
const svc = (name: string, type: string, labels: Record<string, string> = {}, status: any = {}, ports: any[] = [{ port: 6379, protocol: 'TCP' }]) => ({ metadata: { name, labels }, spec: { type, ports }, status })
const vol = (claim: string, extra: Record<string, string> = {}) => ({ pv: `pv-${claim}`, namespace: 'cache', claim, size: '8Gi', region: 'lab', zone: 'pve1', storage: 'ZFS-Pool', volume: `vm-9999-${claim}`, ...extra })
const INSTANCE = { 'app.kubernetes.io/instance': 'redis' }

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.pvcs.mockResolvedValue({ items: [] })
  m.services.mockResolvedValue({ items: [] })
  m.bricks.mockResolvedValue([{ brick: 'csi', status: 'installed' }])
  m.detect.mockResolvedValue({ csi: 'proxcenter', metallb: 'foreign', defaultClass: 'proxmox-zfs', csiVolumes: [], nodes: [] })
  m.manifest.mockResolvedValue({ ok: true, value: '' })
})

describe('readReleaseProxmox', () => {
  it('a labelled PVC with its CSI volume: one line with storage and volume', async () => {
    m.pvcs.mockResolvedValue({ items: [pvc('data-redis-0', INSTANCE)] })
    m.detect.mockResolvedValue({ csi: 'proxcenter', metallb: 'absent', defaultClass: 'proxmox-zfs', csiVolumes: [vol('data-redis-0'), vol('data-redis-0', { namespace: 'other' })], nodes: [] })
    const r = await readReleaseProxmox(input, 't1', 'c1', 'cache', 'redis')
    expect(r).toEqual({
      volumes: [{ claim: 'data-redis-0', size: '8Gi', storage: 'ZFS-Pool', volume: 'vm-9999-data-redis-0', zone: 'pve1' }],
      addresses: [],
      csi: 'proxcenter',
      metallb: 'absent',
      defaultStorageClass: 'proxmox-zfs',
    })
    expect(m.pvcs).toHaveBeenCalledWith(expect.objectContaining({ namespace: 'cache', limit: 500 }))
    expect(m.services).toHaveBeenCalledWith(expect.objectContaining({ namespace: 'cache', limit: 500 }))
    expect(m.bricks).toHaveBeenCalledWith('t1', 'c1')
    expect(m.detect).toHaveBeenCalledTimes(1)
    expect(m.detect).toHaveBeenCalledWith(input, [{ brick: 'csi', status: 'installed' }])
  })

  it('a PVC without a CSI disk does not show; a PVC of another release is ignored', async () => {
    m.pvcs.mockResolvedValue({ items: [pvc('data-redis-0', INSTANCE), pvc('data-other-0', { 'app.kubernetes.io/instance': 'other' })] })
    m.detect.mockResolvedValue({ csi: 'proxcenter', metallb: 'absent', defaultClass: null, csiVolumes: [vol('data-other-0')], nodes: [] })
    const r = await readReleaseProxmox(input, 't1', 'c1', 'cache', 'redis')
    expect(r.volumes).toEqual([])
  })

  it('a LoadBalancer Service without an address: ip null; ClusterIP Services and other releases left out', async () => {
    m.services.mockResolvedValue({ items: [
      svc('redis-master', 'LoadBalancer', INSTANCE, {}, [{ port: 6379, protocol: 'TCP' }, { port: 9121 }]),
      svc('redis-headless', 'ClusterIP', INSTANCE),
      svc('other', 'LoadBalancer', { 'app.kubernetes.io/instance': 'other' }, { loadBalancer: { ingress: [{ ip: '10.42.0.240' }] } }),
    ] })
    const r = await readReleaseProxmox(input, 't1', 'c1', 'cache', 'redis')
    expect(r.addresses).toEqual([{ service: 'redis-master', ip: null, ports: '6379/TCP, 9121/TCP' }])
  })

  it('the first ingress address; objects named in the manifest count without the label', async () => {
    m.manifest.mockResolvedValue({ ok: true, value: [
      '---', 'apiVersion: v1', 'kind: Service', 'metadata:', '  name: legacy-lb', 'spec:', '  type: LoadBalancer',
      '---', 'apiVersion: v1', 'kind: PersistentVolumeClaim', 'metadata:', '  name: legacy-data',
      '---', 'apiVersion: apps/v1', 'kind: StatefulSet', 'metadata:', '  name: legacy-db', 'spec:', '  volumeClaimTemplates:', '    - metadata:', '        name: pg',
    ].join('\n') })
    m.services.mockResolvedValue({ items: [svc('legacy-lb', 'LoadBalancer', {}, { loadBalancer: { ingress: [{ ip: '10.42.0.241' }, { ip: '10.42.0.242' }] } })] })
    m.pvcs.mockResolvedValue({ items: [pvc('legacy-data'), pvc('pg-legacy-db-0'), pvc('pg-legacy-db-x'), pvc('stranger')] })
    m.detect.mockResolvedValue({ csi: 'foreign', metallb: 'proxcenter', defaultClass: null, csiVolumes: [vol('legacy-data'), vol('pg-legacy-db-0'), vol('pg-legacy-db-x'), vol('stranger')], nodes: [] })
    const r = await readReleaseProxmox(input, 't1', 'c1', 'cache', 'redis')
    expect(r.addresses).toEqual([{ service: 'legacy-lb', ip: '10.42.0.241', ports: '6379/TCP' }])
    expect(r.volumes.map(v => v.claim)).toEqual(['legacy-data', 'pg-legacy-db-0'])
    expect(r).toMatchObject({ csi: 'foreign', metallb: 'proxcenter' })
  })

  it('an unreadable manifest falls back on the labels; an unreadable cluster throws', async () => {
    m.manifest.mockResolvedValue({ ok: false, errorCode: 'not_found' })
    m.pvcs.mockResolvedValue({ items: [pvc('d', INSTANCE)] })
    m.detect.mockResolvedValue({ csi: 'proxcenter', metallb: 'absent', defaultClass: null, csiVolumes: [vol('d')], nodes: [] })
    expect((await readReleaseProxmox(input, 't1', 'c1', 'cache', 'redis')).volumes).toHaveLength(1)
    m.pvcs.mockRejectedValueOnce(new Error('ECONNREFUSED'))
    await expect(readReleaseProxmox(input, 't1', 'c1', 'cache', 'redis')).rejects.toThrow()
  })
})
