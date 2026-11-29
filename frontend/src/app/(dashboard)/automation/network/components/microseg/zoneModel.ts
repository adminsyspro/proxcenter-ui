import { clusterGuestId, pendingByGuest } from '@/lib/microseg/pendingChanges'
import type { GuestRef, MicrosegFlow, MicrosegSuggestion, MicrosegZone, PendingMember } from '@/lib/microseg/types'

/** A guest of the connection, as /api/v1/vms?connId= lists it. */
const guestNames = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

/**
 * Guests in the order a person reads a list: by name whatever the case ("app" before "Debian"), a number in a name
 * by its value ("web2" before "web10"), the VMID between two guests of one name. The order of the inventory tree
 * sorted by name.
 */
export function byGuestName(a: Pick<PolicyGuest, 'name' | 'vmid'>, b: Pick<PolicyGuest, 'name' | 'vmid'>): number {
  return guestNames.compare(a.name ?? '', b.name ?? '') || a.vmid - b.vmid
}

export type PolicyGuest = {
  /** The connection (cluster) the guest was listed from: two clusters of a shared policy can hold the same VMID. */
  connectionId: string
  vmid: number
  name: string
  node: string
  type: 'qemu' | 'lxc'
  status: string
  tags: string[]
  /** Addresses known for the guest (the map resolves observed flows with them). */
  ips?: string[]
}

/** A change queued for a guest that still carries the tag of the zone: its removal, or its move to another zone. */
export type MemberChange = { kind: 'removal' } | { kind: 'move'; zoneName: string }

export type ZoneMember = {
  /** The cluster of the member: the guest's, or the pending member's `connection_id`. */
  connectionId: string
  ref: GuestRef
  /** Null when the guest is not in the inventory (deleted, or not listed yet). */
  guest: PolicyGuest | null
  /** Queued for the zone but not tagged yet: the next apply tags it. */
  pending: boolean
  /** Tagged with the zone, and a pending member says the next apply removes it or moves it elsewhere. */
  change?: MemberChange
}

/**
 * Guests of ONE cluster are identified by type and vmid, like the backend does (the node changes when a guest migrates).
 * Across the clusters of a shared policy use `guestId`.
 */
export const guestKey = (g: { type: string; vmid: number }) => `${g.type}/${g.vmid}`

/** A guest across the clusters of a shared policy: its connection, type and VMID. Maps, selections and React keys use it. */
export const guestId = (g: { connectionId: string; type: string; vmid: number }) => clusterGuestId(g.connectionId, g.type, g.vmid)

/** The `guestId` of a zone member (tagged or only queued). */
export const memberId = (m: Pick<ZoneMember, 'connectionId' | 'ref'>) => clusterGuestId(m.connectionId, m.ref.type, m.ref.vmid)

/** The change a pending member queues for a guest tagged with `zoneId`, or undefined when it queues none. */
export function memberChange(zoneId: string, queued: PendingMember | undefined, zonesById: Map<string, MicrosegZone>): MemberChange | undefined {
  if (!queued || queued.zone_id === zoneId) return undefined
  if (queued.zone_id === '') return { kind: 'removal' }
  const target = zonesById.get(queued.zone_id)
  return target ? { kind: 'move', zoneName: target.name } : undefined
}

/**
 * Members of a zone: the guests that carry the tag `<tag_prefix><zone name>`
 * (with the change a pending member queues for them), plus the pending members
 * queued for the zone that are not tagged yet. A pending member matches a guest
 * on its cluster, type and VMID (`guestId`).
 */
export function zoneMembers(
  zone: MicrosegZone,
  tagPrefix: string,
  guests: PolicyGuest[],
  pending: PendingMember[],
  zones: MicrosegZone[] = [],
): ZoneMember[] {
  // PVE lowercases tags; the prefix and the zone name are compared the same way.
  const tag = `${tagPrefix}${zone.name}`.toLowerCase()
  const queuedByGuest = pendingByGuest(pending)
  const zonesById = new Map(zones.map(z => [z.id, z]))
  const tagged: ZoneMember[] = guests
    .filter(g => g.tags.some(candidate => candidate.toLowerCase() === tag))
    .map(g => ({
      connectionId: g.connectionId,
      ref: { node: g.node, type: g.type, vmid: g.vmid },
      guest: g,
      pending: false,
      change: memberChange(zone.id, queuedByGuest.get(guestId(g)), zonesById),
    }))
  const taggedKeys = new Set(tagged.map(memberId))
  const guestsById = new Map(guests.map(g => [guestId(g), g]))

  const queued: ZoneMember[] = []
  for (const p of pending) {
    const id = clusterGuestId(p.connection_id, p.type, p.vmid)
    if (p.zone_id !== zone.id || taggedKeys.has(id)) continue
    queued.push({ connectionId: p.connection_id, ref: { node: p.node, type: p.type, vmid: p.vmid }, guest: guestsById.get(id) ?? null, pending: true })
  }
  return [...tagged, ...queued]
}

export function flowsOfZone(zoneId: string, flows: MicrosegFlow[]): { incoming: MicrosegFlow[]; outgoing: MicrosegFlow[] } {
  return {
    incoming: flows.filter(f => f.dst_zone_id === zoneId),
    outgoing: flows.filter(f => f.src_zone_id === zoneId),
  }
}

const DEFAULT_READY_AFTER_HOURS = 24

/**
 * "Ready" to be enforced: observed for at least `ready_after_hours` and no
 * pending would-block suggestion seen inside that window. An indicator, not a
 * lock: the UI asks for the zone name to go ahead when it is not ready.
 * `pending` holds the pending would-block suggestions of the zone.
 */
export function isZoneReady(
  zone: Pick<MicrosegZone, 'state' | 'observe_since'>,
  pending: Pick<MicrosegSuggestion, 'last_seen'>[],
  readyAfterHours: number | undefined,
  now: number,
): boolean {
  const windowMs = (readyAfterHours && readyAfterHours > 0 ? readyAfterHours : DEFAULT_READY_AFTER_HOURS) * 3600_000
  const since = zone.observe_since ? Date.parse(zone.observe_since) : Number.NaN
  if (Number.isNaN(since) || now - since < windowMs) return false
  return !pending.some(s => now - Date.parse(s.last_seen) < windowMs)
}

/**
 * Same rule as `isZoneReady`, on the outbound: observed for at least `ready_after_hours` since `egress_observe_since`
 * and no pending outbound would-block suggestion of the zone seen inside that window (`pendingOut`, see `pendingOutboundOf`).
 */
export function isEgressReady(
  zone: Pick<MicrosegZone, 'egress_state' | 'egress_observe_since'>,
  pendingOut: Pick<MicrosegSuggestion, 'last_seen'>[],
  readyAfterHours: number | undefined,
  now: number,
): boolean {
  return isZoneReady({ state: 'observe', observe_since: zone.egress_observe_since ?? null }, pendingOut, readyAfterHours, now)
}

/** The pending outbound would-block suggestions the zone emits (an absent direction is inbound). */
export function pendingOutboundOf(suggestions: readonly MicrosegSuggestion[], zoneId: string): MicrosegSuggestion[] {
  return suggestions.filter(s => s.direction === 'out' && s.kind === 'would_block' && s.status === 'pending' && s.src_key === zoneId)
}
