import { serviceLabel } from '@/lib/network/serviceNames'
import type { MicrosegDrift, MicrosegZone } from '@/lib/microseg/types'

import { heldByLabel } from './ipFilterModel'
import { guestKey } from './zoneModel'

/** The group of the known destinations (the orchestrator's KnownGroup): a misplaced rule on it is the known rule. */
const KNOWN_GROUP = 'pcz-_known'
/** The destination of an outbound rule in "local" mode: the group of the local network (the orchestrator's LocalSet). */
const LOCAL_DEST = '+pcz-_local'

/** The kinds the engine reports (drift.go), in the order the sub-tab documents them. */
export const DRIFT_KINDS = [
  'unzoned_running', 'nic_firewall_off', 'foreign_accept', 'foreign_group', 'ipset_out_of_sync', 'member_without_ip', 'ambiguous_zone', 'object_collision',
  'egress_rule_missing', 'egress_rule_misplaced', 'egress_rule_verdict', 'known_rule_missing', 'known_rule_extra', 'local_set_desync', 'egress_no_subnet',
  'ipfilter_off', 'ipfilter_list_changed', 'ipfilter_no_address', 'ipfilter_address_held', 'ipfilter_manual', 'unzoned_same_network', 'self_rule_skipped',
] as const

/**
 * What the Fix button does: "assign" opens the assign dialog for a chosen zone (a draft change), "plan" opens
 * the plan window, whose steps realign Proxmox. The drifts neither of them repairs (a rule or an object that
 * is not ours, a member without an IP) have no fix: they carry a hint on what to do in Proxmox instead. "allow" adds
 * the address the IP filter held back to the additional addresses of the guest (a draft change, after a confirmation). "rules"
 * opens the Assignment rules section of the Policy sub-tab (ProxCenter's own VM matches a rule: the admin edits the rules).
 */
export type DriftFix = 'assign' | 'plan' | 'allow' | 'rules'

/** `note`: a remark on the row that is no error (a removal on hold while an associated cluster cannot be read). */
export type DriftLabel = { title: string; detail: string; fixable: boolean; fix: DriftFix | null; hint: string | null; note?: string | null }

/**
 * The drifts about the clusters of a shared policy themselves, first in the list: an associated cluster that cannot be
 * read (`object` is its connection ID), and a cluster firewall kept off after an emergency stop was lifted (`object` is
 * that cluster's connection ID), a cluster whose firewall was switched off in Proxmox (`object` is its connection ID) and a node
 * whose firewall service is stopped (`object` is the node name). None has a fix here nor can be ignored: they end on their own once the cause is gone.
 */
export const CLUSTER_DRIFT_KINDS = ['cluster_firewall_off', 'firewall_service_stopped', 'stop_lift_held', 'peer_unreadable'] as const

const isClusterKind = (kind: string): kind is (typeof CLUSTER_DRIFT_KINDS)[number] => (CLUSTER_DRIFT_KINDS as readonly string[]).includes(kind)

/** Whether "Ignore" is offered for a drift: never for a drift about a cluster of the policy. */
export function canIgnoreDrift(d: Pick<MicrosegDrift, 'kind'>): boolean {
  return !isClusterKind(d.kind)
}

/** The kinds whose `detail.held` says a removal waits until every associated cluster can be read. */
const HOLDABLE = new Set(['ipset_out_of_sync', 'local_set_desync'])

/** `t` is the translator of the `microsegPilot.drifts.kind` namespace. */
type Translate = (key: string, values?: Record<string, string | number>) => string

const FIX_OF: Record<(typeof DRIFT_KINDS)[number], DriftFix | null> = {
  unzoned_running: 'assign',
  ambiguous_zone: 'assign',
  nic_firewall_off: 'plan',
  foreign_accept: null,
  // A group attached outside micro-segmentation: reviewed or detached in Security Groups, never by the engine.
  foreign_group: null,
  ipset_out_of_sync: 'plan',
  member_without_ip: null,
  object_collision: null,
  egress_rule_missing: 'plan',
  egress_rule_misplaced: 'plan',
  egress_rule_verdict: 'plan',
  known_rule_missing: 'plan',
  known_rule_extra: 'plan',
  local_set_desync: 'plan',
  egress_no_subnet: null,
  ipfilter_off: 'plan',
  ipfilter_list_changed: 'plan',
  // No automatic fix: the admin declares an address for the guest or leaves it without the filter.
  ipfilter_no_address: null,
  ipfilter_address_held: 'allow',
  // Informational: a list made by hand is left alone.
  ipfilter_manual: null,
  unzoned_same_network: 'assign',
  self_rule_skipped: 'rules',
}

const isKnown = (kind: string): kind is (typeof DRIFT_KINDS)[number] => (DRIFT_KINDS as readonly string[]).includes(kind)

const text = (value: unknown, fallback = '-'): string => (typeof value === 'string' && value ? value : fallback)

