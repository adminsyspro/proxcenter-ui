import { describe, expect, it } from 'vitest'

import { fillVmids, nextFreeVmid } from './vmids'

describe('fillVmids', () => {
  it('gives the nodes still without a VMID the next free ones, in order', () => {
    const out = fillVmids({ controlPlane: [{ ip: '', vmid: 0 }], workers: [{ ip: '', vmid: 0 }] }, 126)
    expect(out.controlPlane[0].vmid).toBe(126)
    expect(out.workers[0].vmid).toBe(127)
    expect(out.next).toBe(128)
  })

  it('keeps a VMID already set and skips it', () => {
    const out = fillVmids({ controlPlane: [{ ip: '', vmid: 126 }, { ip: '', vmid: 0 }], workers: [] }, 126)
    expect(out.controlPlane.map(n => n.vmid)).toEqual([126, 127])
    expect(out.next).toBe(128)
  })

  // Proxmox gives the lowest free VMID; the ones after it may be held by
  // other guests of the cluster (seen on the lab: 129-132 by another user).
  it('skips the VMIDs other guests of the Proxmox cluster hold', () => {
    const out = fillVmids({ controlPlane: [{ ip: '', vmid: 0 }, { ip: '', vmid: 0 }], workers: [] }, 128, [129, 130])
    expect(out.controlPlane.map(n => n.vmid)).toEqual([128, 131])
    expect(out.next).toBe(132)
  })
})

describe('nextFreeVmid', () => {
  it('is the first VMID from the one given that no guest holds', () => {
    expect(nextFreeVmid(129, new Set([129, 130, 132]))).toBe(131)
    expect(nextFreeVmid(140, new Set([129]))).toBe(140)
  })
})
