import { describe, expect, it } from 'vitest'

import type { GuestMembership, MicrosegZone, PendingMember } from '@/lib/microseg/types'

import { assignRows, chosenByCluster, isRemovable, membersBody, removalBodies } from './assignModel'
import type { PolicyGuest } from './zoneModel'

const zone = (id: string, name: string) => ({ id, name } as MicrosegZone)
const DB = zone('zd', 'db')
const WEB = zone('zw', 'web')
const ct = (connectionId: string, name: string, tags: string[] = []): PolicyGuest =>
  ({ connectionId, vmid: 100, name, node: 'pve1', type: 'lxc', status: 'running', tags })
const pending = (connection_id: string, zone_id: string): PendingMember =>
  ({ id: `p-${connection_id}`, policy_id: 'p1', connection_id, node: 'pve1', type: 'lxc', vmid: 100, zone_id })

describe('assignRows on a shared policy', () => {
  const guests = [ct('conn-1', 'ct-a'), ct('conn-2', 'ct-b')]

  it('gives two guests with the same type and VMID on two clusters two rows with distinct keys', () => {
    const rows = assignRows(DB, [DB, WEB], 'zone-', guests, [])
    expect(rows.map(r => r.key)).toEqual(['conn-1/lxc/100', 'conn-2/lxc/100'])
    expect(rows.map(r => r.member)).toEqual([null, null])
  })

  it('marks only the guest of the cluster a pending member belongs to', () => {
    const rows = assignRows(DB, [DB, WEB], 'zone-', guests, [pending('conn-2', 'zd')])
    // The member comes first: what the zone holds shows on the first page.
    expect(rows.map(r => [r.key, r.member])).toEqual([['conn-2/lxc/100', 'pending'], ['conn-1/lxc/100', null]])
  })

  it('says a guest moves only when its own cluster queued it elsewhere', () => {
    const rows = assignRows(DB, [DB, WEB], 'zone-', guests, [pending('conn-1', 'zw')])
    expect(rows.map(r => r.otherZones)).toEqual([['web'], []])
  })
})

describe('assignRows: the zone of a guest', () => {
  const guests = [ct('conn-1', 'ct-a', ['zone-db']), ct('conn-2', 'ct-b', ['zone-db', 'zone-web'])]
  const entry = (state: 'placed' | 'excluded', zone_id: string): [string, GuestMembership] => ['conn-1/lxc/100', { node: 'pve1', type: 'lxc', vmid: 100, name: 'ct-a', zone_id, origin: 'r1', selections: [], state }]

  it('says a guest tagged with two zones is in none, on a cluster without membership', () => {
    const rows = assignRows(DB, [DB, WEB], 'zone-', guests, [])
    expect(rows.map(r => [r.key, r.member, r.otherZones])).toEqual([['conn-1/lxc/100', 'tag', []], ['conn-2/lxc/100', null, []]])
  })

  it('follows the orchestrator: a rule-placed guest is a member, an excluded tagged one is not, a guest elsewhere moves', () => {
    const only = [ct('conn-1', 'ct-a', [])]
    expect(assignRows(DB, [DB, WEB], 'zone-', only, [], [], { byGuest: new Map([entry('placed', 'zd')]), computed: true })[0].member).toBe('tag')
    expect(assignRows(DB, [DB, WEB], 'zone-', [guests[0]], [], [], { byGuest: new Map([entry('excluded', '')]), computed: true })[0].member).toBeNull()
    expect(assignRows(DB, [DB, WEB], 'zone-', only, [], [], { byGuest: new Map([entry('placed', 'zw')]), computed: true })[0].otherZones).toEqual(['web'])
  })
})

describe('chosenByCluster', () => {
  it('groups the selection by cluster, one request each, in a stable order', () => {
    const rows = assignRows(DB, [DB], 'zone-', [ct('conn-2', 'ct-b'), ct('conn-1', 'ct-a'), { ...ct('conn-2', 'ct-c'), vmid: 101 }], [])
    const groups = chosenByCluster(rows)
    expect(groups.map(([id, list]) => [id, list.map(r => r.guest.name)])).toEqual([['conn-1', ['ct-a']], ['conn-2', ['ct-b', 'ct-c']]])
  })

  it('makes one group for a single cluster, with the body sent today', () => {
    const rows = assignRows(DB, [DB], 'zone-', [ct('conn-1', 'ct-a')], [])
    const groups = chosenByCluster(rows)
    expect(groups).toHaveLength(1)
    expect(membersBody(3, 'zd', groups[0][1])).toEqual({ version: 3, zone_id: 'zd', guests: [{ node: 'pve1', type: 'lxc', vmid: 100 }] })
  })
})

