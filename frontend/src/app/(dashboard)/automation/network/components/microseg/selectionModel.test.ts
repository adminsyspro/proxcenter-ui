import { describe, expect, it } from 'vitest'

import type { GuestMembership } from '@/lib/microseg/types'

import { flowsUsing, memberCount, splitMembers } from './selectionModel'
import type { MembershipView } from './zoneModel'

const entry = (vmid: number, zoneId: string, over: Partial<GuestMembership> = {}): GuestMembership => ({
  node: 'pve1', type: 'qemu', vmid, name: `vm${vmid}`, zone_id: zoneId, origin: 'tag', selections: [], state: 'placed', ...over,
})
const view = (guests: GuestMembership[], computed = true): MembershipView => ({
  byGuest: new Map(guests.map(g => [`c1/${g.type}/${g.vmid}`, g])), computed,
})
const zones = [{ id: 'on', state: 'enforce' as const }, { id: 'obs', state: 'observe' as const }, { id: 'off', state: 'disabled' as const }]
const ref = (vmid: number) => ({ node: 'pve1', type: 'qemu' as const, vmid, name: `vm${vmid}` })

describe('splitMembers', () => {
  it('keeps the guests placed in an observing or blocking zone as members, the others as outside', () => {
    const m = view([entry(1, 'on'), entry(2, 'obs'), entry(3, 'off'), entry(4, ''), entry(5, 'on', { state: 'excluded' })])
    const out = splitMembers([1, 2, 3, 4, 5].map(ref), [], m, zones, 'c1')
    expect(out.members.map(l => l.vmid)).toEqual([1, 2])
    expect(out.outside.map(l => l.vmid)).toEqual([3, 4, 5])
  })

  it('adds the guests picked by hand once, whatever the rules say', () => {
    const m = view([entry(1, 'on'), entry(2, 'off')])
    const out = splitMembers([ref(1)], [{ connection_id: '', type: 'qemu', vmid: 1, name: 'vm1' }, { connection_id: 'c1', type: 'qemu', vmid: 2, name: 'vm2' }], m, zones, 'c1')
    expect(out.members.map(l => l.vmid)).toEqual([1])
    expect(out.outside.map(l => l.vmid)).toEqual([2])
  })
})

describe('memberCount', () => {
  it('counts the guests the orchestrator puts in the group, and nothing before the inventory is read', () => {
    const m = view([entry(1, 'on', { selections: ['s1'] }), entry(2, 'on', { selections: ['s1', 's2'] }), entry(3, 'on')])
    expect(memberCount({ id: 's1' }, m)).toBe(2)
    expect(memberCount({ id: 's1' }, view([], false))).toBeNull()
  })
})

describe('flowsUsing', () => {
  it('takes the count of the refusal, else counts the flows of the draft that cite the group', () => {
    const flows = [{ src_selection_id: 's1' }, { dst_selection_id: 's1' }, {}]
    expect(flowsUsing('s1', flows, 'in use: used by 5 flow(s)')).toBe(5)
    expect(flowsUsing('s1', flows)).toBe(2)
  })
})
