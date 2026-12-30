import { describe, it, expect } from 'vitest'
import { countK8sNodes, registerRequested, runNodes, type QuotaRun } from './count'

const req = (cp: number, workers: number) => JSON.stringify({ controlPlane: Array(cp).fill({}), workers: Array(workers).fill({}) })
const run = (id: string, status: string, cp: number, workers: number, scaling: number | null = null): QuotaRun => ({ id, status, request: req(cp, workers), scaling })

describe('runNodes', () => {
  it('counts the control planes and workers of the request', () => {
    expect(runNodes(run('r', 'completed', 3, 2))).toBe(5)
  })
  it('while scaling, at least the target of the worker change', () => {
    expect(runNodes(run('r', 'scaling', 1, 2, 6))).toBe(6)
    expect(runNodes(run('r', 'scaling', 1, 2, 2))).toBe(3)
    expect(runNodes(run('r', 'completed', 1, 2, 9))).toBe(3)
  })
})

describe('countK8sNodes', () => {
  it('a cluster counts the highest of its health count, its swept nodes and its run', () => {
    const clusters = [
      { id: 'a', healthDetail: { nodesTotal: 3 }, provisioningRunId: null },
      { id: 'b', healthDetail: { nodesTotal: 2 }, provisioningRunId: null },
      { id: 'c', healthDetail: null, provisioningRunId: 'rc' },
    ]
    expect(countK8sNodes(clusters, new Map([['b', 4]]), [run('rc', 'completed', 1, 4)])).toBe(3 + 4 + 5)
  })
  it('adds the runs in flight or finished without a cluster row, not the failed or destroyed ones', () => {
    const runs = [run('p', 'pending', 1, 0), run('r', 'running', 1, 1), run('s', 'scaling', 1, 1, 4), run('d', 'completed', 3, 0),
      run('f', 'failed', 9, 9), run('x', 'destroying', 9, 9), run('y', 'destroyed', 9, 9)]
    expect(countK8sNodes([], new Map(), runs)).toBe(1 + 2 + 4 + 3)
  })
  it('a detached run (its cluster removed, VMs kept) counts nothing, and still counts through a cluster registered again', () => {
    const detached = { ...run('k', 'completed', 1, 2), detached: true }
    expect(countK8sNodes([], new Map(), [detached])).toBe(0)
    const clusters = [{ id: 'c', healthDetail: null, provisioningRunId: 'k' }]
    expect(countK8sNodes(clusters, new Map(), [detached])).toBe(3)
  })
  it('a registered run counts once, through its cluster', () => {
    const clusters = [{ id: 'c', healthDetail: { nodesTotal: 5 }, provisioningRunId: 'rc' }]
    expect(countK8sNodes(clusters, new Map(), [run('rc', 'completed', 1, 4)])).toBe(5)
  })
})

describe('registerRequested', () => {
  it('adds only the nodes found beyond the run, never a negative', () => {
    expect(registerRequested(5, 5)).toBe(0)
    expect(registerRequested(6, 5)).toBe(1)
    expect(registerRequested(3, 5)).toBe(0)
    expect(registerRequested(4, 0)).toBe(4)
  })
})
