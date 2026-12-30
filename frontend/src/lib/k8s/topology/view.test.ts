import { describe, expect, it } from 'vitest'
import type { K8sTopologyData, K8sTopologyResource } from '@/lib/k8s/topologyTypes'
import { applyView, defaultCollapsed, isDegraded, isUnhealthy, linkedEdges, regroup, searchMatches, troublePath } from './view'

const res = (id: string, kind: string, ns: string | undefined, groupKey: string, over: Partial<K8sTopologyResource> = {}): K8sTopologyResource =>
  ({ id, uid: id, kind: kind as never, name: id.split('/').pop()!, namespace: ns, groupKey, healthy: true, ...over })

function cluster(): K8sTopologyData {
  return {
    namespaceMode: 'all',
    namespace: null,
    groups: [
      { key: 'shop/web', label: 'web', namespace: 'shop', count: 5 },
      { key: 'shop/db', label: 'db', namespace: 'shop', count: 1 },
      { key: 'kube-system/dns', label: 'dns', namespace: 'kube-system', count: 1 },
    ],
    resources: [
      res('shop/ingress/web', 'ingress', 'shop', 'shop/web'),
      res('shop/svc/web', 'service', 'shop', 'shop/web'),
      res('shop/deployment/web', 'deployment', 'shop', 'shop/web'),
      res('shop/podGroup/web', 'podGroup', 'shop', 'shop/web', { podCount: 3, healthyCount: 2, healthy: false, reason: 'CrashLoopBackOff' }),
      res('shop/pvc/data', 'pvc', 'shop', 'shop/web'),
      res('/pv/pv-1', 'pv', undefined, 'shop/web'),
      res('shop/statefulset/db', 'statefulset', 'shop', 'shop/db'),
      res('kube-system/deployment/dns', 'deployment', 'kube-system', 'kube-system/dns'),
    ],
    edges: [
      { source: 'shop/ingress/web', target: 'shop/svc/web', rel: 'routes' },
      { source: 'shop/svc/web', target: 'shop/deployment/web', rel: 'selects' },
      { source: 'shop/deployment/web', target: 'shop/podGroup/web', rel: 'owns' },
      { source: 'shop/deployment/web', target: 'shop/pvc/data', rel: 'mounts' },
      { source: 'shop/pvc/data', target: '/pv/pv-1', rel: 'claims' },
    ],
    infra: { bridgeStatus: 'enabled', external: false, hosts: [], k8sNodes: [] },
    meta: { truncated: false, perKind: {}, correlation: {} as never },
  }
}

