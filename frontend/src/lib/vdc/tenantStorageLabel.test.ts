import { describe, expect, it } from 'vitest'

import { tenantStorageLabel, unnamedStorageIds } from './tenantStorageLabel'

const t = (k: string) => `t:${k}`

describe('tenantStorageLabel', () => {
  it('names a storage after its policy', () => {
    expect(tenantStorageLabel({ storage: 'ceph-nvme', policy: { name: 'Gold' } }, t)).toBe('Gold')
  })

  it('prefers the tier name the caller resolved', () => {
    expect(tenantStorageLabel({ storage: 'ceph-nvme', policy: { name: 'Gold' } }, t, 'Gold+')).toBe('Gold+')
  })

  it('gives a storage without a policy the neutral name, never its id', () => {
    expect(tenantStorageLabel({ storage: 'ceph-nvme' }, t)).toBe('t:vdc.standardStorage')
    expect(tenantStorageLabel({ storage: 'ceph-nvme', policy: { name: '' } }, t)).toBe('t:vdc.standardStorage')
  })

  it('tells apart several storages without a policy, by a number and never by their id', () => {
    const list = [{ storage: 'zfs-b' }, { storage: 'ceph', policy: { name: 'Gold' } }, { storage: 'ceph-a' }, { storage: 'nfs-c', policy: null }]
    const unnamed = unnamedStorageIds(list)

    expect(unnamed).toEqual(['ceph-a', 'nfs-c', 'zfs-b'])
    expect(list.map(s => tenantStorageLabel(s, t, undefined, unnamed))).toEqual([
      't:vdc.standardStorage 3', 'Gold', 't:vdc.standardStorage', 't:vdc.standardStorage 2',
    ])
  })

  it('leaves a single storage without a policy unnumbered', () => {
    const list = [{ storage: 'ceph' }, { storage: 'fast', policy: { name: 'Gold' } }]

    expect(tenantStorageLabel(list[0], t, undefined, unnamedStorageIds(list))).toBe('t:vdc.standardStorage')
  })

  it('takes the caller word for what has a name', () => {
    expect(unnamedStorageIds([{ storage: 'a' }, { storage: 'b' }], s => s.storage === 'a')).toEqual(['b'])
  })
})
