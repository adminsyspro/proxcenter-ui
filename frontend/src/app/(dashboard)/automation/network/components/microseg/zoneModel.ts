import { clusterGuestId, pendingByGuest } from '@/lib/microseg/pendingChanges'
import type { GuestMembership, GuestRef, MicrosegFlow, MicrosegSuggestion, MicrosegZone, PendingMember } from '@/lib/microseg/types'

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
export type MemberChange = { kind: 'removal' } | { kind: 'move'; zoneName: string } | { kind: 'exclusion' }

/** The zone of a pending member that excludes a guest from the assignment rules (its zone tag is then `<prefix>_none`). */
export const EXCLUDE_FROM_RULES = '_none'

/** Placed in its zone by an assignment rule, not by its tag. */
export const placedByRule = (m: { origin?: string }): boolean => !!m.origin && m.origin !== 'tag'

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
  /** Where the orchestrator placed the guest: "tag" or the ID of the assignment rule. Absent when it was not read. */
  origin?: string
}

/**
 * Where each guest sits as the orchestrator places it, by `clusterGuestId`. A cluster whose answer is not `computed`
 * (an older orchestrator, no pass yet) is absent from `computedClusters`: its guests fall back to their tags. Without
 * `computedClusters`, `computed` holds for every cluster.
 */
export type MembershipView = {
  byGuest: ReadonlyMap<string, GuestMembership>
  computed: boolean
  computedClusters?: ReadonlySet<string>
}

type ZoneTagged = { connectionId?: string; type: string; vmid: number; tags: readonly string[] }

/** The orchestrator's entry for a guest, or undefined when its cluster has no computed answer (tags then decide). */
function placementOf(guest: Pick<ZoneTagged, 'connectionId' | 'type' | 'vmid'>, membership: MembershipView | null | undefined): GuestMembership | null | undefined {
  if (!membership?.computed || !guest.connectionId) return undefined
  if (membership.computedClusters && !membership.computedClusters.has(guest.connectionId)) return undefined
  return membership.byGuest.get(clusterGuestId(guest.connectionId, guest.type, guest.vmid)) ?? null
}

/** The zone of each `<tag_prefix><zone name>` tag, lowercased (PVE lowercases tags). */
export type ZoneTagIndex = ReadonlyMap<string, string>

const tagIndexes = new WeakMap<readonly unknown[], Map<string, ZoneTagIndex>>()

/** The tag -> zone ID lookup of a policy's zones, built once per list of zones and prefix. */
export function zoneTagIndex(tagPrefix: string, zones: readonly Pick<MicrosegZone, 'id' | 'name'>[]): ZoneTagIndex {
  let byPrefix = tagIndexes.get(zones)
  if (!byPrefix) {
    byPrefix = new Map()
    tagIndexes.set(zones, byPrefix)
  }
  let index = byPrefix.get(tagPrefix)
  if (!index) {
    index = new Map(zones.map(z => [`${tagPrefix}${z.name}`.toLowerCase(), z.id]))
    byPrefix.set(tagPrefix, index)
  }
  return index
}

/**
 * The zone a guest's tags name, for a cluster without a computed membership. Like the engine, a guest whose tags name
 * two or more different zones is in none (ambiguous). An empty string is no zone.
 */
export function tagZoneOf(tags: readonly string[], index: ZoneTagIndex): string {
  const named = new Set<string>()
  for (const tag of tags) {
    const id = index.get(tag.toLowerCase())
    if (id) named.add(id)
  }
  return named.size === 1 ? [...named][0] : ''
}

/**
 * The zone a guest is in: the one the orchestrator placed it in (its rules or its tag), nothing when it is excluded,
 * deferred, ambiguous or in none; for a cluster whose membership is not computed, the zone its
 * `<tag_prefix><zone name>` tag names (none when the tags name several zones). An empty string is no zone.
 */
export function zoneIdOf(
  guest: ZoneTagged,
  membership: MembershipView | null | undefined,
  tagPrefix: string,
  zones: readonly Pick<MicrosegZone, 'id' | 'name'>[],
): string {
  const placed = placementOf(guest, membership)
  if (placed !== undefined) return placed?.state === 'placed' ? placed.zone_id : ''
  return tagZoneOf(guest.tags, zoneTagIndex(tagPrefix, zones))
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
  if (queued.zone_id === EXCLUDE_FROM_RULES) return { kind: 'exclusion' }
  const target = zonesById.get(queued.zone_id)
  return target ? { kind: 'move', zoneName: target.name } : undefined
}

const originOf = (g: PolicyGuest, membership: MembershipView | null | undefined): { origin?: string } => {
  const origin = placementOf(g, membership)?.origin
  return origin ? { origin } : {}
}

/**
 * Members of a zone: the guests that carry the tag `<tag_prefix><zone name>`
 * (with the change a pending member queues for them), plus the pending members
 * queued for the zone that are not tagged yet. A pending member matches a guest
 * on its cluster, type and VMID (`guestId`). With the orchestrator's `membership`, a guest is a member of the zone it
 * placed it in (by tag or by a rule, `origin` says which), whatever its tags; a cluster without a computed membership
 * is counted by tags.
 */
export function zoneMembers(
  zone: MicrosegZone,
  tagPrefix: string,
  guests: PolicyGuest[],
  pending: PendingMember[],
  zones: MicrosegZone[] = [],
  membership?: MembershipView | null,
): ZoneMember[] {
  const tagIndex = zoneTagIndex(tagPrefix, zones.some(z => z.id === zone.id) ? zones : [...zones, zone])
  const queuedByGuest = pendingByGuest(pending)
  const zonesById = new Map(zones.map(z => [z.id, z]))
  const tagged: ZoneMember[] = guests
    .filter(g => {
      const placed = placementOf(g, membership)
      return placed === undefined ? tagZoneOf(g.tags, tagIndex) === zone.id : placed?.state === 'placed' && placed.zone_id === zone.id
    })
    .map(g => ({
      connectionId: g.connectionId,
      ref: { node: g.node, type: g.type, vmid: g.vmid },
      guest: g,
      pending: false,
      change: memberChange(zone.id, queuedByGuest.get(guestId(g)), zonesById),
      ...originOf(g, membership),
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