describe('the members a dialog takes out', () => {
  const rows = assignRows(DB, [DB, WEB], 'zone-', [
    { ...ct('conn-1', 'tagged', ['zone-db']), vmid: 1 }, { ...ct('conn-1', 'queued'), vmid: 2 }, { ...ct('conn-1', 'free'), vmid: 3 },
    { ...ct('conn-1', 'leaving', ['zone-db']), vmid: 4 },
  ], [
    { id: 'p2', policy_id: 'p1', connection_id: 'conn-1', node: 'pve1', type: 'lxc', vmid: 2, zone_id: 'zd' },
    { id: 'p4', policy_id: 'p1', connection_id: 'conn-1', node: 'pve1', type: 'lxc', vmid: 4, zone_id: '' },
  ])
  const by = (name: string) => rows.find(r => r.guest.name === name)!

  it('are the tagged ones with no queued change and the ones queued for the zone', () => {
    expect(rows.filter(isRemovable).map(r => r.guest.name).sort((a, b) => a.localeCompare(b))).toEqual(['queued', 'tagged'])
  })

  it('queues the tagged ones for no zone, then forgets the queued ones, each with the version it is given', () => {
    const bodies = removalBodies([by('tagged'), by('queued')])
    expect(bodies.map((b, i) => b(7 + i))).toEqual([
      { version: 7, zone_id: '', guests: [{ node: 'pve1', type: 'lxc', vmid: 1 }] },
      { version: 8, clear: [{ type: 'lxc', vmid: 2 }] },
    ])
    expect(removalBodies([by('queued')]).map(b => b(3))).toEqual([{ version: 3, clear: [{ type: 'lxc', vmid: 2 }] }])
    expect(removalBodies([])).toEqual([])
  })
})

describe('the members an assignment rule placed', () => {
  const entry = (origin: string): [string, GuestMembership] => ['conn-1/lxc/100', { node: 'pve1', type: 'lxc', vmid: 100, name: 'ct-a', zone_id: 'zd', origin, selections: [], state: 'placed' }]
  const rowOf = (origin: string, queued: PendingMember[] = []) => assignRows(DB, [DB, WEB], 'zone-', [ct('conn-1', 'ct-a')], queued, [], { byGuest: new Map([entry(origin)]), computed: true })[0]

  it('are marked by rule, a tagged one is not', () => {
    expect(rowOf('r1').byRule).toBe(true)
    expect(rowOf('tag').byRule).toBe(false)
    expect(assignRows(DB, [DB, WEB], 'zone-', [ct('conn-1', 'ct-a', ['zone-db'])], [])[0].byRule).toBe(false)
  })

  it('are excluded from the rules when unticked, not stripped of a tag a rule would put back', () => {
    const rule = rowOf('r1')
    const tagged = assignRows(DB, [DB, WEB], 'zone-', [{ ...ct('conn-1', 'tag-only', ['zone-db']), vmid: 2 }], [])[0]
    expect(isRemovable(rule)).toBe(true)
    expect(removalBodies([rule, tagged]).map((b, i) => b(5 + i))).toEqual([
      { version: 5, zone_id: '', guests: [{ node: 'pve1', type: 'lxc', vmid: 2 }] },
      { version: 6, zone_id: '_none', guests: [{ node: 'pve1', type: 'lxc', vmid: 100 }] },
    ])
    expect(removalBodies([rule]).map(b => b(1))).toEqual([{ version: 1, zone_id: '_none', guests: [{ node: 'pve1', type: 'lxc', vmid: 100 }] }])
  })

  it('show a queued exclusion as a change that selecting the row again takes back', () => {
    const row = rowOf('r1', [pending('conn-1', '_none')])
    expect(row.change).toEqual({ kind: 'exclusion' })
    expect(membersBody(4, 'zd', [row])).toEqual({ version: 4, clear: [{ type: 'lxc', vmid: 100 }] })
  })
})
