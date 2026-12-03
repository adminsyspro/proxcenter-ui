// src/lib/microseg/pendingChanges.ts

import type { Criterion, GuestRefLite, MicrosegAssignment, MicrosegException, MicrosegFlow, MicrosegPolicy, MicrosegRevision, MicrosegSelection, MicrosegZone, PendingMember } from './types'

/**
 * The identity of a guest across the clusters of a shared policy: its connection, type and VMID. VMIDs repeat between
 * clusters, and the node is left out because it changes when a guest migrates.
 */
export function clusterGuestId(connectionId: string, type: string, vmid: number): string {
  return `${connectionId}/${type}/${vmid}`
}

/** The pending members by guest identity (`connection_id` + type + VMID): a row of one cluster never marks another's guest. */
export function pendingByGuest(pending: readonly PendingMember[]): Map<string, PendingMember> {
  return new Map(pending.map(p => [clusterGuestId(p.connection_id, p.type, p.vmid), p]))
}

/**
 * The cluster of a row of any list (a pending member, an exception, a run, a suggestion): its own `connection_id`, or,
 * when it is empty or missing, the cluster it was read through. The backend fills the empty owners of its legacy rows
 * at start, so only an orchestrator older than shared policies (one cluster per policy) sends such a row.
 */
export function rowCluster(row: { connection_id?: string }, readThrough: string): string {
  return row.connection_id || readThrough
}

/**
 * The policy as every screen reads it: each pending member and each exception carries its cluster (rowCluster). A row
 * without one is the link the policy was read through: the answer's `policy.connection_id`, which the backend sets to
 * the URL's link, else the URL connection itself. The same object comes back when no row needs it.
 */
export function withRowClusters(policy: MicrosegPolicy, urlConnection: string): MicrosegPolicy {
  const own = policy.policy?.connection_id || urlConnection
  const members = Array.isArray(policy.pending_members) ? policy.pending_members : []
  const exceptions = Array.isArray(policy.exceptions) ? policy.exceptions : []
  if (members.every(p => p.connection_id) && exceptions.every(e => e.connection_id)) return policy
  return {
    ...policy,
    pending_members: members.map(p => ({ ...p, connection_id: rowCluster(p, own) })),
    exceptions: exceptions.map(e => ({ ...e, connection_id: rowCluster(e, own) })),
  }
}

export type MicrosegDraft = {
  zones: MicrosegZone[]
  flows: MicrosegFlow[]
  /** Absent: read as none. */
  exceptions?: MicrosegException[]
  /** Absent: read as none. */
  assignments?: MicrosegAssignment[]
  selections?: MicrosegSelection[]
  pending_members: PendingMember[]
  tag_prefix?: string
}

function sameZone(a: MicrosegZone, b: MicrosegZone): boolean {
  const ta = a.observe_since ? Date.parse(a.observe_since) : null
  const tb = b.observe_since ? Date.parse(b.observe_since) : null
  return a.name === b.name && a.label === b.label && a.color === b.color && a.enforcement === b.enforcement
    && a.vnet_id === b.vnet_id && a.state === b.state && a.isolate_members === b.isolate_members && ta === tb
    && (a.egress_state ?? 'off') === (b.egress_state ?? 'off') && (a.egress_mode ?? 'local') === (b.egress_mode ?? 'local')
}

function sameFlow(a: MicrosegFlow, b: MicrosegFlow): boolean {
  return a.src_zone_id === b.src_zone_id && a.src_cidr === b.src_cidr && a.dst_zone_id === b.dst_zone_id
    && (a.src_selection_id ?? '') === (b.src_selection_id ?? '') && (a.dst_selection_id ?? '') === (b.dst_selection_id ?? '')
    && a.dst_cidr === b.dst_cidr && a.proto === b.proto && a.dport === b.dport && a.comment === b.comment
    && a.origin === b.origin
}

const sameGuests = (a: GuestRefLite[], b: GuestRefLite[]) =>
  a.length === b.length && a.every((g, i) => g.type === b[i].type && g.vmid === b[i].vmid && g.name === b[i].name)

