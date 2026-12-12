import { describe, expect, it } from 'vitest'

import { applyPlacement, autoPlace, commonByKey, diskShortfalls, placementWarnings, primaryHost, type HostCapacity } from './placement'

const GiB = 1024 ** 3

function host(node: string, freeGiB: number, totalGiB = 64): HostCapacity {
  return { node, mem: (totalGiB - freeGiB) * GiB, maxmem: totalGiB * GiB }
}

describe('autoPlace', () => {
  it('puts each control-plane node on its own host, the freest first', () => {
    const p = autoPlace([host('pve1', 10), host('pve2', 40), host('pve3', 20)], 3, 0, 4096, 4096)
    expect(p.controlPlane).toEqual(['pve2', 'pve3', 'pve1'])
  })

  it('doubles up the control plane only when hosts run out, on the freest host left', () => {
    const p = autoPlace([host('pve1', 10), host('pve2', 40)], 3, 0, 4096, 4096)
    expect(p.controlPlane.slice(0, 2)).toEqual(['pve2', 'pve1'])
    expect(p.controlPlane[2]).toBe('pve2')
  })

  it('sends each worker to the host with the most memory left after the nodes already placed', () => {
    const p = autoPlace([host('pve1', 30), host('pve2', 30), host('pve3', 9)], 1, 3, 4096, 8192)
    // pve1 takes the control plane (26 GiB left), so the first worker goes to pve2 (30).
    expect(p.controlPlane).toEqual(['pve1'])
    expect(p.workers).toEqual(['pve2', 'pve1', 'pve2'])
  })

  it('places nothing without hosts', () => {
    expect(autoPlace([], 1, 2, 4096, 4096)).toEqual({ controlPlane: [''], workers: ['', ''] })
  })
})

describe('placementWarnings', () => {
  it('names the hosts that carry two control-plane nodes', () => {
    const hosts = [host('pve1', 40), host('pve2', 40)]
    const w = placementWarnings(hosts, { controlPlane: ['pve1', 'pve2', 'pve1'], workers: [] }, 4096, [])
    expect(w.sharedControlPlaneHosts).toEqual(['pve1'])
    expect(w.overloadedHosts).toEqual([])
  })

  it('names a host whose memory would pass 90 percent', () => {
    // pve1: 64 GiB, 8 free; two 4 GiB nodes leave 0 free.
    const hosts = [host('pve1', 8), host('pve2', 40)]
    const w = placementWarnings(hosts, { controlPlane: ['pve1'], workers: ['pve1', 'pve2'] }, 4096, [4096, 4096])
    expect(w.overloadedHosts).toEqual(['pve1'])
  })
})

describe('primaryHost', () => {
  it('is the host of the first control-plane node, else the first host chosen', () => {
    expect(primaryHost({ controlPlane: ['pve2', 'pve3'], workers: [] }, ['pve1', 'pve2'])).toBe('pve2')
    expect(primaryHost({ controlPlane: [''], workers: [] }, ['pve1'])).toBe('pve1')
    expect(primaryHost({ controlPlane: [], workers: [] }, [])).toBe('')
  })
})

describe('commonByKey', () => {
  it('keeps the entries present on every host, in the order of the first', () => {
    const a = [{ storage: 'local' }, { storage: 'local-zfs' }, { storage: 'nfs' }]
    const b = [{ storage: 'nfs' }, { storage: 'local' }]
    expect(commonByKey([a, b], s => s.storage).map(s => s.storage)).toEqual(['local', 'nfs'])
  })

  it('gives nothing for no host', () => {
    expect(commonByKey([], (s: { storage: string }) => s.storage)).toEqual([])
  })
})

describe('applyPlacement', () => {
  type N = { ip: string; pveNode?: string }
  const nodes: { controlPlane: N[]; workers: N[] } = { controlPlane: [{ ip: 'a', pveNode: 'pve9' }, { ip: 'b' }], workers: [{ ip: 'c' }] }

  it('gives every node its host from the placement', () => {
    const out = applyPlacement(nodes, { controlPlane: ['pve1', 'pve2'], workers: ['pve3'] }, false)
    expect(out.controlPlane.map(n => n.pveNode)).toEqual(['pve1', 'pve2'])
    expect(out.workers[0]).toEqual({ ip: 'c', pveNode: 'pve3' })
  })

  it('only fills the nodes without a host once the operator has placed some', () => {
    const out = applyPlacement(nodes, { controlPlane: ['pve1', 'pve2'], workers: ['pve3'] }, true)
    expect(out.controlPlane.map(n => n.pveNode)).toEqual(['pve9', 'pve2'])
  })
})

describe('diskShortfalls', () => {
  const GB = 1024 ** 3
  const zfs = (avail: number, shared = 0) => [{ storage: 'ZFS-Pool', type: 'zfspool', avail: avail * GB, shared }]

  it('names the hosts whose VM datastore cannot hold the disks placed there', () => {
    const avail = { pve2: zfs(100), pve3: zfs(20) }
    const out = diskShortfalls(avail, 'ZFS-Pool', { controlPlane: ['pve2', 'pve3'], workers: ['pve3'] }, 20, [12])
    expect(out).toEqual([{ host: 'pve3', needGiB: 32, availGiB: 20 }])
  })

  it('counts a shared datastore once for every host', () => {
    const lvm = [{ storage: 'san', type: 'lvm', avail: 50 * GB, shared: 1 }]
    const out = diskShortfalls({ pve2: lvm, pve3: lvm }, 'san', { controlPlane: ['pve2', 'pve3', 'pve3'], workers: [] }, 20, [])
    expect(out).toEqual([{ host: '', needGiB: 60, availGiB: 50 }])
  })

  it('leaves out thin datastores, which take only what the disks write', () => {
    for (const type of ['rbd', 'lvmthin', 'dir', 'nfs']) {
      const ds = [{ storage: 'ds', type, avail: 10 * GB, shared: type === 'rbd' || type === 'nfs' ? 1 : 0 }]
      expect(diskShortfalls({ pve2: ds }, 'ds', { controlPlane: ['pve2'], workers: [] }, 40, [])).toEqual([])
    }
  })

  it('says nothing when the free space is unknown', () => {
    expect(diskShortfalls({ pve2: [{ storage: 'ZFS-Pool', type: 'zfspool' }] }, 'ZFS-Pool', { controlPlane: ['pve2'], workers: [] }, 20, [])).toEqual([])
  })
})
