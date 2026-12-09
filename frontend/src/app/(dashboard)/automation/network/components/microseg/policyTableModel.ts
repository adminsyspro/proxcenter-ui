import { flowSide, flowSideLabel } from '@/lib/microseg/flowSide'
import type { PolicyDiff } from '@/lib/microseg/pendingChanges'
import type { MicrosegFlow, MicrosegSelection, MicrosegZone } from '@/lib/microseg/types'
import { serviceLabel } from '@/lib/network/serviceNames'

import { flowService } from './FlowSummary'
import { outboundFlowStatus } from './outboundStatus'

export { outboundFlowStatus, type OutboundFlowStatus } from './outboundStatus'

/** Where a flow stands against the last applied revision; `unknown` while the revision is read. */
export type FlowState = 'applied' | 'pendingAdd' | 'pendingChange' | 'pendingRemoval' | 'notApplied' | 'observed' | 'unknown'

export type FlowRowModel = { flow: MicrosegFlow; removed: boolean; state: FlowState }

/** The flows into one destination: a zone (`zone`, removed from the draft or not), or the CIDR destinations (`zone` null). */
export type FlowGroup = { key: string; zone: MicrosegZone | null; zoneRemoved: boolean; rows: FlowRowModel[] }

/** The group of the flows to a CIDR. */
export const OUTSIDE_GROUP = '__outside__'

/** The group of the flows to a group of guests: a group is no zone, so they have no zone to sit under. */
export const GROUPS_GROUP = '__groups__'

type Selections = ReadonlyMap<string, MicrosegSelection>
const NO_SELECTIONS: Selections = new Map()

/**
 * The state of a flow: removed first (it is gone from the draft), then a CIDR destination the outbound traffic of its
 * source zone does not enforce (not applied, or observed), then added or changed, applied otherwise. Without a diff
 * (the revision is still read) it is unknown.
 */
export function flowState(flow: MicrosegFlow, diff: PolicyDiff | null, zonesById: ReadonlyMap<string, MicrosegZone> = new Map()): FlowState {
  const kind = diff?.flows.get(flow.id)
  if (kind === 'removed') return 'pendingRemoval'
  if (flow.dst_cidr && flowSide(flow, 'src').kind === 'zone') {
    const status = outboundFlowStatus(flow, zonesById.get(flow.src_zone_id))
    if (status !== 'applied') return status
  }
  if (!diff) return 'unknown'
  if (kind === 'added') return 'pendingAdd'
  if (kind === 'changed') return 'pendingChange'
  return 'applied'
}

/** The text of one end of a flow: its zone's name, its group's label, or its CIDR. */
export function endText(flow: MicrosegFlow, end: 'src' | 'dst', zonesById: ReadonlyMap<string, MicrosegZone>, selections: Selections = NO_SELECTIONS): string {
  return flowSideLabel(flowSide(flow, end), zonesById, selections)
}

/** The filter keeps the flows whose source, destination or service holds the text, whatever the case. */
export function matchesFilter(flow: MicrosegFlow, zonesById: ReadonlyMap<string, MicrosegZone>, text: string, selections: Selections = NO_SELECTIONS): boolean {
  const needle = text.trim().toLowerCase()
  if (!needle) return true
  return [
    endText(flow, 'src', zonesById, selections),
    endText(flow, 'dst', zonesById, selections),
    serviceLabel(flow.proto, flow.dport),
    flowService(flow),
  ].some(s => s.toLowerCase().includes(needle))
}

/** By source (zone name, group label or CIDR), then service. */
function bySource(zonesById: ReadonlyMap<string, MicrosegZone>, selections: Selections) {
  return (a: FlowRowModel, b: FlowRowModel) =>
    endText(a.flow, 'src', zonesById, selections).localeCompare(endText(b.flow, 'src', zonesById, selections))
    || flowService(a.flow).localeCompare(flowService(b.flow))
}

/**
 * The flows of the draft and those it removed, grouped by destination: the zones in the draft's order, then the zones
 * the draft removed, then the flows to a group, then the CIDR destinations. Without a filter every zone of the draft keeps its group, even with
 * no flow into it (its header still says how much traffic no flow covers); with one, only the groups it leaves a row
 * in. Rows sorted by source, then service.
 */
export function flowGroups(input: {
  zones: readonly MicrosegZone[]
  flows: readonly MicrosegFlow[]
  diff: PolicyDiff | null
  filter: string
  selections?: Selections
}): FlowGroup[] {
  const { zones, flows, diff, filter, selections = NO_SELECTIONS } = input
  const removedZones = diff?.removedZones ?? []
  const zonesById = new Map([...removedZones, ...zones].map(z => [z.id, z]))
  const rows: FlowRowModel[] = [
    ...flows.map(flow => ({ flow, removed: false })),
    ...(diff?.removedFlows ?? []).map(flow => ({ flow, removed: true })),
  ]
    .filter(r => matchesFilter(r.flow, zonesById, filter, selections))
    .map(r => ({ ...r, state: flowState(r.flow, diff, zonesById) }))

  const byKey = new Map<string, FlowRowModel[]>()
  for (const row of rows) {
    const dst = flowSide(row.flow, 'dst')
    const key = dst.kind === 'group' ? GROUPS_GROUP : dst.kind === 'cidr' ? OUTSIDE_GROUP : dst.id
    byKey.set(key, [...(byKey.get(key) ?? []), row])
  }
  const order: FlowGroup[] = [
    ...zones.map(zone => ({ key: zone.id, zone, zoneRemoved: false })),
    ...removedZones.map(zone => ({ key: zone.id, zone, zoneRemoved: true })),
  ].map(g => ({ ...g, rows: byKey.get(g.key) ?? [] }))
  // A destination zone known nowhere (a stale id) still shows its flows, under its id.
  const known = new Set([...order.map(g => g.key), GROUPS_GROUP, OUTSIDE_GROUP])
  for (const [key, list] of byKey) if (!known.has(key)) order.push({ key, zone: null, zoneRemoved: false, rows: list })
  order.push({ key: GROUPS_GROUP, zone: null, zoneRemoved: false, rows: byKey.get(GROUPS_GROUP) ?? [] })
  order.push({ key: OUTSIDE_GROUP, zone: null, zoneRemoved: false, rows: byKey.get(OUTSIDE_GROUP) ?? [] })

  const compare = bySource(zonesById, selections)
  const filtering = filter.trim() !== ''
  return order
    .filter(g => g.rows.length > 0 || (!filtering && !!g.zone && !g.zoneRemoved))
    .map(g => ({ ...g, rows: [...g.rows].sort(compare) }))
}
