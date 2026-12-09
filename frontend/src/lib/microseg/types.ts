// src/lib/microseg/types.ts
//
// The JSON the orchestrator's micro-segmentation API speaks (snake_case, as
// the Go json tags in internal/microseg/{models,engine_result,drift,preflight,
// inventory}.go and the envelopes of internal/api/microseg*.go).

import type { NamedNetwork } from './namedNetworks'

export type GuestType = 'qemu' | 'lxc'

export type GuestRef = { node: string; type: GuestType; vmid: number }

export type ZoneState = 'disabled' | 'observe' | 'enforce'
export type ZoneEnforcement = 'guest' | 'vnet'

/** Outbound (egress) filtering of a zone, independent of its inbound state. */
export type EgressState = 'off' | 'observe' | 'enforce'
/** What outbound filtering covers: the local network (the subnets of the zoned VMs) or the local network and Internet. */
export type EgressMode = 'local' | 'all'
export type FlowDirection = 'in' | 'out'

export type MicrosegSettings = {
  light_interval_sec: number
  ips_interval_sec: number
  full_interval_sec: number
  log_interval_sec: number
  ready_after_hours: number
  write_cap: number
  observe_log_rate_limit: string
  /** Owned by the engine, never sent back. */
  original_log_rate_limit: string
  notify_drift: boolean
  notify_paused: boolean
  notify_unprotected: boolean
  notify_blocked: boolean
  /** Membership changes without a click in ProxCenter; absent (a policy saved before them) means on. */
  notify_zone_entered?: boolean
  notify_zone_left?: boolean
  notify_group_joined?: boolean
  /** Optional: the addresses ProxCenter reaches the guests from, instead of the detected one (max 16). */
  self_ips?: string[]
  /** Optional: the networks the admin named (max 64); the orchestrator answers their CIDR in its canonical form. */
  networks?: NamedNetwork[]
}

/** The policy row of a connection (Go `Policy`). */
export type MicrosegPolicyRecord = {
  id: string
  connection_id: string
  tag_prefix: string
  version: number
  settings: MicrosegSettings
  emergency_stop: boolean
  /** The stop switched the cluster firewall off (kept by the engine until the stop is lifted). */
  stop_cluster_disabled?: boolean
  /**
   * The IP filter of the zone members: each member may only send from its own addresses once a zone is enforced.
   * Absent on an orchestrator that does not know it: the feature is not shown then.
   */
  ip_filter?: boolean
  /** What the admin set per guest for the IP filter; null or absent reads as none. */
  guest_filters?: GuestIPFilter[] | null
  created_at: string
  updated_at: string
  updated_by: string
}

/** What the admin set for the IP filter of one guest (Go `GuestIPFilter`): left without the filter, and/or more allowed addresses. */
export type GuestIPFilter = {
  /** The cluster of the guest; the server stamps the URL's cluster when it is omitted. */
  connection_id?: string
  type: GuestType
  vmid: number
  name?: string
  /** The guest is left without the filter. */
  disabled?: boolean
  /** More addresses the guest may send from: IPv4 or IPv6 addresses, or CIDRs. */
  extra?: string[]
}

/** What a guest gets once the policy filters: filtered, left out by the admin, a hand-made list, or a NIC without a known address. */
export type IPFilterMode = 'on' | 'excluded' | 'manual' | 'no_address' | (string & {})

/** An address the guest reports that was not added: held by a member of another zone (here or on a peer cluster), or inside a source network of a flow. */
export type IPFilterHeld = { nic: string; addr: string; reason: 'guest' | 'peer' | 'source' | 'contested' | (string & {}); by?: string; by_name?: string }

