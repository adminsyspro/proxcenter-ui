import { describe, expect, it } from 'vitest'

import type { GuestMembership, MicrosegFlow, MicrosegSuggestion, PendingMember, SuggestionKind } from '@/lib/microseg/types'

import { flowsOfZone, isEgressReady, isZoneReady, pendingOutboundOf, zoneIdOf, zoneMembers, type MembershipView, type PolicyGuest } from './zoneModel'
import { flow, zone } from './microsegTestKit'

const guest = (vmid: number, tags: string[], over: Partial<PolicyGuest> = {}): PolicyGuest => ({
  connectionId: 'c1', vmid, name: `vm${vmid}`, node: 'pve1', type: 'qemu', status: 'running', tags, ...over,
})

const placement = (vmid: number, over: Partial<GuestMembership> = {}): GuestMembership => ({
  node: 'pve1', type: 'qemu', vmid, name: `vm${vmid}`, zone_id: '', origin: '', selections: [], state: 'none', ...over,
})
const viewOf = (entries: GuestMembership[], over: Partial<MembershipView> = {}, cluster = 'c1'): MembershipView => ({
  byGuest: new Map(entries.map(e => [`${cluster}/${e.type}/${e.vmid}`, e])), computed: true, ...over,
})

describe('zoneMembers: membership from the orchestrator', () => {
  const z = zone('z1', { name: 'web' })

  it('counts a guest with no tag that a rule placed, with the rule as origin, and drops a tagged guest that is excluded', () => {
    const membership = viewOf([
      placement(100, { zone_id: 'z1', state: 'placed', origin: 'rule-7' }),
      placement(101, { zone_id: 'z1', state: 'placed', origin: 'tag' }),
      placement(102, { state: 'excluded' }),
    ])
    const members = zoneMembers(z, 'zone-', [guest(100, []), guest(101, ['zone-web']), guest(102, ['zone-web'])], [], [z], membership)
    expect(members.map(m => [m.ref.vmid, m.origin])).toEqual([[100, 'rule-7'], [101, 'tag']])
  })

  it('does not count a deferred, self-skipped, ambiguous or unknown guest even when it carries the tag', () => {
    const membership = viewOf([placement(100, { state: 'deferred' }), placement(101, { state: 'self_skipped' }), placement(102, { state: 'ambiguous' })])
    expect(zoneMembers(z, 'zone-', [guest(100, ['zone-web']), guest(101, ['zone-web']), guest(102, ['zone-web']), guest(103, ['zone-web'])], [], [z], membership)).toEqual([])
  })

  it('falls back to the tags for a cluster that is not computed, and only for that cluster', () => {
    const membership = viewOf([placement(100, { zone_id: 'z1', state: 'placed', origin: 'tag' })], { computedClusters: new Set(['c1']) })
    const members = zoneMembers(z, 'zone-', [guest(100, []), guest(100, ['zone-web'], { connectionId: 'c2' }), guest(101, ['zone-web'])], [], [z], membership)
    expect(members.map(m => [m.connectionId, m.ref.vmid, m.origin])).toEqual([['c1', 100, 'tag'], ['c2', 100, undefined]])
  })

  it('puts a double-tagged guest of a cluster without membership in no zone, in both zones', () => {
    const web = zone('z1', { name: 'web' })
    const db = zone('z2', { name: 'db' })
    const guests = [guest(100, ['zone-web', 'zone-db']), guest(101, ['zone-web'])]
    expect(zoneMembers(web, 'zone-', guests, [], [web, db]).map(m => m.ref.vmid)).toEqual([101])
    expect(zoneMembers(db, 'zone-', guests, [], [web, db])).toEqual([])
  })

  it('reads the tags when the membership is not computed', () => {
    const members = zoneMembers(z, 'zone-', [guest(100, ['zone-web']), guest(101, [])], [], [z], { byGuest: new Map(), computed: false })
    expect(members.map(m => m.ref.vmid)).toEqual([100])
  })
})

describe('zoneIdOf', () => {
  const zones = [zone('z1', { name: 'web' }), zone('z2', { name: 'db' })]

  it('is the zone the orchestrator placed the guest in, whatever its tags', () => {
    const membership = viewOf([placement(100, { zone_id: 'z2', state: 'placed', origin: 'r1' }), placement(101, { state: 'excluded' })])
    expect(zoneIdOf(guest(100, ['zone-web']), membership, 'zone-', zones)).toBe('z2')
    expect(zoneIdOf(guest(101, ['zone-web']), membership, 'zone-', zones)).toBe('')
    expect(zoneIdOf(guest(102, ['zone-web']), membership, 'zone-', zones)).toBe('')
  })

  it('is no zone for a guest whose tags name two zones on a cluster without a computed membership', () => {
    expect(zoneIdOf(guest(100, ['zone-web', 'zone-db']), undefined, 'zone-', zones)).toBe('')
    expect(zoneIdOf(guest(100, ['zone-web', 'ZONE-WEB']), undefined, 'zone-', zones)).toBe('z1')
    expect(zoneIdOf(guest(100, ['zone-web', 'zone-db']), { byGuest: new Map(), computed: true, computedClusters: new Set(['c2']) }, 'zone-', zones)).toBe('')
  })

  it('reads the tag without a computed membership', () => {
    expect(zoneIdOf(guest(100, ['Zone-DB']), undefined, 'zone-', zones)).toBe('z2')
    expect(zoneIdOf(guest(100, ['Zone-DB']), { byGuest: new Map(), computed: false }, 'zone-', zones)).toBe('z2')
    expect(zoneIdOf(guest(100, ['other']), null, 'zone-', zones)).toBe('')
  })
})