/** By value, guests and services in their order (the orchestrator stores and compares them in order). Who wrote it does not count. */
function sameException(a: MicrosegException, b: MicrosegException): boolean {
  return a.zone_id === b.zone_id && a.comment === b.comment && sameGuests(a.sources, b.sources) && sameGuests(a.destinations, b.destinations)
    && a.services.length === b.services.length && a.services.every((s, i) => s.proto === b.services[i].proto && s.dport === b.services[i].dport)
}

const sameCriteria = (a: Criterion[], b: Criterion[]) =>
  a.length === b.length && a.every((c, i) => c.field === b[i].field && c.op === b[i].op && c.value === b[i].value)

/** By value; the position is not part of it (a rule that only changed place is `moved`). */
function sameAssignment(a: MicrosegAssignment, b: MicrosegAssignment): boolean {
  return a.zone_id === b.zone_id && a.comment === b.comment && sameCriteria(a.match, b.match)
}

function sameSelection(a: MicrosegSelection, b: MicrosegSelection): boolean {
  return a.name === b.name && a.label === b.label && a.color === b.color
    && a.rules.length === b.rules.length && a.rules.every((r, i) => sameCriteria(r, b.rules[i]))
    && a.guests.length === b.guests.length
    && a.guests.every((g, i) => g.connection_id === b.guests[i].connection_id && g.type === b.guests[i].type && g.vmid === b.guests[i].vmid && g.name === b.guests[i].name)
}

export type DiffKind = 'added' | 'changed' | 'removed'

/**
 * What the draft changes over the last applied revision: each zone, flow and exception added, changed (by value) or
 * removed, by id; the items removed (from the revision's snapshot, to show them until the next apply); the pending members; the
 * tag prefix moved. Without a revision everything is added. Null when the revision came without its snapshot.
 */
export type PolicyDiff = {
  zones: ReadonlyMap<string, DiffKind>
  flows: ReadonlyMap<string, DiffKind>
  removedZones: MicrosegZone[]
  removedFlows: MicrosegFlow[]
  exceptions: ReadonlyMap<string, DiffKind>
  /** The exceptions the draft removed, as the revision holds them: still enforced until the next apply. */
  removedExceptions: MicrosegException[]
  /** The name each renamed zone had in the revision (the history logged it under that name). */
  renamedZones: ReadonlyMap<string, string>
  members: number
  prefix: boolean
  /** The assignment rules by id; `moved`: the same rule at another place in the order (it may also be in `changed`). */
  assignments: { added: string[]; changed: string[]; removed: string[]; moved: string[] }
  selections: { added: string[]; changed: string[]; removed: string[] }
}

function diffById<T extends { id: string }>(draft: T[], last: T[] | null, same: (a: T, b: T) => boolean): { kinds: Map<string, DiffKind>; removed: T[] } {
  const kinds = new Map<string, DiffKind>()
  const before = new Map((last ?? []).map(x => [x.id, x]))
  for (const x of draft) {
    const old = before.get(x.id)
    if (!old) kinds.set(x.id, 'added')
    else if (!same(old, x)) kinds.set(x.id, 'changed')
    before.delete(x.id)
  }
  const removed = [...before.values()]
  for (const x of removed) kinds.set(x.id, 'removed')
  return { kinds, removed }
}

const idsOfKind = (kinds: ReadonlyMap<string, DiffKind>, kind: DiffKind) => [...kinds].filter(([, k]) => k === kind).map(([id]) => id)

/**
 * The rules whose place changed: those a minimal set of moves would carry. The rules both lists hold keep their
 * relative order when they are in the longest run that is in the same order in both; the others moved. A rule removed
 * or added above does not move the ones below it.
 */