/** One member of a zone in GET /ipfilter. */
export type IPFilterGuest = {
  node: string
  type: GuestType
  vmid: number
  name: string
  zone: string
  mode: IPFilterMode
  /** Proxmox filters the guest right now. */
  applied: boolean
  /** The allowed addresses per NIC ("net0"), the technical ones included (0.0.0.0, fe80::...). */
  nics: Record<string, string[]>
  held: IPFilterHeld[] | null
  /** The NICs without a known address. */
  no_address: string[] | null
  /** The NICs whose list was made by hand. */
  manual: string[] | null
  /** The NICs without a static IPv4. */
  dhcp: string[]
  /** Source addresses seen in the outbound log that the lists would drop. */
  unknown: string[]
  extra: string[] | null
}

/** GET /ipfilter (the engine's memory, no Proxmox call). `computed` is false until the first full run after the orchestrator started. */
export type MicrosegIPFilter = { enabled: boolean; computed: boolean; computed_at: string | null; guests: IPFilterGuest[] }

export type MicrosegZone = {
  id: string
  policy_id: string
  name: string
  label: string
  color: string
  enforcement: ZoneEnforcement
  vnet_id: string
  state: ZoneState
  isolate_members: boolean
  observe_since: string | null
  /** Absent on lot-1 data: off. Only meaningful while `state` is observe or enforce, see `zoneEgress`. */
  egress_state?: EgressState
  /** Absent: 'local'. */
  egress_mode?: EgressMode
  egress_observe_since?: string | null
  /** The address of the router of the zone's network; absent or empty when unknown (an older orchestrator). */
  gateway?: string
}

/** The effective outbound state of a zone: absent, or a zone neither observed nor enforced, is off. */
export function zoneEgress(z: Pick<MicrosegZone, 'state' | 'egress_state'>): EgressState {
  if (z.state !== 'observe' && z.state !== 'enforce') return 'off'

  return z.egress_state === 'observe' || z.egress_state === 'enforce' ? z.egress_state : 'off'
}

export type FlowOrigin = 'manual' | 'learned' | (string & {})

export type MicrosegFlow = {
  id: string
  policy_id: string
  src_zone_id: string
  src_cidr: string
  dst_zone_id: string
  dst_cidr: string
  proto: string
  dport: string
  comment: string
  origin: FlowOrigin
  created_by: string
  /** A group as the source or the destination of the flow; empty or absent when the end is a zone or an address. */
  src_selection_id?: string
  dst_selection_id?: string
}

export type CriterionField = 'name' | 'tag' | 'pool' | 'node' | 'type' | 'os'
export type CriterionOp = 'equals' | 'starts_with' | 'contains' | 'regex'

/** One condition on a guest; the criteria of a rule are AND-ed. */
export type Criterion = { field: CriterionField; op: CriterionOp; value: string }

/** A rule that places the guests matching `match` in a zone; the first matching rule (position 0 first) wins. */
export type MicrosegAssignment = {
  id: string
  policy_id: string
  position: number
  zone_id: string
  match: Criterion[]
  comment: string
}

/**
 * A guest picked by hand in a group, on the cluster `connection_id`. Empty: the policy's first connection
 * (`MicrosegPolicy.legacy_connection_id`), never the cluster the tab is on.
 */
export type SelectionGuest = { connection_id: string; type: GuestType; vmid: number; name: string }

/** A dynamic group: a guest belongs to it when it matches one of `rules` (OR-ed, each AND-ed criteria) or is in `guests`. */
export type MicrosegSelection = {
  id: string
  policy_id: string
  /** Immutable once created. */
  name: string
  label: string
  color: string
  rules: Criterion[][]
  guests: SelectionGuest[]
}

export type MembershipState = 'placed' | 'excluded' | 'deferred' | 'self_skipped' | 'ambiguous' | 'none'

/** Where a guest sits as the last revision places it. `origin` is "tag" or the ID of the rule (empty unless placed). */
export type GuestMembership = {
  node: string
  type: GuestType
  vmid: number
  name: string
  zone_id: string
  origin: string
  selections: string[]
  state: MembershipState
}

