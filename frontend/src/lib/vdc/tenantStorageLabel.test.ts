import { describe, expect, it } from 'vitest'

import { tenantStorageLabel } from './tenantStorageLabel'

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
})