function movedRules(draft: MicrosegAssignment[], last: MicrosegAssignment[]): string[] {
  const rank = new Map([...last].sort((a, b) => a.position - b.position).map((r, i) => [r.id, i]))
  const common = [...draft].sort((a, b) => a.position - b.position).filter(r => rank.has(r.id))
  const ranks = common.map(r => rank.get(r.id)!)
  // Longest increasing run of the old ranks, read in the draft order.
  const best: number[] = ranks.map(() => 1)
  const prev: number[] = ranks.map(() => -1)
  let end = -1
  for (let i = 0; i < ranks.length; i++) {
    for (let j = 0; j < i; j++) if (ranks[j] < ranks[i] && best[j] + 1 > best[i]) { best[i] = best[j] + 1; prev[i] = j }
    if (end < 0 || best[i] > best[end]) end = i
  }
  const kept = new Set<number>()
  for (let i = end; i >= 0; i = prev[i]) kept.add(i)
  return common.filter((_, i) => !kept.has(i)).map(r => r.id)
}

export function policyDiff(draft: MicrosegDraft, last: MicrosegRevision | null): PolicyDiff | null {
  const snap = last ? last.snapshot : null
  if (last && !snap) return null
  const zones = diffById(draft.zones, snap ? snap.zones : null, sameZone)
  const flows = diffById(draft.flows, snap ? snap.flows : null, sameFlow)
  // A revision taken before the exceptions existed has no list: it held none.
  const exceptions = diffById(draft.exceptions ?? [], snap ? snap.exceptions ?? [] : null, sameException)
  const lastRules = snap ? snap.assignments ?? [] : null
  const rules = diffById(draft.assignments ?? [], lastRules, sameAssignment)
  const groups = diffById(draft.selections ?? [], snap ? snap.selections ?? [] : null, sameSelection)
  const before = new Map((snap ? snap.zones : []).map(z => [z.id, z.name]))
  const renamedZones = new Map(draft.zones.filter(z => before.has(z.id) && before.get(z.id) !== z.name).map(z => [z.id, before.get(z.id)!]))
  return {
    zones: zones.kinds,
    flows: flows.kinds,
    removedZones: zones.removed,
    removedFlows: flows.removed,
    exceptions: exceptions.kinds,
    removedExceptions: exceptions.removed,
    renamedZones,
    members: draft.pending_members.length,
    assignments: {
      added: idsOfKind(rules.kinds, 'added'),
      changed: idsOfKind(rules.kinds, 'changed'),
      removed: idsOfKind(rules.kinds, 'removed'),
      moved: lastRules ? movedRules(draft.assignments ?? [], lastRules) : [],
    },
    selections: { added: idsOfKind(groups.kinds, 'added'), changed: idsOfKind(groups.kinds, 'changed'), removed: idsOfKind(groups.kinds, 'removed') },
    prefix: !!snap && draft.tag_prefix !== undefined && draft.tag_prefix !== snap.tag_prefix,
  }
}

/**
 * The number of changes a diff holds: one per zone, flow, exception, assignment rule, group and pending member, plus
 * one for a moved tag prefix. A rule edited and moved is one change.
 */
export function diffCount(diff: PolicyDiff): number {
  const { added, changed, removed, moved } = diff.assignments
  const rules = new Set([...added, ...changed, ...removed, ...moved]).size
  const groups = diff.selections.added.length + diff.selections.changed.length + diff.selections.removed.length
  return diff.zones.size + diff.flows.size + diff.exceptions.size + rules + groups + diff.members + (diff.prefix ? 1 : 0)
}

/**
 * Number of changes the draft holds over the last applied revision: zones,
 * flows and exceptions added, removed or edited (by value), plus every pending member, plus
 * one when the tag prefix moved. Without a revision everything counts.
 *
 * GET /policy returns `last_revision` without its snapshot; fetch it from
 * GET /revisions (limit 1) to get a full count. Without a snapshot only the
 * pending members can be counted, and the caller falls back to the server's
 * `pending_changes` flag.
 */
export function countPendingChanges(draft: MicrosegDraft, last: MicrosegRevision | null): number {
  const diff = policyDiff(draft, last)
  return diff ? diffCount(diff) : draft.pending_members.length
}