/** GET /membership: `computed` false means the engine holds no inventory yet, the list means nothing. */
export type MicrosegMembership = { computed: boolean; guests: GuestMembership[] }

export type MembershipGuestRef = { node: string; type: GuestType; vmid: number; name: string }
export type MembershipMove = { ref: MembershipGuestRef; from_zone_id: string; to_zone_id: string }

/** POST /membership/preview: `deferred` are the guests the candidate cannot judge yet (addresses or OS not known). */
export type MembershipPreview = {
  computed: boolean
  matches: MembershipGuestRef[]
  moves: MembershipMove[]
  deferred: MembershipGuestRef[]
  /** No usable address of ProxCenter is known: a rule may then place the ProxCenter VM. False when not said. */
  self_unknown: boolean
}

/** Exactly one of `match` (a rule) and `rules` (a group) goes with the request. */
export type MembershipPreviewInput = {
  match?: Criterion[]
  rules?: Criterion[][]
  /** Replaces this rule instead of adding a new one. */
  assignment_id?: string
  position?: number
  zone_id?: string
}

/** A guest named by an exception: its name is the one it had when the exception was saved. */
export type GuestRefLite = { type: GuestType; vmid: number; name: string }

export type ExceptionService = { proto: string; dport: string }

/**
 * An exception of a zone (Go `Exception`): these source guests may reach these member guests of the zone, on these
 * services, whatever the flows of the zone say.
 */
export type MicrosegException = {
  id: string
  policy_id: string
  /** The cluster the exception belongs to. */
  connection_id: string
  zone_id: string
  sources: GuestRefLite[]
  destinations: GuestRefLite[]
  services: ExceptionService[]
  comment: string
  created_by: string
}

export type PendingMember = {
  id: string
  policy_id: string
  connection_id: string
  node: string
  type: GuestType
  vmid: number
  zone_id: string
}

export type SuggestionKind = 'would_block' | 'blocked'
export type SuggestionStatus = 'pending' | 'accepted' | 'dismissed'

export type MicrosegSuggestion = {
  id: string
  policy_id: string
  connection_id: string
  kind: SuggestionKind
  /** Absent: 'in'. Outbound: `src_*` is the emitting zone, `dst_*` the destination. */
  direction?: FlowDirection
  src_key: string
  src_ip: string
  src_zone_id: string
  /** The destination: a zone id, an IP, or `0.0.0.0/0` / `::/0` for the aggregate "many destinations". Absent on lot-1 data. */
  dst_key?: string
  dst_ip: string
  /** Empty for an outbound flow to a destination outside any zone. */
  dst_zone_id: string
  proto: string
  dport: string
  hits: number
  first_seen: string
  last_seen: string
  status: SuggestionStatus
  /**
   * The hits by source and destination address, the busiest first (at most 20): a suggestion counts every flow between
   * two zones. Absent on a row recorded before it: `src_ip` and `dst_ip` then hold one sample pair.
   */
  pairs?: Array<{ src_ip: string; dst_ip: string; hits: number }>
  /** The node whose firewall log last showed the flow; absent on a row recorded before it. */
  node?: string
}

/** The aggregate outbound row: "many destinations". */
export function isAggregateDst(s: { dst_key?: string }): boolean {
  return s.dst_key === '0.0.0.0/0' || s.dst_key === '::/0'
}

/** What a revision froze: the tag prefix, the zones, the flows and the exceptions. */
export type MicrosegSnapshot = {
  tag_prefix: string
  zones: MicrosegZone[]
  flows: MicrosegFlow[]
  /** Absent on a revision taken before the exceptions existed: read as none. */
  exceptions?: MicrosegException[]
  /** Absent on a revision taken before the rules and the groups existed: read as none. */
  assignments?: MicrosegAssignment[]
  selections?: MicrosegSelection[]
}

/**
 * A revision. GET /policy returns `last_revision` WITHOUT its snapshot;
 * GET /revisions returns it.
 */
