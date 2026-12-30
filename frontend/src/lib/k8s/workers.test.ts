import { describe, it, expect } from 'vitest'
import { proposeAddresses, nextWorkerNames, planWorkers, skipTakenVmids, MAX_WORKERS_PER_CHANGE } from './workers'
import type { WorkerLayout } from './provisionOrchestrator'

const layout: WorkerLayout = {
  controlPlane: [{ name: 'dev-cp-1', ip: '10.42.0.87', vmid: 98511 }],
  workers: [{ name: 'dev-worker-1', ip: '10.42.0.88', vmid: 98512 }],
  gateway: '10.42.0.1',
  subnetPrefix: 24,
  workerCores: 2,
  workerMemory: 2048,
  workerDisk: 12,
  changeable: true,
}

describe('proposeAddresses', () => {
  it('follows the highest node address and VMID', () => {
    expect(proposeAddresses(layout, 2)).toEqual([{ ip: '10.42.0.89', vmid: 98513 }, { ip: '10.42.0.90', vmid: 98514 }])
  })
  it('skips the gateway, the virtual IP and addresses already taken', () => {
    const l = { ...layout, controlPlaneVip: '10.42.0.89' }
    expect(proposeAddresses(l, 1, ['10.42.0.90'])).toEqual([{ ip: '10.42.0.91', vmid: 98513 }])
  })
  // Another user of the Proxmox cluster may hold the VMIDs after the cluster's.
  it('skips the VMIDs other guests of the Proxmox cluster hold', () => {
    expect(proposeAddresses(layout, 2, [], [98513, 98515])).toEqual([{ ip: '10.42.0.89', vmid: 98514 }, { ip: '10.42.0.90', vmid: 98516 }])
  })
  it('stops at the end of the subnet', () => {
    const l = { ...layout, workers: [{ name: 'dev-worker-1', ip: '10.42.0.253', vmid: 98512 }] }
    expect(proposeAddresses(l, 3)).toEqual([{ ip: '10.42.0.254', vmid: 98513 }])
  })
  it('ignores an unreadable address', () => {
    const l = { ...layout, workers: [{ name: 'dev-worker-1', ip: 'not-an-ip', vmid: 98512 }] }
    expect(proposeAddresses(l, 1)).toEqual([{ ip: '10.42.0.88', vmid: 98513 }])
  })
})

describe('nextWorkerNames', () => {
  it('continues after the highest worker number', () => {
    const l = { ...layout, workers: [...layout.workers, { name: 'dev-worker-4', ip: '10.42.0.92', vmid: 98515 }] }
    expect(nextWorkerNames('dev', l, 2)).toEqual(['dev-worker-5', 'dev-worker-6'])
  })
  it('starts at 1 on a cluster without workers', () => {
    expect(nextWorkerNames('dev', { ...layout, workers: [] }, 1)).toEqual(['dev-worker-1'])
  })
})

describe('planWorkers', () => {
  it('adds named workers and keeps the others', () => {
    const p = planWorkers('dev', layout, [{ ip: '10.42.0.89', vmid: 98513 }], [])
    expect(p.ok && p.workers.map(w => w.name)).toEqual(['dev-worker-1', 'dev-worker-2'])
    expect(p.ok && p.added).toEqual([{ name: 'dev-worker-2', ip: '10.42.0.89', vmid: 98513 }])
  })
  it('gives a new worker its own sizing, leaving the kept ones as deployed', () => {
    const p = planWorkers('dev', layout, [{ ip: '10.42.0.89', vmid: 98513, cores: 8, memory: 16384, disk: 100 }], [])
    expect(p.ok && p.added).toEqual([{ name: 'dev-worker-2', ip: '10.42.0.89', vmid: 98513, cores: 8, memory: 16384, disk: 100 }])
    expect(p.ok && p.workers[0]).toEqual(layout.workers[0])
  })
  it('removes a worker', () => {
    const p = planWorkers('dev', layout, [], ['dev-worker-1'])
    expect(p.ok && p.workers).toEqual([])
  })
  it('refuses removing a control plane node, an empty change and too many workers', () => {
    expect(planWorkers('dev', layout, [], ['dev-cp-1'])).toEqual({ ok: false, error: 'not_a_worker' })
    expect(planWorkers('dev', layout, [], [])).toEqual({ ok: false, error: 'nothing_to_change' })
    const many = Array.from({ length: MAX_WORKERS_PER_CHANGE + 1 }, (_, i) => ({ ip: `10.42.0.${100 + i}`, vmid: 99000 + i }))
    expect(planWorkers('dev', layout, many, [])).toEqual({ ok: false, error: 'too_many' })
  })
})

describe('proposeAddresses with reserved ranges', () => {
  it('skips the MetalLB range of the cluster', () => {
    const l = { ...layout, reservedRanges: [{ first: '10.42.0.89', last: '10.42.0.93' }] }
    expect(proposeAddresses(l, 2)).toEqual([{ ip: '10.42.0.94', vmid: 98513 }, { ip: '10.42.0.95', vmid: 98514 }])
  })
})

describe('skipTakenVmids', () => {
  // The cluster's VMIDs arrive once the dialog is open: the rows proposed
  // before move off a VMID another guest holds, the others keep theirs.
  it('moves a row off a VMID held elsewhere, after every VMID in use', () => {
    const rows = [{ ip: 'a', vmid: 129 }, { ip: 'b', vmid: 140 }, { ip: 'c', vmid: 130 }]
    expect(skipTakenVmids(rows, [129, 130, 131, 132])).toEqual([{ ip: 'a', vmid: 133 }, { ip: 'b', vmid: 140 }, { ip: 'c', vmid: 134 }])
  })
  it('leaves the rows alone when nothing they use is taken', () => {
    const rows = [{ ip: 'a', vmid: 129 }]
    expect(skipTakenVmids(rows, [1, 2])).toBe(rows)
  })
})

