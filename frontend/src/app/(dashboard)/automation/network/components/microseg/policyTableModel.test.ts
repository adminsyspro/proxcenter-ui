import { describe, expect, it } from 'vitest'

import { policyDiff } from '@/lib/microseg/pendingChanges'
import type { MicrosegFlow, MicrosegZone } from '@/lib/microseg/types'

import { GROUPS_GROUP, OUTSIDE_GROUP, endText, flowGroups, flowState, matchesFilter, outboundFlowStatus } from './policyTableModel'
import { hitsWindow, uncoveredByZone, uncoveredOf, uncoveredSeriesByZone, uncoveredSeriesOf } from './useZoneUncovered'

const zone = (id: string, name = id): MicrosegZone => ({
  id, policy_id: 'p', name, label: '', color: '#fff', enforcement: 'guest', vnet_id: '', state: 'observe', isolate_members: false, observe_since: null,
})
const flow = (id: string, over: Partial<MicrosegFlow> = {}): MicrosegFlow => ({
  id, policy_id: 'p', src_zone_id: 'zw', src_cidr: '', dst_zone_id: 'zd', dst_cidr: '', proto: 'tcp', dport: '443', comment: '', origin: 'manual', created_by: 'me', ...over,
})
const web = zone('zw', 'web')
const db = zone('zd', 'db')
const byId = new Map([web, db].map(z => [z.id, z]))
const revision = (zones: MicrosegZone[], flows: MicrosegFlow[]) => ({ id: 'r', version: 1, author: '', created_at: '', snapshot: { tag_prefix: 'zone-', zones, flows } })

describe('flowState', () => {
  const diff = policyDiff({ zones: [web, db], flows: [flow('kept'), flow('new'), flow('cidr', { dst_zone_id: '', dst_cidr: '10.0.0.0/8' }), flow('edit', { dport: '22' })], pending_members: [] },
    revision([web, db], [flow('kept'), flow('edit'), flow('gone')]))

  it('says removed first, then not applied for a CIDR destination, then added or changed, applied otherwise', () => {
    expect(flowState(flow('kept'), diff)).toBe('applied')
    expect(flowState(flow('new'), diff)).toBe('pendingAdd')
    expect(flowState(flow('edit', { dport: '22' }), diff)).toBe('pendingChange')
    expect(flowState(flow('gone'), diff)).toBe('pendingRemoval')
    expect(flowState(flow('cidr', { dst_zone_id: '', dst_cidr: '10.0.0.0/8' }), diff)).toBe('notApplied')
  })

  it('is unknown while the revision is read, except a CIDR destination', () => {
    expect(flowState(flow('kept'), null)).toBe('unknown')
    expect(flowState(flow('x', { dst_cidr: '10.0.0.0/8' }), null)).toBe('notApplied')
  })
})

describe('uncovered traffic', () => {
  it('adds the hits logged under the name a renamed zone had in the applied revision', () => {
    const zones = new Map([['db', 2], ['olddb', 3]])
    expect(uncoveredOf(zones, 'DB')).toBe(2)
    expect(uncoveredOf(zones, 'db', 'olddb')).toBe(5)
    expect(uncoveredOf(zones, 'db', 'DB')).toBe(2)
  })

  it('reads the 24 hours that end with the current hour', () => {
    const now = Date.parse('2026-11-03T10:25:00Z')
    expect(hitsWindow(now)).toEqual({ from: Date.parse('2026-11-02T11:00:00Z'), to: Date.parse('2026-11-03T11:00:00Z') })
  })

  it('sums every source, verdict and bucket a zone logged, whatever the case', () => {
    const zones = uncoveredByZone({ buckets: [
      { at: 'a', zone: 'db', src_zone: 'web', verdict: 'would_block', hits: 2 },
      { at: 'b', zone: 'DB', src_zone: '', verdict: 'blocked', hits: 3 },
      { at: 'a', zone: 'web', src_zone: 'db', verdict: 'would_block', hits: 1 },
    ] })
    expect(zones.get('db')).toBe(5)
    expect(zones.get('web')).toBe(1)
  })
})

describe('flowGroups', () => {
  it('orders the draft zones (every one, even without a flow), then the removed zones, then the CIDR destinations', () => {
    const old = zone('zo', 'old')
    const flows = [flow('f1', { dst_zone_id: 'zw', src_zone_id: 'zd' }), flow('f2', { dst_zone_id: '', dst_cidr: '10.0.0.0/8' })]
    const diff = policyDiff({ zones: [web, db], flows, pending_members: [] }, revision([web, db, old], [flow('f3', { dst_zone_id: 'zo' }), ...flows]))
    const groups = flowGroups({ zones: [web, db], flows, diff, filter: '' })
    expect(groups.map(g => [g.key, g.zoneRemoved, g.rows.map(r => [r.flow.id, r.removed])])).toEqual([
      ['zw', false, [['f1', false]]],
      ['zd', false, []],
      ['zo', true, [['f3', true]]],
      [OUTSIDE_GROUP, false, [['f2', false]]],
    ])
  })

  it('drops the empty groups once a filter is typed', () => {
    const flows = [flow('f1', { dst_zone_id: 'zw', src_zone_id: 'zd', dport: '22' })]
    expect(flowGroups({ zones: [web, db], flows, diff: null, filter: 'ssh' }).map(g => g.key)).toEqual(['zw'])
    expect(flowGroups({ zones: [web, db], flows, diff: null, filter: '' }).map(g => g.key)).toEqual(['zw', 'zd'])
  })

  it('sorts by source then service', () => {
    const app = zone('za', 'app')
    const flows = [flow('f1', { src_zone_id: 'zw', dport: '22' }), flow('f2', { src_zone_id: 'za' }), flow('f3', { src_zone_id: '', src_cidr: '10.0.0.0/8' }), flow('f4', { src_zone_id: 'zw', dport: '1' })]
    const into = flowGroups({ zones: [web, db, app], flows, diff: null, filter: '' }).find(g => g.key === 'zd')!
    expect(into.rows.map(r => r.flow.id)).toEqual(['f3', 'f2', 'f4', 'f1'])
  })

  it('filters on the zone names, the CIDRs and the service, whatever the case', () => {
    expect(matchesFilter(flow('a'), byId, 'WEB')).toBe(true)
    expect(matchesFilter(flow('a'), byId, 'https')).toBe(true)
    expect(matchesFilter(flow('a'), byId, 'tcp/443')).toBe(true)
    expect(matchesFilter(flow('a', { src_zone_id: '', src_cidr: '192.0.2.0/24' }), byId, '192.0.2')).toBe(true)
    expect(matchesFilter(flow('a'), byId, 'ssh')).toBe(false)
    expect(matchesFilter(flow('a'), byId, '  ')).toBe(true)
  })
})