export type MicrosegRevision = {
  id: string
  version: number
  author: string
  created_at: string
  snapshot?: MicrosegSnapshot
}

/** One cluster (connection) linked to the policy. */
export type MicrosegCluster = {
  connection_id: string
  active: boolean
  stop_cluster_disabled: boolean
  policy_id: string
  created_at: string
  activated_at: string | null
}

/** GET /policy. */
export type MicrosegPolicy = {
  policy: MicrosegPolicyRecord
  /** Every cluster linked to the policy (one for a policy that is not shared). */
  clusters: MicrosegCluster[]
  zones: MicrosegZone[]
  flows: MicrosegFlow[]
  /** Always a list on the browser side: the client reads an older orchestrator, which does not send it, as none. */
  exceptions: MicrosegException[]
  /** Always lists on the browser side too (an older orchestrator sends neither). */
  assignments: MicrosegAssignment[]
  selections: MicrosegSelection[]
  pending_members: PendingMember[]
  last_revision: MicrosegRevision | null
  version: number
  pending_changes: boolean
  /**
   * The cluster of a row saved without one (a group guest): the policy's first connection, empty when that cluster
   * left the policy. Read as `policy.connection_id` from an orchestrator that does not send it (one cluster per policy).
   */
  legacy_connection_id?: string
  /** The addresses the preflight takes as ProxCenter's (absent on an older orchestrator). */
  self_ips_effective?: string[]
  /** Where they come from: the settings, the install script (PROXCENTER_HOST_IPS) or the detection. */
  self_ips_source?: SelfIpsSource
  /** The only address known is the detected one of a container network, which Proxmox never sees. */
  self_ips_docker_internal?: boolean
}

export type SelfIpsSource = 'settings' | 'install' | 'detected'

export type StepKind =
  | 'cluster.ratelimit' | 'ipset.create' | 'ipset.sync' | 'group.create' | 'group.rules'
  | 'guest.tags' | 'guest.group' | 'guest.nic' | 'guest.enable' | 'guest.observe.add'
  | 'guest.observe.remove' | 'guest.policy' | 'guest.restore' | 'guest.release'
  | 'group.delete' | 'ipset.delete' | 'rule.move'
  | 'guest.ipfilter.set' | 'guest.ipfilter.sync' | 'guest.ipfilter.enable' | 'guest.ipfilter.remove' | (string & {})

/** One step of a plan, or one step outcome (Go `StepRef`). */
export type StepRef = {
  index: number
  kind: StepKind
  object: string
  guest?: GuestRef
  summary: string
  error?: string
}

/** A step of the plan window (alias of StepRef, kept for the brief's name). */
export type PlanStep = StepRef

export type MicrosegRunResult = {
  guests: number
  members: number
  /** "check" on the full run a manual check asked for (POST /check), "peer" on a run a linked cluster asked for; absent on a scheduled run. */
  trigger?: 'check' | 'peer' | (string & {})
  steps: number
  done?: StepRef[]
  failed?: StepRef[]
  not_run?: StepRef[]
  truncated?: boolean
  held?: boolean
  interrupted?: boolean
  collisions?: string[]
  foreign_rules?: string[]
  ambiguous?: GuestRef[]
  unread?: GuestRef[]
  drifts: number
  with_ips?: number
  events?: number
  suggestions?: number
  /** The nodes whose log page was full: the rest is read on the next run. */
  log_truncated?: string[]
  /** The nodes whose log rotated since the previous read: the last lines of the old file are not read. */
  log_rotated?: string[]
  errors?: string[]
  /** Ingress events left out because their destination is not the guest that logged them (flooded bridge). */
  dropped_foreign_dst?: number
  plan?: StepRef[]
  /** Draft version the plan was computed from. */
  version?: number
  revision_id?: string
  pending_applied?: number
  complete?: boolean
  notes?: string[]
  /** The run was written while the emergency stop holds the cluster firewall off. */
  stop_active?: boolean
  /** Where a plan, an application or a removal still running stands; the outcome of the run replaces it. */
  progress?: MicrosegRunProgress
}

