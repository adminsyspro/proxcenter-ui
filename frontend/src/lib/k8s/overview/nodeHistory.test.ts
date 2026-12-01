import { describe, expect, it } from 'vitest'
import type { NodeVm } from '../server/nodeVms'
import { batchesOf, mergeSeries, rrdPathOf } from './nodeHistory'

const vm = (node: string, vmid: number, connectionId = 'c1', pveNode = 'pve1'): NodeVm =>
  ({ node, link: 'recorded', connectionId, pveNode, vmid, type: 'qemu' })

describe('rrdPathOf', () => {
  it('names the VM graph path, or nothing for a node without a VM', () => {
    expect(rrdPathOf(vm('cp-1', 101))).toBe('/nodes/pve1/qemu/101')
    expect(rrdPathOf({ node: 'metal', link: 'none', reason: 'no_match' })).toBeNull()
  })
})

describe('batchesOf', () => {
  it('groups the paths by connection, 50 at most per call', () => {
    const many = Array.from({ length: 60 }, (_, i) => vm(`n${i}`, 100 + i))
    const batches = batchesOf([...many, vm('dr', 7, 'c2'), { node: 'metal', link: 'none', reason: 'no_match' }])
    expect(batches.map(b => [b.connectionId, b.paths.length])).toEqual([['c1', 50], ['c1', 10], ['c2', 1]])
  })
})

describe('mergeSeries', () => {
  const rows = [
    { time: 60, cpu: 0.25, mem: 512, maxmem: 2048, netin: 100, netout: 50, diskread: 10, diskwrite: 30 },
    { time: 120, cpu: 0.5, mem: 1024, maxmem: 2048, netin: 0, netout: 0, diskread: 0, diskwrite: 0 },
    { time: 180 },
  ]
  const perNode = [{ node: 'cp-1', rows }, { node: 'w-1', rows: [{ time: 60, cpu: 0.1, mem: 1, maxmem: 4 }] }]

  it('gives CPU and RAM in percent, one key per node and per time', () => {
    expect(mergeSeries(perNode, 'cpu')).toEqual([{ time: 60, 'cp-1': 25, 'w-1': 10 }, { time: 120, 'cp-1': 50 }])
    expect(mergeSeries(perNode, 'ram')).toEqual([{ time: 60, 'cp-1': 25, 'w-1': 25 }, { time: 120, 'cp-1': 50 }])
  })

  it('adds in and out for network and disk, in bytes per second', () => {
    expect(mergeSeries(perNode, 'net')).toEqual([{ time: 60, 'cp-1': 150 }, { time: 120, 'cp-1': 0 }])
    expect(mergeSeries(perNode, 'disk')).toEqual([{ time: 60, 'cp-1': 40 }, { time: 120, 'cp-1': 0 }])
  })
})