describe('zoneMembers', () => {
  const z = zone('z1', { name: 'web' })

  it('keeps the guests tagged with the prefix and the zone name', () => {
    const members = zoneMembers(z, 'zone-', [guest(100, ['zone-web']), guest(101, ['zone-db']), guest(102, ['web']), guest(103, ['x', 'zone-web'])], [])
    expect(members.map(m => m.ref.vmid)).toEqual([100, 103])
    expect(members.every(m => !m.pending)).toBe(true)
  })

  it('matches the tag whatever the case of the prefix, the zone name and the guest tags', () => {
    const members = zoneMembers(zone('z1', { name: 'Web' }), 'Zone-', [guest(100, ['ZONE-WEB']), guest(101, ['zone-web']), guest(102, ['zone-db'])], [])
    expect(members.map(m => m.ref.vmid)).toEqual([100, 101])
  })

  it('adds the pending members of the zone that carry no tag yet, once', () => {
    const pending: PendingMember[] = [
      { id: 'p1', policy_id: 'p', connection_id: 'c1', node: 'pve1', type: 'qemu', vmid: 100, zone_id: 'z1' },
      { id: 'p2', policy_id: 'p', connection_id: 'c1', node: 'pve2', type: 'lxc', vmid: 200, zone_id: 'z1' },
      { id: 'p3', policy_id: 'p', connection_id: 'c1', node: 'pve2', type: 'lxc', vmid: 300, zone_id: 'other' },
      { id: 'p4', policy_id: 'p', connection_id: 'c1', node: 'pve2', type: 'lxc', vmid: 400, zone_id: '' },
    ]
    const members = zoneMembers(z, 'zone-', [guest(100, ['zone-web']), guest(200, [], { node: 'pve2', type: 'lxc' })], pending)
    expect(members.map(m => [m.ref.vmid, m.pending])).toEqual([[100, false], [200, true]])
    expect(members[1].guest?.name).toBe('vm200')
  })

  it('reports the removal or the move queued for a tagged member, and matches by type and vmid', () => {
    const other = zone('z2', { name: 'db' })
    const pending: PendingMember[] = [
      { id: 'p1', policy_id: 'p', connection_id: 'c1', node: 'pve-old', type: 'qemu', vmid: 100, zone_id: '' },
      { id: 'p2', policy_id: 'p', connection_id: 'c1', node: 'pve1', type: 'qemu', vmid: 101, zone_id: 'z2' },
      { id: 'p3', policy_id: 'p', connection_id: 'c1', node: 'pve1', type: 'qemu', vmid: 102, zone_id: 'z1' },
      { id: 'p4', policy_id: 'p', connection_id: 'c1', node: 'pve1', type: 'lxc', vmid: 103, zone_id: '' },
    ]
    const members = zoneMembers(z, 'zone-', [guest(100, ['zone-web']), guest(101, ['zone-web']), guest(102, ['zone-web']), guest(103, ['zone-web'])], pending, [z, other])
    expect(members.map(m => [m.ref.vmid, m.pending, m.change])).toEqual([
      [100, false, { kind: 'removal' }],
      [101, false, { kind: 'move', zoneName: 'db' }],
      [102, false, undefined],
      [103, false, undefined],
    ])
  })

  it('keeps a pending member whose guest is not in the inventory', () => {
    const pending: PendingMember[] = [{ id: 'p1', policy_id: 'p', connection_id: 'c1', node: 'pve9', type: 'qemu', vmid: 900, zone_id: 'z1' }]
    const members = zoneMembers(z, 'zone-', [], pending)
    expect(members).toHaveLength(1)
    expect(members[0].guest).toBeNull()
    expect(members[0].ref).toEqual({ node: 'pve9', type: 'qemu', vmid: 900 })
  })
})

describe('flowsOfZone', () => {
  const f = (id: string, over: Partial<MicrosegFlow>): MicrosegFlow => ({ ...flow(id), ...over })
  it('splits incoming and outgoing flows', () => {
    const flows = [f('1', { src_zone_id: 'a', dst_zone_id: 'b' }), f('2', { src_zone_id: 'b', dst_zone_id: 'a' }), f('3', { src_zone_id: '', src_cidr: '10.0.0.0/8', dst_zone_id: 'a' }), f('4', { src_zone_id: 'c', dst_zone_id: 'd' })]
    const { incoming, outgoing } = flowsOfZone('a', flows)
    expect(incoming.map(x => x.id)).toEqual(['2', '3'])
    expect(outgoing.map(x => x.id)).toEqual(['1'])
  })
})