/**
 * `waiting`: another run holds the connection. `reading`: `done` of `total` guests are read.
 * `writing`: `done` of `total` steps of the plan are over. `total` is 0 while it is not known.
 */
export type MicrosegRunProgress = { phase: 'waiting' | 'reading' | 'writing' | (string & {}); done: number; total: number }

/** Why a cluster of a group has no run to follow. */
export type GroupRunError = 'no_client' | 'engine_stopped' | 'internal' | 'stopped' | (string & {})

/** The run started on one cluster of the group, or the reason it did not start. */
export type GroupRun = { connection_id: string; run_id?: string; error?: GroupRunError }

/** The answer of a lifecycle route (202): `runs` is absent on an orchestrator that does not know shared policies. */
export type RunStarted = { run_id: string; runs?: GroupRun[] }

export type RunKind = 'light' | 'ips' | 'full' | 'log' | 'targeted' | 'plan' | 'apply' | 'remove'
export type RunStatus = 'running' | 'done' | 'failed'

export type MicrosegRun = {
  id: string
  policy_id: string
  connection_id: string
  kind: RunKind | (string & {})
  status: RunStatus
  started_at: string
  duration_ms: number
  api_calls: number
  writes: number
  /** On GET /runs/{id}; GET /runs (list) carries it for the engine loops only (light, ips, full, log, targeted). */
  result?: MicrosegRunResult | null
  /** GET /runs: the revision an application or a restore recorded; absent while it runs, or when it recorded none. */
  revision_id?: string
  error: string
}

export type DriftKind =
  | 'unzoned_running' | 'nic_firewall_off' | 'foreign_accept' | 'foreign_group' | 'ipset_out_of_sync'
  | 'member_without_ip' | 'ambiguous_zone' | 'object_collision' | 'peer_unreadable' | 'stop_lift_held' | 'cluster_firewall_off' | 'firewall_service_stopped'
  | 'ipfilter_off' | 'ipfilter_list_changed' | 'ipfilter_no_address' | 'ipfilter_address_held' | 'ipfilter_manual' | 'unzoned_same_network' | (string & {})

export type MicrosegDrift = {
  kind: DriftKind
  guest?: GuestRef
  object?: string
  detail?: Record<string, unknown>
}

/** GET /drifts. `computed` is false until the first full run after an orchestrator restart or a leader change. */
export type MicrosegDriftList = { drifts: MicrosegDrift[]; computed: boolean }

export type PreflightStatus = 'pass' | 'warn' | 'fail'

export type PreflightCheck = {
  id: string
  status: PreflightStatus
  detail?: Record<string, unknown>
  fix?: string
}

export type MicrosegRunSummary = {
  started_at: string
  status: RunStatus
  api_calls: number
  writes: number
}

export type MicrosegCoverage = { running: number; zoned: number; members: number; protected: number }

/** What the engine reports of the Proxmox cluster firewall. */
export type ClusterFirewallState = 'enabled' | 'disabled' | 'unknown'

/** GET /status. */
export type MicrosegStatus = {
  engine: {
    paused_until: string | null
    held: boolean
    /** A manual check is queued and its full run has not started yet (absent on an orchestrator without the check). */
    check_pending?: boolean
    /**
     * The Proxmox cluster firewall as the engine last read it: the Emergency stop turns it off in one request
     * (absent on an orchestrator that does not report it).
     */
    cluster_firewall?: ClusterFirewallState
    last_runs: Record<string, MicrosegRunSummary>
    last_log: string | null
    /** The log reading per node (absent on an orchestrator without it). */
    log_nodes?: MicrosegLogNode[]
    /**
     * Since when (ISO) the engine's passes cannot reach the PVE API of this cluster; absent while it is reachable, before
     * a pass failed, or on an older orchestrator. Cleared by the next pass that reaches it (about a minute).
     */
    unreachable_since?: string
  }
  /** Null until the first full run after an orchestrator restart or a leader change: nothing is measured yet. */
  coverage: MicrosegCoverage | null
  /** When the coverage was measured (ISO), absent while `coverage` is null. */
  coverage_at?: string
  zones_by_state: Record<ZoneState, number>
  emergency_stop: boolean
}