const list = (value: unknown): string => {
  const items = Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
  return items.length ? items.join(', ') : '-'
}

/** The rule a foreign accept is about, as the engine read it: "<source> <proto>/<dport>", whatever of it is known. */
function ruleOf(detail: Record<string, unknown>): string {
  const source = text(detail.source, '')
  const proto = text(detail.proto, '')
  const dport = text(detail.dport, '')
  const service = proto ? serviceLabel(proto, dport) : dport
  return [source, service].filter(Boolean).join(' ') || '-'
}

/** The values the translated detail of a drift reads from its `detail` object. */
function valuesOf(d: MicrosegDrift, t: Translate): Record<string, string | number> {
  // PVE names (ACCEPT, DROP) stay as they are; a disabled rule is said in the user's language.
  const verdict = (v: unknown) => (v === 'DISABLED' ? t('verdict.disabled') : text(v))
  // The destination of a rule: "" is every destination (mode "all"), "+pcz-_local" the local network set.
  const destination = (v: unknown) => {
    if (v === '') return t('destinationAll')
    return v === LOCAL_DEST ? t('destinationLocal') : text(v)
  }
  const detail = d.detail ?? {}
  return {
    name: text(detail.name, d.guest ? `${d.guest.type}/${d.guest.vmid}` : '-'),
    nics: list(detail.nics),
    rule: ruleOf(detail),
    pos: typeof detail.pos === 'number' ? detail.pos : '-',
    object: text(d.object),
    group: text(detail.group),
    desired: list(detail.desired),
    actual: list(detail.actual),
    zone: text(detail.zone),
    want: verdict(detail.want),
    have: verdict(detail.have),
    wantDest: destination(detail.want_dest),
    haveDest: destination(detail.have_dest),
    kind: d.kind,
    // The IP filter: the NIC and the address a drift is about, who holds it, what a list misses or has in excess.
    nic: text(detail.nic),
    addr: text(detail.addr),
    by: heldByLabel(text(detail.by), typeof detail.by_name === 'string' ? detail.by_name : undefined),
    missing: list(detail.missing),
    extra: list(detail.extra),
    networks: list(detail.networks),
    zones: list(detail.zones),
  }
}

/** Why the IP filter held an address back, as the wording of its detail: a member here, a member of a peer cluster, a source network of a flow, a member of another zone that reports it too. */
const HELD_VARIANT: Record<string, 'heldGuest' | 'heldPeer' | 'heldSource' | 'heldContested'> = { guest: 'heldGuest', peer: 'heldPeer', source: 'heldSource', contested: 'heldContested' }

/** The wording of an address held back: by its reason; a contested one names the other member only when it is on this cluster. */
function heldVariant(detail: MicrosegDrift['detail']): DetailVariant {
  const variant = HELD_VARIANT[typeof detail?.reason === 'string' ? detail.reason : ''] ?? null
  const named = typeof detail?.by === 'string' && detail.by !== ''
  return variant === 'heldContested' && !named ? 'heldContestedPeer' : variant
}

/** The wording of an IP filter drift that has several: the option taken off (not only missing lists), the reason an address is held. */
function filterVariant(d: MicrosegDrift): DetailVariant {
  if (d.kind === 'ipfilter_off') return d.detail?.option === false ? 'option' : null
  if (d.kind === 'ipfilter_address_held') return heldVariant(d.detail)
  return null
}

type DetailVariant = 'group' | 'collision' | 'known' | 'dest' | 'option' | 'heldGuest' | 'heldPeer' | 'heldSource' | 'heldContested' | 'heldContestedPeer' | null

const DETAIL_KEY: Record<Exclude<DetailVariant, null>, string> = {
  group: 'detailGroup', collision: 'detailCollision', known: 'detailKnown', dest: 'detailDest',
  option: 'detailOption', heldGuest: 'detailGuest', heldPeer: 'detailPeer', heldSource: 'detailSource', heldContested: 'detailContested', heldContestedPeer: 'detailContestedPeer',
}

/** Which wording of the detail a drift takes: a foreign rule in a group, a zone that cannot block, a misplaced known rule, a rule aimed at another destination. */
function detailVariant(d: MicrosegDrift): DetailVariant {
  if (d.kind === 'foreign_accept' && !d.guest) return 'group'
  if ((d.kind === 'egress_rule_missing' || d.kind === 'egress_rule_verdict') && d.detail?.reason === 'collision') return 'collision'
  if (d.kind === 'egress_rule_misplaced' && d.object === KNOWN_GROUP) return 'known'
  // A rule at the right verdict but aimed at the wrong destination: the detail carries both (an empty one is "all").
  if (d.kind === 'egress_rule_verdict' && (typeof d.detail?.want_dest === 'string' || typeof d.detail?.have_dest === 'string')) return 'dest'
  return filterVariant(d)
}

