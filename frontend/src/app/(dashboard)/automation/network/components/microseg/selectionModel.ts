import type { MembershipGuestRef, MicrosegPolicy, MicrosegSelection, MicrosegZone, SelectionGuest } from '@/lib/microseg/types'
import { clusterGuestId } from '@/lib/microseg/pendingChanges'

import type { MembershipView } from './zoneModel'

/** Most rules and most hand-picked guests a group takes. */
export const MAX_SELECTION_RULES = 20
export const MAX_SELECTION_GUESTS = 500

/** A guest of a group: its name when known, else its type and VMID. */
/** `cluster` is the connection the guest is on, shown next to it on a shared policy. */
export type GroupGuestLine = { key: string; cluster: string; name: string; vmid: number; node: string }

export type MembersSplit = {
  /** In the group and placed in an active (observe or enforce) zone: the guests a flow citing the group reaches. */
  members: GroupGuestLine[]
  /** Match the group but sit in no active zone: not counted until they are placed in one. */
  outside: GroupGuestLine[]
  /** Match, but their cluster has no computed membership (failed or not read yet): where they sit is not known. */
  unknown: GroupGuestLine[]
}

const ACTIVE = new Set<string>(['observe', 'enforce'])

/**
 * The guests a group draft selects, in three lists. A guest is a member when the orchestrator places it in a zone whose
 * state is observe or enforce; one that matches (by a rule, or because it was picked) without that goes to `outside`,
 * unless its cluster has no computed membership: it is then `unknown`. Everything is keyed by cluster, type and VMID
 * (`clusterGuestId`): two clusters can share a node name and a VMID. `matches` carry their cluster; `picked` guests
 * with an empty `connection_id` are on `legacy`, the policy's first connection (`legacyConnection`).
 */
export function splitMembers(
  matches: readonly (MembershipGuestRef & { connection_id: string })[],
  picked: readonly SelectionGuest[],
  membership: MembershipView,
  zones: readonly Pick<MicrosegZone, 'id' | 'state'>[],
  legacy: string,
): MembersSplit {
  const active = new Set(zones.filter(z => ACTIVE.has(z.state)).map(z => z.id))
  const seen = new Set<string>()
  const out: MembersSplit = { members: [], outside: [], unknown: [] }
  const place = (cluster: string, line: Omit<GroupGuestLine, 'key' | 'cluster'> & { type: string }) => {
    const key = clusterGuestId(cluster, line.type, line.vmid)
    if (seen.has(key)) return
    seen.add(key)
    const m = membership.byGuest.get(key)
    const read = !membership.computedClusters || membership.computedClusters.has(cluster)
    const entry = { key, cluster, name: line.name, vmid: line.vmid, node: line.node || m?.node || '' }
    if (!read) out.unknown.push(entry)
    else if (m?.state === 'placed' && active.has(m.zone_id)) out.members.push(entry)
    else out.outside.push(entry)
  }
  for (const ref of matches) place(ref.connection_id, { name: ref.name, vmid: ref.vmid, node: ref.node, type: ref.type })
  for (const g of picked) place(g.connection_id || legacy, { name: g.name, vmid: g.vmid, node: '', type: g.type })
  const byName = (a: GroupGuestLine, b: GroupGuestLine) => a.name.localeCompare(b.name) || a.vmid - b.vmid
  return { members: out.members.sort(byName), outside: out.outside.sort(byName), unknown: out.unknown.sort(byName) }
}

/**
 * The cluster of a group guest saved without one: the policy's first connection, as the orchestrator reads it; empty
 * when that cluster left the policy (the guest is then on no cluster of it). Never the cluster the tab is on.
 */
export function legacyConnection(policy: Pick<MicrosegPolicy, 'legacy_connection_id' | 'policy'>): string {
  return typeof policy.legacy_connection_id === 'string' ? policy.legacy_connection_id : policy.policy?.connection_id ?? ''
}

/**
 * The guests of a group as a dialog edits them: each with its cluster, `legacy` (`legacyConnection`) for one saved
 * without; that stays empty when the first connection left the policy, the guest being on none of its clusters.
 */
export function withGuestClusters(guests: readonly SelectionGuest[], legacy: string): SelectionGuest[] {
  return guests.map(g => (g.connection_id ? g : { ...g, connection_id: legacy }))
}

/** How many guests the orchestrator counts in the group (placed in an active zone), or null while membership is not read. */
export function memberCount(selection: Pick<MicrosegSelection, 'id'>, membership: MembershipView): number | null {
  if (!membership.computed) return null
  let n = 0
  for (const g of membership.byGuest.values()) if (g.selections.includes(selection.id)) n++
  return n
}

/** "5 flows" cited in a refusal: the count the orchestrator wrote ("used by 3 flow(s)"), else the one found in the draft. */
export function flowsUsing(selectionId: string, flows: readonly { src_selection_id?: string; dst_selection_id?: string }[], serverMessage?: string): number {
  const said = serverMessage ? /used by (\d+) flow/.exec(serverMessage) : null
  if (said) return Number(said[1])
  return flows.filter(f => f.src_selection_id === selectionId || f.dst_selection_id === selectionId).length
}
