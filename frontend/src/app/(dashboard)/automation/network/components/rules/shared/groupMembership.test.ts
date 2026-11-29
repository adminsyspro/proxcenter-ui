import { describe, expect, it } from 'vitest'

import type { VMFirewallInfo } from '@/hooks/useVMFirewallRules'
import type { GuestMembership, MicrosegSnapshot } from '@/lib/microseg/types'

import type { MembershipView } from '../../microseg/zoneModel'
import { groupMembers } from './groupMembership'

const guest = (vmid: number, tags: string[] = []): VMFirewallInfo => ({
  vmid, name: `vm-${vmid}`, node: 'pve1', type: 'qemu', status: 'running', firewallEnabled: true, optionsEnabled: true,
  nicFirewallEnabled: true, stateUnknown: false, rules: [], rulesLoaded: false, options: null, vlans: [], tags,
})

const deployed = {
  tag_prefix: 'pc-',
  zones: [{ id: 'z-db', name: 'db', state: 'enforce' }],
} as unknown as MicrosegSnapshot

const entry = (vmid: number, over: Partial<GuestMembership>): [string, GuestMembership] => [
  `c1/qemu/${vmid}`, { node: 'pve1', type: 'qemu', vmid, name: `vm-${vmid}`, zone_id: '', origin: '', selections: [], state: 'none', ...over },
]
const view = (entries: [string, GuestMembership][], over: Partial<MembershipView> = {}): MembershipView => ({ byGuest: new Map(entries), computed: true, ...over })

describe('groupMembers: the members of a zone group', () => {
  const guests = [guest(101), guest(102, ['pc-db']), guest(103, ['pc-db'])]

  it('are the guests tagged with the zone without a membership', () => {
    expect(groupMembers('pcz-db', guests, deployed).members.map(g => g.vmid)).toEqual([102, 103])
  })

  it('are the guests the orchestrator placed in the zone: a rule adds an untagged guest, an exclusion removes a tagged one', () => {
    const membership = view([
      entry(101, { zone_id: 'z-db', state: 'placed', origin: 'r1' }),
      entry(102, { zone_id: 'z-db', state: 'placed', origin: 'tag' }),
      entry(103, { state: 'excluded' }),
    ])
    const found = groupMembers('pcz-db', guests, deployed, null, null, { membership, connectionId: 'c1' })
    expect(found.members.map(g => g.vmid)).toEqual([101, 102])
    expect(found.known).toBe(true)
  })

  it('leave a guest tagged with two zones out of both on a cluster without membership', () => {
    const two = { tag_prefix: 'pc-', zones: [{ id: 'z-db', name: 'db', state: 'enforce' }, { id: 'z-app', name: 'app', state: 'observe' }] } as unknown as MicrosegSnapshot
    const both = [guest(101, ['pc-db', 'pc-app']), guest(102, ['pc-db'])]
    expect(groupMembers('pcz-db', both, two).members.map(g => g.vmid)).toEqual([102])
    expect(groupMembers('pcz-app', both, two).members).toEqual([])
  })

  it('read the tags again when the cluster membership is not computed', () => {
    const found = groupMembers('pcz-db', guests, deployed, null, null, { membership: view([], { computedClusters: new Set() }), connectionId: 'c1' })
    expect(found.members.map(g => g.vmid)).toEqual([102, 103])
  })
})
