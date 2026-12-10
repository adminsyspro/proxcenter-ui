import { describe, expect, it } from 'vitest'
import { fleetOverview, podPhases, type OverviewCluster } from './fleetOverview'
import type { FleetProblem } from './fleet'

const cluster = (id: string, over: Partial<OverviewCluster> = {}): OverviewCluster => ({
  id, name: id, distro: 'k3s', source: 'deployed', version: 'v1.37.2+k3s1', healthState: 'healthy',
  healthDetail: { nodesReady: 1, nodesTotal: 1 }, proxmoxConnectionId: 'pve-prod', ...over,
})
const util = (cpuUsedMilli: number, cpuAllocMilli: number, memUsedBytes: number, memAllocBytes: number) => ({
  cpuUsedMilli, cpuAllocMilli, memUsedBytes, memAllocBytes,
  cpuPct: Math.round((cpuUsedMilli / cpuAllocMilli) * 100), memPct: Math.round((memUsedBytes / memAllocBytes) * 100),
})
const pods = (running: number, pending = 0, failed = 0) => ({ count: running + pending + failed, running, pending, failed })
const problem = (clusterId: string, severity: 'critical' | 'warning', name: string, reason = 'crashLoop', lastSeen = '2026-12-10T10:00:00Z'): FleetProblem => ({
  clusterId, clusterName: clusterId, key: name, kind: 'pod', name, reason, reasons: [reason], severity, pods: 1,
  firstSeen: lastSeen, lastSeen, alerted: false,
})

describe('fleetOverview', () => {
  const clusters = [
    cluster('a', { healthDetail: { nodesReady: 3, nodesTotal: 4 } }),
    cluster('b', { healthState: 'degraded', version: 'v1.37.3+k3s1' }),
    cluster('c', { healthState: 'unreachable', distro: 'kubeadm', source: 'imported', version: 'v1.37.3', proxmoxConnectionId: null, healthDetail: null }),
    cluster('d', { healthState: 'stale', proxmoxConnectionId: 'pve-dr', healthDetail: { nodesReady: 2, nodesTotal: 2 } }),
  ]
  const o = fleetOverview({
    clusters,
    util: { a: util(1000, 4000, 2, 8), b: util(900, 1000, 1, 10), c: null },
    pods: { a: pods(18, 1, 1), b: pods(5), c: null, d: pods(6, 1) },
    problems: [problem('a', 'warning', 'w1', 'restarting'), problem('b', 'critical', 'c1'), problem('a', 'critical', 'c2', 'crashLoop', '2026-12-10T11:00:00Z')],
    connectionNames: { 'pve-prod': 'PVE-PROD', 'pve-dr': 'PVE-DR' },
  })

  it('counts the clusters by state, the nodes ready and the pods by phase', () => {
    expect(o.clusters).toEqual({ total: 4, healthy: 1, degraded: 2, unreachable: 1 })
    expect(o.nodes).toEqual({ ready: 6, total: 7 })
    expect(o.pods).toEqual({ count: 32, running: 29, pending: 2, failed: 1, clusters: 3 })
  })

  it('counts the problems, the clusters they touch and their causes, the gravest and latest first', () => {
    expect(o.problems).toEqual({ critical: 2, warning: 1, clusters: 2 })
    expect(o.topProblems.map(p => p.name)).toEqual(['c2', 'c1', 'w1'])
    expect(o.reasons).toEqual([{ reason: 'crashLoop', count: 2, critical: true }, { reason: 'restarting', count: 1, critical: false }])
  })

  it('adds up the capacity of the clusters measured', () => {
    expect(o.capacity).toEqual({ cpuUsedMilli: 1900, cpuAllocMilli: 5000, memUsedBytes: 3, memAllocBytes: 18, cpuPct: 38, memPct: 17, clusters: 2 })
  })

  it('gives one tile per cluster, those in trouble first', () => {
    expect(o.tiles.map(x => x.id)).toEqual(['c', 'b', 'd', 'a'])
    expect(o.tiles.find(x => x.id === 'a')).toEqual({
      id: 'a', name: 'a', distro: 'k3s', version: 'v1.37.2+k3s1', healthState: 'healthy', nodesReady: 3, nodesTotal: 4,
      pods: 20, cpuPct: 25, memPct: 25, critical: 1, warning: 1, host: 'PVE-PROD',
    })
    expect(o.tiles.find(x => x.id === 'c')).toMatchObject({ pods: null, cpuPct: null, memPct: null, host: null, nodesTotal: null })
  })

  it('groups the versions, the sources and the Proxmox hosts', () => {
    expect(o.versions).toEqual([
      { version: 'v1.37.3', count: 2, distros: ['k3s', 'kubeadm'] },
      { version: 'v1.37.2', count: 2, distros: ['k3s'] },
    ])
    expect(o.sources).toEqual({ deployed: 3, imported: 1 })
    expect(o.hosting).toEqual([
      { name: 'PVE-PROD', clusters: 2, nodes: 5 },
      { name: 'PVE-DR', clusters: 1, nodes: 2 },
      { name: null, clusters: 1, nodes: 0 },
    ])
  })

  it('has no capacity before any cluster is measured', () => {
    const empty = fleetOverview({ clusters: [cluster('a')], util: {}, pods: {}, problems: null, connectionNames: {} })
    expect(empty.capacity).toBeNull()
    expect(empty.pods).toEqual({ count: 0, running: 0, pending: 0, failed: 0, clusters: 0 })
    expect(empty.problems).toEqual({ critical: 0, warning: 0, clusters: 0 })
    expect(empty.hosting).toEqual([{ name: 'pve-prod', clusters: 1, nodes: 1 }])
  })
})

describe('podPhases', () => {
  it('counts the pods of a list by phase', () => {
    const item = (phase: string) => ({ summary: { phase } })
    expect(podPhases([item('Running'), item('Running'), item('Pending'), item('Failed'), item('Succeeded'), item('Unknown')]))
      .toEqual({ count: 6, running: 2, pending: 1, failed: 1 })
  })
})
