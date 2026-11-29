import type { MembershipGuestRef, MicrosegSelection, MicrosegZone, SelectionGuest } from '@/lib/microseg/types'
import { clusterGuestId } from '@/lib/microseg/pendingChanges'

import type { MembershipView } from './zoneModel'

/** Most rules and most hand-picked guests a group takes. */
export const MAX_SELECTION_RULES = 20
export const MAX_SELECTION_GUESTS = 500

/** A guest of a group: its name when known, else its type and VMID. */
export type GroupGuestLine = { key: string; name: string; vmid: number; node: string }

export type MembersSplit = {
  /** In the group and placed in an active (observe or enforce) zone: the guests a flow citing the group reaches. */
  members: GroupGuestLine[]
  /** Match the group but sit in no active zone: not counted until they are placed in one. */
  outside: GroupGuestLine[]
}

const ACTIVE = new Set<string>(['observe', 'enforce'])

/**
 * The guests a group draft selects, in two lists. A guest is a member when the orchestrator places it in a zone whose
 * state is observe or enforce; one that matches (by a rule, or because it was picked) without that goes to `outside`.
 * `matches` are the rule matches of the preview (no cluster: found by node, type and VMID); `picked` are the hand-picked
 * guests (their cluster is `connectionId` when empty).
 */
export function splitMembers(
  matches: readonly MembershipGuestRef[],
  picked: readonly SelectionGuest[],
  membership: MembershipView,
  zones: readonly Pick<MicrosegZone, 'id' | 'state'>[],
  connectionId: string,
): MembersSplit {
  const active = new Set(zones.filter(z => ACTIVE.has(z.state)).map(z => z.id))
  const byNode = new Map<string, string>()
  for (const [key, g] of membership.byGuest) byNode.set(`${g.node}/${g.type}/${g.vmid}`, key)
  const seen = new Set<string>()
  const members: GroupGuestLine[] = []
  const outside: GroupGuestLine[] = []
  const place = (key: string, line: Omit<GroupGuestLine, 'key'>) => {
    if (seen.has(key)) return
    seen.add(key)
    const m = membership.byGuest.get(key)
    ;(m?.state === 'placed' && active.has(m.zone_id) ? members : outside).push({ key, ...line })
  }
  for (const ref of matches) {
    const key = byNode.get(`${ref.node}/${ref.type}/${ref.vmid}`) ?? `${ref.node}/${ref.type}/${ref.vmid}`
    place(key, { name: ref.name, vmid: ref.vmid, node: ref.node })
  }
  for (const g of picked) {
    const key = clusterGuestId(g.connection_id || connectionId, g.type, g.vmid)
    place(key, { name: g.name, vmid: g.vmid, node: membership.byGuest.get(key)?.node ?? '' })
  }
  const byName = (a: GroupGuestLine, b: GroupGuestLine) => a.name.localeCompare(b.name) || a.vmid - b.vmid
  return { members: members.sort(byName), outside: outside.sort(byName) }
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
