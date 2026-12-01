import type { MicrosegFlow, MicrosegSelection, MicrosegZone } from './types'

/** One end of a flow: a zone, a group (a selection of guests) or an address range. Exactly one of the three. */
export type FlowSideRef =
  | { kind: 'zone'; id: string }
  | { kind: 'group'; id: string }
  | { kind: 'cidr'; cidr: string }

type Sided = Partial<Pick<MicrosegFlow, 'src_zone_id' | 'src_cidr' | 'dst_zone_id' | 'dst_cidr' | 'src_selection_id' | 'dst_selection_id'>>

/**
 * What an end of a flow is: its group, else its CIDR, else its zone (an older flow, or one the client did not
 * normalise, has no group field: it is read as having none).
 */
export function flowSide(flow: Sided, end: 'src' | 'dst'): FlowSideRef {
  const group = (end === 'src' ? flow.src_selection_id : flow.dst_selection_id) ?? ''
  if (group) return { kind: 'group', id: group }
  const cidr = (end === 'src' ? flow.src_cidr : flow.dst_cidr) ?? ''
  if (cidr) return { kind: 'cidr', cidr }
  return { kind: 'zone', id: (end === 'src' ? flow.src_zone_id : flow.dst_zone_id) ?? '' }
}

/** Both ends are zones or addresses: the flow the zone views draw. A flow with a group at one end is not one of them. */
export function isZoneFlow(flow: Sided): boolean {
  return flowSide(flow, 'src').kind !== 'group' && flowSide(flow, 'dst').kind !== 'group'
}

type Named<T> = ReadonlyMap<string, T> | readonly T[]

function find<T extends { id: string }>(list: Named<T>, id: string): T | undefined {
  return Array.isArray(list) ? (list as readonly T[]).find(x => x.id === id) : (list as ReadonlyMap<string, T>).get(id)
}

/** What a group is called to a user: its label, else its name, else its id when it is gone. */
export function selectionText(selection: Pick<MicrosegSelection, 'label' | 'name'> | undefined, id: string): string {
  return selection?.label || selection?.name || id
}

/** The plain text of an end: the zone's name, the group's label (else name), the CIDR. */
export function flowSideLabel(side: FlowSideRef, zones: Named<Pick<MicrosegZone, 'id' | 'name'>>, selections: Named<Pick<MicrosegSelection, 'id' | 'label' | 'name'>> = []): string {
  if (side.kind === 'cidr') return side.cidr
  if (side.kind === 'group') return selectionText(find(selections, side.id), side.id)
  return find(zones, side.id)?.name || side.id
}

/** The flows the zone views can draw, and how many with a group at one end were left out. */
export function splitGroupFlows<F extends Sided>(flows: readonly F[]): { flows: F[]; hiddenGroupFlows: number } {
  const kept = flows.filter(isZoneFlow)
  return { flows: kept.length === flows.length ? (flows as F[]) : kept, hiddenGroupFlows: flows.length - kept.length }
}
