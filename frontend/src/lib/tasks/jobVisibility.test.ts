import { expect, it } from 'vitest'

import type { RbacInfraScope } from '@/lib/rbac/infraScope'

import { isJobInRbacScope } from './jobVisibility'

const scope = (over: Partial<RbacInfraScope> = {}): RbacInfraScope => ({ fullConnections: new Set(['c1']), nodesByConnection: new Map(), guestDerived: false, ...over })
const idOf = (ref: string) => (ref === 'Cluster 1' ? 'c1' : ref)
const seen = (type: string, metadata: object | undefined, s: RbacInfraScope | null = scope()) => isJobInRbacScope({ type, metadata }, s, idOf)

it('leaves every row to a caller nothing narrows, and the host drains to their own check', () => {
  expect(seen('rolling_update', undefined, null)).toBe(true)
  expect(seen('host_drain', { connectionId: 'c2' })).toBe(true)
})

it('shows an operation on whole clusters when every one it names is granted', () => {
  expect(seen('rolling_update', { connectionId: 'c1' })).toBe(true)
  expect(seen('rolling_update', { connectionId: 'c2' })).toBe(false)
  expect(seen('replication', { sourceCluster: 'Cluster 1', targetCluster: 'c1' })).toBe(true)
  expect(seen('replication', { sourceCluster: 'c1', targetCluster: 'c2' })).toBe(false)
  expect(seen('rolling_update', {})).toBe(false)
})

it('shows the move of one guest from its cluster, one of its nodes or the guest', () => {
  const node = scope({ fullConnections: new Set(), nodesByConnection: new Map([['c1', new Set(['n2'])]]) })
  expect(seen('drs', { connectionId: 'c1', vmid: 100 })).toBe(true)
  expect(seen('drs', { connectionId: 'c1', vmid: 100, sourceNode: 'n1', targetNode: 'n2' }, node)).toBe(true)
  expect(seen('drs', { connectionId: 'c1', vmid: 100, sourceNode: 'n1', targetNode: 'n3' }, node)).toBe(false)
  expect(seen('migration', { connectionId: 'c2', targetVmid: 100 })).toBe(false)
  expect(seen('migration', {})).toBe(false)
})
