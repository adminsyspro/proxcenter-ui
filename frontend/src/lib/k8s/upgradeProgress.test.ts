import { describe, expect, it } from 'vitest'
import type { ProvisionLogLine, WorkerLayout } from '@/lib/k8s/provisionOrchestrator'
import { readUpgrade } from './upgradeProgress'

const node = (name: string, ip: string) => ({ name, ip, vmid: 100 })
const LAYOUT = {
  controlPlane: [node('test-manu-cp-1', '10.42.0.160'), node('test-manu-cp-2', '10.42.0.161')],
  workers: [node('test-manu-worker-1', '10.42.0.164')],
  gateway: '10.42.0.1', subnetPrefix: 24, workerCores: 2, workerMemory: 4096, workerDisk: 20, changeable: true,
} as WorkerLayout

let n = 0
const line = (message: string, level = 'info'): ProvisionLogLine => ({ level, message, createdAt: `2026-12-08T06:${String(30 + n++).padStart(2, '0')}:00Z` })
/** As the orchestrator gives them: most recent first. */
const recentFirst = (lines: ProvisionLogLine[]) => [...lines].reverse()

describe('readUpgrade', () => {
  it('has nothing to say about a run with no upgrade', () => {
    expect(readUpgrade(recentFirst([line('Apply complete!'), line('Workers changed')]), LAYOUT, false)).toBeNull()
  })

  it('follows the nodes of a running upgrade in order, the node in progress, and only the upgrade\'s lines', () => {
    n = 0
    const logs = [
      line('Plan: 2 to add, 0 to change, 0 to destroy.'),
      line('Upgrading from v1.37.2+k3s1 to v1.37.3+k3s1, 3 nodes one by one'),
      line('Cordoning test-manu-cp-1'),
      line('Installing v1.37.3+k3s1 on test-manu-cp-1'),
      line('test-manu-cp-1 runs v1.37.3+k3s1'),
      line('Cordoning test-manu-cp-2'),
      line('Installing v1.37.3+k3s1 on test-manu-cp-2'),
    ]
    const u = readUpgrade(recentFirst(logs), LAYOUT, false)!
    expect(u.from).toBe('v1.37.2+k3s1')
    expect(u.target).toBe('v1.37.3+k3s1')
    expect(u.startedAt).toBe(logs[1].createdAt)
    expect(u.endedAt).toBeNull()
    expect(u.current).toBe('test-manu-cp-2')
    expect(u.nodes.map(x => [x.name, x.role, x.step])).toEqual([
      ['test-manu-cp-1', 'control-plane', 'done'],
      ['test-manu-cp-2', 'control-plane', 'installing'],
      ['test-manu-worker-1', 'worker', 'waiting'],
    ])
    expect(u.nodes[0].at).toBe(logs[4].createdAt)
    expect(u.lines.map(l => l.message)).toEqual(logs.slice(1).map(l => l.message))
  })

  it('reads a worker being drained, a node already on the target, and the end', () => {
    n = 0
    const logs = [
      line('Upgrading from v1.37.2+k3s1 to v1.37.3+k3s1, 3 nodes one by one'),
      line('test-manu-cp-1 already runs v1.37.3+k3s1'),
      line('Cordoning test-manu-cp-2'),
      line('test-manu-cp-2 runs v1.37.3+k3s1'),
      line('Draining test-manu-worker-1'),
    ]
    const running = readUpgrade(recentFirst(logs), LAYOUT, false)!
    expect(running.current).toBe('test-manu-worker-1')
    expect(running.nodes.map(x => x.step)).toEqual(['skipped', 'done', 'draining'])

    const ended = readUpgrade(recentFirst([...logs, line('test-manu-worker-1 runs v1.37.3+k3s1'), line('Upgrade complete: every node runs v1.37.3+k3s1')]), LAYOUT, false)!
    expect(ended.current).toBeNull()
    expect(ended.endedAt).not.toBeNull()
    expect(ended.nodes.every(x => x.step === 'done' || x.step === 'skipped')).toBe(true)
  })

  it('marks the node in progress as failed when the run ended on an error', () => {
    n = 0
    const logs = [
      line('Upgrading from v1.37.2+k3s1 to v1.37.3+k3s1, 3 nodes one by one'),
      line('Cordoning test-manu-cp-1'),
      line('Installing v1.37.3+k3s1 on test-manu-cp-1'),
      line('upgrade failed: install v1.37.3+k3s1 on test-manu-cp-1: exit status 1', 'error'),
    ]
    const u = readUpgrade(recentFirst(logs), LAYOUT, true)!
    expect(u.current).toBeNull()
    expect(u.nodes[0].step).toBe('failed')
    expect(u.nodes[1].step).toBe('waiting')
    expect(u.endedAt).toBe(logs[3].createdAt)
  })

  it('keeps only the last upgrade of a run upgraded twice', () => {
    n = 0
    const logs = [
      line('Upgrading from v1.36.0+k3s1 to v1.37.2+k3s1, 3 nodes one by one'),
      line('Upgrade complete: every node runs v1.37.2+k3s1'),
      line('Upgrading from v1.37.2+k3s1 to v1.37.3+k3s1, 3 nodes one by one'),
    ]
    const u = readUpgrade(recentFirst(logs), LAYOUT, false)!
    expect(u.from).toBe('v1.37.2+k3s1')
    expect(u.lines).toHaveLength(1)
    expect(u.endedAt).toBeNull()
  })

  it('gives a Talos upgrade its journal only, with no per-node steps', () => {
    n = 0
    const u = readUpgrade(recentFirst([
      line('Upgrading from v1.36.1 to v1.37.0 with talosctl upgrade-k8s, 3 nodes'),
      line('> "cp-1": pre-pulling registry.k8s.io/kube-apiserver:v1.37.0'),
    ]), LAYOUT, false)!
    expect(u.nodes).toEqual([])
    expect(u.current).toBeNull()
    expect(u.lines).toHaveLength(2)
  })
})
