import { describe, expect, it } from 'vitest'

import { cephSetupStep, osdHostCount } from './setupProgress'

/*
   ui#1450: a cluster where Ceph is initialized but holds no data yet. The
   cockpit offers to finish its setup at the first step still missing.
*/

const inv = (osds: { host: string }[], pools: string[]) => ({
  osds: { total: osds.length, list: osds },
  pools: { total: pools.length, list: pools.map(name => ({ name })) },
})

describe('cephSetupStep', () => {
  it('asks for OSDs first, then for a pool, then nothing', () => {
    expect(cephSetupStep(inv([], []))).toBe('osd')
    expect(cephSetupStep(inv([{ host: 'pve1' }], []))).toBe('pool')
    expect(cephSetupStep(inv([{ host: 'pve1' }], ['vm-pool']))).toBeNull()
  })

  it('does not count the pools Ceph creates for itself (.mgr)', () => {
    expect(cephSetupStep(inv([{ host: 'pve1' }], ['.mgr']))).toBe('pool')
  })

  it('says nothing before the inventory is read', () => {
    expect(cephSetupStep(null)).toBeNull()
  })
})

describe('osdHostCount', () => {
  it('counts the distinct hosts holding an OSD', () => {
    expect(osdHostCount(inv([{ host: 'pve1' }, { host: 'pve1' }, { host: 'pve2' }], []))).toBe(2)
    expect(osdHostCount(null)).toBe(0)
  })
})