export type MicrosegLogNode = {
  node: string
  lines_last: number
  lines_per_min_15m: number
  lag_seconds: number
  full_pages_24h: number
  /**
   * How the log of the node reaches the engine: read through the Proxmox API, or sent by the forwarder installed on the
   * node (a setting of the cluster connection). Absent on an orchestrator without the forwarder: the API. The fields
   * below are those of a forwarder.
   */
  source?: 'api' | 'forwarder'
  /** `installed` once the forwarder runs; anything else, it does not. */
  state?: string
  /** Nothing came from the node for two minutes: its lines wait on it, nothing is read through the API meanwhile. */
  silent?: boolean
  /** The ingestion budget is reached: the node keeps its lines until the next pass. */
  paused?: boolean
  /** When the last line was received (ISO), absent before the first one. */
  last_line_at?: string
  queue_bytes?: number
  dropped?: number
  budget_hits_24h?: number
  /** What the last check found changed on the node, absent when it is as installed. */
  drift?: string
}

export type SuggestionAction = 'accept' | 'accept_cidr' | 'dismiss'

export type ZoneInput = {
  /** Present: PUT /zones/{id}; absent: POST /zones. */
  id?: string
  version: number
  name: string
  enforcement: ZoneEnforcement
  label?: string
  color?: string
  vnet_id?: string
  isolate_members?: boolean
  /** The orchestrator ignores `egress_state` on a zone write: it changes through setZoneEgressState. */
  egress_mode?: EgressMode
  /** The address of the router of the zone's network, empty when unknown. */
  gateway?: string
}

export type FlowInput = {
  /** Present: PUT /flows/{id}; absent: POST /flows. */
  id?: string
  version: number
  proto: string
  src_zone_id?: string
  src_cidr?: string
  dst_zone_id?: string
  dst_cidr?: string
  dport?: string
  comment?: string
  origin?: string
  src_selection_id?: string
  dst_selection_id?: string
}

export type AssignmentInput = {
  /** Present: PUT /assignments/{id}; absent: POST /assignments (the new rule goes last). */
  id?: string
  version: number
  zone_id: string
  match: Criterion[]
  comment?: string
}

export type SelectionInput = {
  /** Present: PUT /selections/{id}; absent: POST /selections. */
  id?: string
  version: number
  name: string
  label?: string
  color?: string
  rules: Criterion[][]
  guests: SelectionGuest[]
}

export type ExceptionInput = {
  /** Present: PUT /exceptions/{id}; absent: POST /exceptions. */
  id?: string
  version: number
  zone_id: string
  sources: GuestRefLite[]
  destinations: GuestRefLite[]
  services: ExceptionService[]
  comment?: string
}

export type PolicyUpdate = {
  version: number
  tag_prefix?: string
  /** Partial: omitted fields keep their value. */
  settings?: Partial<Omit<MicrosegSettings, 'original_log_rate_limit'>>
  /** Turns the IP filter of the zone members on or off (a draft change, applied with the next plan). */
  ip_filter?: boolean
  /** The WHOLE list of the per-guest settings of the IP filter: it replaces the stored one. */
  guest_filters?: GuestIPFilter[]
}

/** A pending member by type and vmid (the node it was queued on may have changed since). */
export type PendingKey = { type: GuestType; vmid: number }

/**
 * POST /members: queues `guests` for `zone_id` ('' removes them from any zone) and/or deletes the pending change of each
 * `clear` guest (the undo of a queued removal or move; a guest with none is ignored). `zone_id` goes with `guests` only.
 */