function hintKeyOf(d: MicrosegDrift, collided: boolean): string {
  if (d.kind === 'foreign_accept') return d.guest ? 'foreign_accept.hint' : 'foreign_accept.hintGroup'
  return collided ? `${d.kind}.hintCollision` : `${d.kind}.hint`
}

/**
 * The label of a drift about a cluster: named as the user knows it (`clusterName`), never with the name or the ID the
 * backend sent, and in general words ("an associated cluster") for a cluster the user cannot see.
 */
function clusterDriftLabel(d: MicrosegDrift, t: Translate, clusterName?: (id: string) => string): DriftLabel {
  // A node is named by the engine itself: its name is not a cluster the user may or may not see.
  if (d.kind === 'firewall_service_stopped') {
    const node = nodeOfDrift(d)
    return { title: t(`${d.kind}.title`, { node }), detail: t(`${d.kind}.detail`, { node }), fixable: false, fix: null, hint: t(`${d.kind}.hint`), note: null }
  }
  const id = d.object ?? ''
  const name = id ? clusterName?.(id) : undefined
  const known = !!name && name !== id
  const values: Record<string, string> = known ? { name } : {}
  const suffix = known ? '' : 'Unknown'
  return {
    title: t(`${d.kind}.title${suffix}`, values),
    detail: t(`${d.kind}.detail${suffix}`, values),
    fixable: false,
    fix: null,
    hint: t(`${d.kind}.hint`),
    note: null,
  }
}

/** The node a `firewall_service_stopped` drift is about: its `detail.node`, else its object. */
function nodeOfDrift(d: MicrosegDrift): string {
  return text(d.detail?.node, text(d.object))
}

/** The name a drift about a cluster shows in its Object column: the user's name for it, else `other`. */
export function clusterDriftSubject(d: MicrosegDrift, other: string, clusterName?: (id: string) => string): string {
  if (d.kind === 'firewall_service_stopped') return nodeOfDrift(d)
  const id = d.object ?? ''
  const name = id ? clusterName?.(id) : undefined
  return name && name !== id ? name : other
}

/**
 * Title, one-line detail and fix of a drift; an unknown kind gets a generic label and no fix. `clusterName` names the
 * clusters of a shared policy (the drifts about a cluster).
 */
export function driftLabel(d: MicrosegDrift, t: Translate, clusterName?: (id: string) => string): DriftLabel {
  if (isClusterKind(d.kind)) return clusterDriftLabel(d, t, clusterName)
  const values = valuesOf(d, t)
  if (!isKnown(d.kind)) return { title: t('generic.title', values), detail: t('generic.detail', values), fixable: false, fix: null, hint: null, note: null }
  // A foreign rule inside one of our groups has no guest: its detail names the group.
  const variant = detailVariant(d)
  const detailKey = `${d.kind}.${variant ? DETAIL_KEY[variant] : 'detail'}`
  // A verdict the zone cannot reach because pcz-_local is not ours is no plan's job: Proxmox holds the fix.
  const collided = variant === 'collision'
  const fix = collided ? null : FIX_OF[d.kind]
  const hintKey = hintKeyOf(d, collided)
  const note = HOLDABLE.has(d.kind) && d.detail?.held === true ? t('heldNote') : null
  return { title: t(`${d.kind}.title`, values), detail: t(detailKey, values), fixable: fix !== null, fix, hint: fix === null ? t(hintKey, values) : null, note }
}

/** The kinds a guest can carry several times, once per NIC or per address: their key names both. */
const PER_ADDRESS_KINDS: ReadonlySet<string> = new Set(['ipfilter_list_changed', 'ipfilter_address_held'])

/**
 * Identity of a drift for "Ignore": the kind, the guest (type and vmid, like the backend), the object and the rule
 * position; for an IP filter drift reported per NIC or per address, the NIC and the address too.
 */
export function driftKey(d: MicrosegDrift): string {
  const pos = typeof d.detail?.pos === 'number' ? String(d.detail.pos) : ''
  const base = [d.kind, d.guest ? guestKey(d.guest) : '', d.object ?? '', pos]
  if (!PER_ADDRESS_KINDS.has(d.kind)) return base.join('|')
  return [...base, text(d.detail?.nic, ''), text(d.detail?.addr, '')].join('|')
}

/** Identity of a drift of one cluster of a shared policy: two clusters can report the same guest or object. */
export function clusterDriftKey(d: MicrosegDrift, connectionId: string): string {
  return `${connectionId}|${driftKey(d)}`
}

/** The zone a drift is about (its detail names it by name or id), when the policy holds it. */
export function zoneOfDrift(d: MicrosegDrift, zones: MicrosegZone[]): MicrosegZone | null {
  const ref = d.detail?.zone
  if (typeof ref !== 'string' || !ref) return null
  return zones.find(z => z.id === ref || z.name === ref) ?? null
}