describe('isZoneReady', () => {
  const NOW = Date.parse('2026-11-02T12:00:00Z')
  const hoursAgo = (h: number) => new Date(NOW - h * 3600_000).toISOString()
  const sug = (lastSeen: string): MicrosegSuggestion => ({
    id: 's', policy_id: 'p', connection_id: 'c1', kind: 'would_block', src_key: 'k', src_ip: '', src_zone_id: 'z1', dst_ip: '', dst_zone_id: '',
    proto: 'tcp', dport: '80', hits: 1, first_seen: lastSeen, last_seen: lastSeen, status: 'pending',
  })
  const observed = zone('z1', { state: 'observe', observe_since: hoursAgo(30) })

  it('is ready when observed for the whole window with nothing seen in it', () => {
    expect(isZoneReady(observed, [sug(hoursAgo(25))], 24, NOW)).toBe(true)
    expect(isZoneReady(observed, [], 24, NOW)).toBe(true)
  })

  it('is not ready when a pending suggestion was seen inside the window', () => {
    expect(isZoneReady(observed, [sug(hoursAgo(25)), sug(hoursAgo(2))], 24, NOW)).toBe(false)
  })

  it('is not ready when the zone was observed for less than the window, or never', () => {
    expect(isZoneReady(zone('z1', { state: 'observe', observe_since: hoursAgo(3) }), [], 24, NOW)).toBe(false)
    expect(isZoneReady(zone('z1', { state: 'disabled', observe_since: null }), [], 24, NOW)).toBe(false)
  })

  it('uses 24 hours when the setting is missing', () => {
    expect(isZoneReady(observed, [sug(hoursAgo(20))], 0, NOW)).toBe(false)
    expect(isZoneReady(zone('z1', { state: 'observe', observe_since: hoursAgo(23) }), [], undefined, NOW)).toBe(false)
  })
})

describe('isEgressReady', () => {
  const NOW = Date.parse('2026-11-02T12:00:00Z')
  const hoursAgo = (h: number) => new Date(NOW - h * 3600_000).toISOString()
  const sug = (lastSeen: string, over: Partial<MicrosegSuggestion> = {}): MicrosegSuggestion => ({
    id: 's', policy_id: 'p', connection_id: 'c1', kind: 'would_block', direction: 'out', src_key: 'z1', src_ip: '', src_zone_id: 'z1', dst_ip: '8.8.8.8', dst_zone_id: '',
    proto: 'tcp', dport: '443', hits: 1, first_seen: lastSeen, last_seen: lastSeen, status: 'pending', ...over,
  })
  const observing = { egress_state: 'observe' as const, egress_observe_since: hoursAgo(30) }

  it('is ready when the outbound was observed for the whole window with nothing seen in it', () => {
    expect(isEgressReady(observing, [sug(hoursAgo(25))], 24, NOW)).toBe(true)
    expect(isEgressReady(observing, [], 24, NOW)).toBe(true)
  })

  it('is not ready while the window has not elapsed, or without a start', () => {
    expect(isEgressReady({ egress_state: 'observe', egress_observe_since: hoursAgo(3) }, [], 24, NOW)).toBe(false)
    expect(isEgressReady({ egress_state: 'observe', egress_observe_since: null }, [], 24, NOW)).toBe(false)
    expect(isEgressReady({ egress_state: 'observe' }, [], 24, NOW)).toBe(false)
  })

  it('is not ready when an outbound suggestion was seen inside the window', () => {
    expect(isEgressReady(observing, [sug(hoursAgo(25)), sug(hoursAgo(2))], 24, NOW)).toBe(false)
  })

  it('uses 24 hours when the setting is missing', () => {
    expect(isEgressReady(observing, [sug(hoursAgo(20))], undefined, NOW)).toBe(false)
  })
})

describe('pendingOutboundOf', () => {
  const base = (id: string, over: Partial<MicrosegSuggestion>): MicrosegSuggestion => ({
    id, policy_id: 'p', connection_id: 'c1', kind: 'would_block', direction: 'out', src_key: 'z1', src_ip: '', src_zone_id: 'z1', dst_ip: '', dst_zone_id: '',
    proto: 'tcp', dport: '80', hits: 1, first_seen: '2026-11-02T10:00:00Z', last_seen: '2026-11-02T10:00:00Z', status: 'pending', ...over,
  })

  it('keeps the pending outbound would-block suggestions emitted by the zone, and ignores inbound ones', () => {
    const list = [
      base('keep', {}),
      base('in', { direction: 'in' }),
      base('absent', { direction: undefined }),
      base('other', { src_key: 'z2' }),
      base('done', { status: 'accepted' }),
      base('unprotected', { kind: 'unprotected' as unknown as SuggestionKind }),
    ]
    expect(pendingOutboundOf(list, 'z1').map(s => s.id)).toEqual(['keep'])
  })
})
