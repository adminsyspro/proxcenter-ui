import { describe, expect, it } from 'vitest'
import type { ResourceListItem } from '../types'
import { computeKpis } from './kpis'

const item = (kind: string, name: string, summary: Record<string, string>): ResourceListItem =>
  ({ kind, name, uid: name, createdAt: '', summary })

const nodes = [
  item('node', 'cp', { ready: 'True', version: 'v1.37.2+k3s1' }),
  item('node', 'w1', { ready: 'True', version: 'v1.37.2+k3s1' }),
  item('node', 'w2', { ready: 'False', version: 'v1.36.9+k3s1' }),
]
const pods = [
  item('pod', 'a', { phase: 'Running' }), item('pod', 'b', { phase: 'Running' }),
  item('pod', 'c', { phase: 'Pending' }), item('pod', 'd', { phase: 'Failed' }), item('pod', 'e', { phase: 'Succeeded' }),
]

describe('computeKpis', () => {
  it('counts ready nodes and names the version most of them run', () => {
    expect(computeKpis({ nodes, pods: [], deployments: [], statefulsets: [], daemonsets: [], metrics: null }).nodes)
      .toEqual({ ready: 2, total: 3, version: 'v1.37.2+k3s1' })
  })

  it('counts pods by phase', () => {
    expect(computeKpis({ nodes: [], pods, deployments: [], statefulsets: [], daemonsets: [], metrics: null }).pods)
      .toEqual({ running: 2, total: 5, pending: 1, failed: 1, succeeded: 1 })
  })

  it('counts the workloads whose replicas are all ready, over the three kinds', () => {
    const k = computeKpis({
      nodes: [], pods: [], metrics: null,
      deployments: [item('deployment', 'web', { ready: '2/2' }), item('deployment', 'api', { ready: '0/1' })],
      statefulsets: [item('statefulset', 'db', { ready: '1/1' })],
      daemonsets: [item('daemonset', 'agent', { ready: '3/3' })],
    })
    expect(k.workloads).toEqual({ ready: 3, total: 4 })
  })

  it('gives CPU and memory from metrics-server, nothing without it', () => {
    const metrics = { nodes: [{ name: 'cp', cpuUsedMilli: 500, cpuAllocMilli: 2000, memUsedBytes: 1024, memAllocBytes: 4096 }], totalNodes: 1, reportingNodes: 1 }
    const k = computeKpis({ nodes: [], pods: [], deployments: [], statefulsets: [], daemonsets: [], metrics })
    expect(k.cpu).toEqual({ pct: 25, usedMilli: 500, allocMilli: 2000 })
    expect(k.memory).toEqual({ pct: 25, usedBytes: 1024, allocBytes: 4096 })
    const none = computeKpis({ nodes: [], pods: [], deployments: [], statefulsets: [], daemonsets: [], metrics: { nodes: [], totalNodes: 1, reportingNodes: 0, errorCode: 'metrics_unavailable' } })
    expect(none.cpu).toBeNull()
    expect(none.memory).toBeNull()
  })

  it('gives nothing for a list that could not be read, and says why the metrics are missing', () => {
    const k = computeKpis({ nodes: null, pods, deployments: [], statefulsets: null, daemonsets: [], metrics: { nodes: [], totalNodes: 0, reportingNodes: 0, errorCode: 'forbidden' } })
    expect(k.nodes).toBeNull()
    expect(k.pods?.total).toBe(5)
    expect(k.workloads).toBeNull()
    expect(k.metricsError).toBe('forbidden')
    expect(computeKpis({ nodes: [], pods: [], deployments: [], statefulsets: [], daemonsets: [], metrics: null }).metricsError).toBe('unreachable')
  })
})