describe('topology view', () => {
  it('frames the cluster by namespace, a volume in the namespace of its claim', () => {
    const d = regroup(cluster(), 'namespace')
    expect(d.groups.map(g => [g.key, g.label, g.count])).toEqual([['ns:kube-system', 'kube-system', 1], ['ns:shop', 'shop', 7]])
    expect(d.resources.find(r => r.id === '/pv/pv-1')!.groupKey).toBe('ns:shop')
  })

  it('keeps the apps as frames, or puts everything in one', () => {
    expect(regroup(cluster(), 'app').groups.map(g => g.key)).toEqual(['shop/web', 'shop/db', 'kube-system/dns'])
    const one = regroup(cluster(), 'none')
    expect(one.groups).toEqual([{ key: '__all', label: '', count: 8 }])
    expect(new Set(one.resources.map(r => r.groupKey))).toEqual(new Set(['__all']))
  })

  it('folds the healthy frames of a large cluster, keeps the troubled ones and a small cluster open', () => {
    const d = regroup(cluster(), 'app')
    expect(defaultCollapsed(d, 2)).toEqual(new Set(['shop/db', 'kube-system/dns']))
    expect(defaultCollapsed(d)).toEqual(new Set())
  })

  it('takes the resources of a folded frame off the graph and sums them up', () => {
    const d = regroup(cluster(), 'namespace')
    const v = applyView(d, { collapsed: new Set(['ns:shop']) })
    expect(v.data.resources.map(r => r.id)).toEqual(['kube-system/deployment/dns'])
    expect(v.data.edges).toEqual([])
    expect(v.summaries.get('ns:shop')).toEqual({ total: 7, unhealthy: 1, degraded: 0, kindCounts: { ingress: 1, service: 1, deployment: 1, podGroup: 1, pvc: 1, pv: 1, statefulset: 1 } })
  })

  it('keeps the kinds asked for, and only the network path in flow mode', () => {
    const d = regroup(cluster(), 'namespace')
    expect(applyView(d, { kinds: new Set(['deployment', 'service']) }).data.edges).toEqual([{ source: 'shop/svc/web', target: 'shop/deployment/web', rel: 'selects' }])
    const flow = applyView(d, { flow: true }).data
    expect(flow.resources.map(r => r.kind).sort()).toEqual(['deployment', 'deployment', 'ingress', 'podGroup', 'service', 'statefulset'])
    expect(flow.edges.map(e => e.rel)).toEqual(['routes', 'selects', 'owns'])
  })

  it('finds resources by name, kind or namespace, and the frames to open', () => {
    const d = regroup(cluster(), 'namespace')
    expect(searchMatches(d, 'data')).toEqual({ ids: new Set(['shop/pvc/data']), groups: new Set(['ns:shop']) })
    expect(searchMatches(d, 'statefulset').ids).toEqual(new Set(['shop/statefulset/db']))
    expect(searchMatches(d, '  ').ids.size).toBe(0)
  })

  it('names the links of a resource, both ways', () => {
    expect(linkedEdges(cluster().edges, 'shop/deployment/web')).toEqual(new Set([
      'shop/svc/web->shop/deployment/web', 'shop/deployment/web->shop/podGroup/web', 'shop/deployment/web->shop/pvc/data',
    ]))
  })

  it('traces the way in to a failing pod group, not what it mounts or reads', () => {
    expect(troublePath(cluster())).toEqual(new Set([
      'shop/deployment/web->shop/podGroup/web', 'shop/svc/web->shop/deployment/web', 'shop/ingress/web->shop/svc/web',
    ]))
    const healthy = cluster()
    healthy.resources = healthy.resources.map(r => ({ ...r, healthy: true, reason: undefined }))
    expect(troublePath(healthy).size).toBe(0)
  })

  it('tells a failure from a pod still starting, and a running Job from a failed one', () => {
    expect(isUnhealthy(res('a', 'podGroup', 'a', 'g', { podCount: 2, healthyCount: 1, healthy: true, reason: 'ContainerCreating' }))).toBe(false)
    expect(isDegraded(res('a', 'podGroup', 'a', 'g', { podCount: 2, healthyCount: 1, healthy: true, reason: 'ContainerCreating' }))).toBe(true)
    expect(isUnhealthy(res('j', 'podGroup', 'a', 'g', { podCount: 1, healthyCount: 0, active: 1, failed: 0, completed: 0 }))).toBe(false)
    expect(isUnhealthy(res('j', 'podGroup', 'a', 'g', { podCount: 2, healthyCount: 1, active: 0, failed: 1, completed: 1 }))).toBe(false)
    expect(isUnhealthy(res('j', 'podGroup', 'a', 'g', { podCount: 1, healthyCount: 0, active: 0, failed: 1, completed: 0 }))).toBe(true)
    expect(isDegraded(res('j', 'podGroup', 'a', 'g', { podCount: 1, healthyCount: 0, active: 1, failed: 0, completed: 0 }))).toBe(false)
  })

  it('never takes an application named cluster for the cluster-wide frame', () => {
    const d = cluster()
    d.resources.push(res('/pv/orphan', 'pv', undefined, 'x'))
    expect(regroup(d, 'namespace').groups.map(g => g.key)).toContain('__cluster')
  })
})