export type MembersInput =
  | { version: number; zone_id: string; guests: GuestRef[]; clear?: PendingKey[] }
  | { version: number; clear: PendingKey[] }

export type ResolveSuggestionsInput = {
  version: number
  ids: string[]
  action: SuggestionAction
  /** accept_cidr on an outbound row: IPv4 8..32 (default 24), IPv6 16..128 (default 64); refused on the aggregate. */
  prefix_len?: number
}

/** POST /check: the check is queued, the engine starts it at its next pass (up to a minute). */
export type CheckQueued = { queued: boolean; requested_at: string }

export type EmergencyStopResult = { accepted: boolean; applied_by: 'self' | 'leader'; on: boolean }

/** A flow the engine saw towards a zone guest (the orchestrator's in-memory ring, read from the node logs every minute). */
export type MicrosegEvent = {
  /** Monotonic per connection, the newest event has the highest: the exact cursor of the paging. */
  seq: number
  ts: string
  node: string
  vmid: number
  type: GuestType
  guest: string
  /** The zone of the guest the flow reached (its name when the event was seen: a renamed zone keeps the old name on past events). */
  zone: string
  /** The zone of the source, empty when the source is in none. */
  src_zone: string
  src_ip: string
  dst_ip: string
  proto: string
  dport: number | string
  verdict: SuggestionKind
  /** Absent: 'in'. */
  direction?: FlowDirection
}

/** One row of GET /traffic: the hits of a (zone, source zone, verdict) in the bucket that starts at `at`. */
export type MicrosegTrafficBucket = {
  at: string
  /** The zone of the guest that logged the flow. */
  zone: string
  /** The zone of the source, empty when the source is in none. */
  src_zone: string
  verdict: string
  hits: number
  /** Absent: 'in'. For 'out', `zone` is the emitting zone and `src_zone` the destination zone ('' outside). */
  direction?: FlowDirection
}

/** GET /traffic: the persisted history of the flows (7 days), `step` in seconds. */
export type MicrosegTraffic = { step: number; from: string; to: string; buckets: MicrosegTrafficBucket[] }

/**
 * One row of GET /volume: what sFlow estimated from `src_zone` to `dst_zone` ('' for an address in no zone) for one
 * service, in the bucket that starts at `at`. Each sample is counted in the direction of its conversation (client to
 * server): `port` is the service port, 0 for icmp, other and the services past the bound of a pair. `proto` is ''
 * when the services of a pair are summed (`group: 'pair'`).
 */
export type MicrosegVolumeBucket = {
  at: string
  src_zone: string
  dst_zone: string
  proto: string
  port: number
  bytes: number
  packets: number
  /** How many sFlow samples the estimate stands on; absent from an orchestrator that does not count them. */
  samples?: number
}

/** GET /volume: `covered` false means sFlow does not measure the connection (no OVS, no agent), not "no traffic". */
export type MicrosegVolume = { step: number; from: string; to: string; covered: boolean; buckets: MicrosegVolumeBucket[] }

/**
 * A bucket of GET /volume?group=guest: the same volume by pair of guests, `src_vmid` to `dst_vmid` (0 for an end that
 * is no guest of the connection), with the zones of the two ends when it was last counted.
 */
export type MicrosegVolumeGuestBucket = MicrosegVolumeBucket & { src_vmid: number; dst_vmid: number }

/** GET /volume?group=guest. */
export type MicrosegGuestVolume = Omit<MicrosegVolume, 'buckets'> & { buckets: MicrosegVolumeGuestBucket[] }

/** GET /events: newest first. */
export type MicrosegEventList = {
  events: MicrosegEvent[]
  /** The page stopped at the limit or the ring dropped older lines. */
  truncated: boolean
  /** Time of the oldest event returned, null for an empty list. */
  oldest: string | null
}