describe('outboundFlowStatus', () => {
  const out = flow('out', { dst_zone_id: '', dst_cidr: '8.8.8.0/24' })
  const withEgress = (egress_state: MicrosegZone['egress_state'], state: MicrosegZone['state'] = 'enforce'): MicrosegZone => ({ ...web, state, egress_state })

  it('is applied when the source zone enforces its outbound traffic, observed when it observes it, not applied otherwise', () => {
    expect(outboundFlowStatus(out, withEgress('enforce'))).toBe('applied')
    expect(outboundFlowStatus(out, withEgress('observe'))).toBe('observed')
    expect(outboundFlowStatus(out, withEgress('off'))).toBe('notApplied')
    expect(outboundFlowStatus(out, web)).toBe('notApplied')
    expect(outboundFlowStatus(out, undefined)).toBe('notApplied')
  })

  it('counts a disabled zone as not controlling its outbound traffic', () => {
    expect(outboundFlowStatus(out, withEgress('enforce', 'disabled'))).toBe('notApplied')
  })

  it('drives the state of a flow to a CIDR: the diff states again once the outbound is enforced', () => {
    const zones = (z: MicrosegZone) => new Map([[z.id, z]])
    expect(flowState(out, null, zones(withEgress('off')))).toBe('notApplied')
    expect(flowState(out, null, zones(withEgress('observe')))).toBe('observed')
    expect(flowState(out, null, zones(withEgress('enforce')))).toBe('unknown')
    const diff = policyDiff({ zones: [web, db], flows: [out], pending_members: [] }, revision([web, db], []))
    expect(flowState(out, diff, zones(withEgress('enforce')))).toBe('pendingAdd')
  })
})

describe('uncovered traffic by direction', () => {
  const traffic = {
    from: '2026-11-04T00:00:00Z', to: '2026-11-04T03:00:00Z', step: 3600,
    buckets: [
      { at: '2026-11-04T00:00:00Z', zone: 'db', src_zone: 'web', verdict: 'would_block', hits: 5 },
      { at: '2026-11-04T01:00:00Z', zone: 'db', src_zone: '', verdict: 'would_block', hits: 7, direction: 'out' as const },
    ],
  }

  it('counts the traffic into a zone from the inbound buckets only, and keeps the outbound series apart', () => {
    expect(uncoveredByZone(traffic).get('db')).toBe(5)
    const series = uncoveredSeriesByZone(traffic)
    expect(series.byZone.get('db')).toEqual([5, 0, 0])
    expect(series.outByZone.get('db')).toEqual([0, 7, 0])
    expect(uncoveredSeriesOf(series, 'db', undefined, 'out')).toEqual([0, 7, 0])
    expect(uncoveredSeriesOf(series, 'db')).toEqual([5, 0, 0])
  })
})

describe('a flow with a group at one end', () => {
  const windows = { id: 's1', policy_id: 'p', name: 'windows', label: 'Windows servers', color: '#0078d4', rules: [], guests: [] }
  const selections = new Map([[windows.id, windows]])
  const fromGroup = flow('g1', { src_zone_id: '', src_selection_id: 's1', dst_zone_id: 'zd' })
  const toGroup = flow('g2', { src_zone_id: 'zw', dst_zone_id: '', dst_selection_id: 's1', proto: 'udp', dport: '53' })

  it('names its ends: the group by its label, a zone by its name', () => {
    expect(endText(fromGroup, 'src', byId, selections)).toBe('Windows servers')
    expect(endText(fromGroup, 'dst', byId, selections)).toBe('db')
    expect(endText(fromGroup, 'src', byId)).toBe('s1')
  })

  it('is found by the label of its group', () => {
    expect(matchesFilter(fromGroup, byId, 'windows servers', selections)).toBe(true)
    expect(matchesFilter(toGroup, byId, 'db', selections)).toBe(false)
  })

  it('sits under the flows to a group when its destination is a group, under its zone otherwise', () => {
    const groups = flowGroups({ zones: [web, db], flows: [fromGroup, toGroup], diff: null, filter: '', selections })
    expect(groups.map(g => `${g.key}:${g.rows.length}`)).toEqual(['zw:0', 'zd:1', `${GROUPS_GROUP}:1`])
    expect(groups.find(g => g.key === GROUPS_GROUP)!.rows.map(r => r.flow.id)).toEqual(['g2'])
  })

  it('has no outbound state to a CIDR when its source is a group', () => {
    const toCidr = flow('g3', { src_zone_id: '', src_selection_id: 's1', dst_zone_id: '', dst_cidr: '10.0.0.0/8' })
    expect(flowState(toCidr, null, byId)).toBe('unknown')
  })
})
