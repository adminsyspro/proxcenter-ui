// src/lib/microseg/api.ts
//
// Browser client of the micro-segmentation API. Every call goes through the
// Next relay at /api/v1/firewall/microseg/{connectionId}/<route>.

import type {
  AssignmentInput, CheckQueued, EgressState, MicrosegCluster, RunStarted, ExceptionInput, FlowDirection, EmergencyStopResult, FlowInput, MembersInput, MicrosegDrift, MicrosegDriftList, MicrosegEventList, MicrosegException,
  MembershipPreview, MembershipPreviewInput, MicrosegAssignment, MicrosegFlow, MicrosegIPFilter, MicrosegMembership, MicrosegPolicy, MicrosegSelection,
  MicrosegRevision, MicrosegRun, MicrosegStatus, MicrosegSuggestion, MicrosegGuestVolume, MicrosegTraffic, MicrosegVolume, MicrosegZone, PolicyUpdate,
  PreflightCheck, ResolveSuggestionsInput, SelectionInput, SuggestionKind, SuggestionStatus, ZoneInput, ZoneState,
} from './types'

export class MicrosegApiError extends Error {
  readonly status: number
  readonly code: string
  readonly serverMessage?: string
  /** What the orchestrator adds to some refusals (SOCLE_MISSING: the failed socle check detail). */
  readonly detail?: Record<string, unknown>
  /** The connections a refusal names (CLUSTER_FIREWALL_OFF: the clusters whose firewall is off). */
  readonly connections?: string[]

  constructor(status: number, code: string, serverMessage?: string, detail?: Record<string, unknown>, connections?: string[]) {
    super(serverMessage || code)
    this.name = 'MicrosegApiError'
    this.status = status
    this.code = code
    this.serverMessage = serverMessage
    this.detail = detail
    this.connections = connections
  }
}

/** 409 VERSION_CONFLICT: the draft moved under the caller. */
export class MicrosegConflictError extends MicrosegApiError {
  constructor(serverMessage?: string) {
    super(409, 'VERSION_CONFLICT', serverMessage)
    this.name = 'MicrosegConflictError'
  }
}

/** The error codes that have their own message in the microsegPilot catalogue (the others read as generic). */
export const KNOWN_CODES: ReadonlySet<string> = new Set([
  'VERSION_CONFLICT', 'BUSY', 'ZONE_NAME_TAKEN', 'IN_USE', 'CONFLICT', 'INVALID', 'FEATURE_REQUIRED',
  'FORBIDDEN', 'NOT_FOUND', 'UNAUTHORIZED', 'NOT_LEADER', 'MICROSEG_UNAVAILABLE', 'ENGINE_STOPPED',
  'ORCHESTRATOR_ERROR', 'ORCHESTRATOR_TIMEOUT', 'PVE_ERROR', 'NETWORK', 'CHECK_PENDING', 'SOCLE_MISSING',
  'NOT_DEPLOYED', 'CLUSTER_FIREWALL_OFF', 'CLUSTER_NOT_EMPTY', 'TOO_MANY_CLUSTERS', 'CLUSTER_UNREADABLE',
])

/** i18n key of an error code (the strings live in the microsegPilot catalogue). */
export function microsegErrorKey(code: string | null | undefined): string {
  return code && KNOWN_CODES.has(code) ? `microsegPilot.errors.${code}` : 'microsegPilot.errors.generic'
}

/** The error key of anything a call may throw. */
export function microsegErrorKeyOf(error: unknown): string {
  return microsegErrorKey(error instanceof MicrosegApiError ? error.code : null)
}

function fallbackCode(status: number): string {
  if (status === 401) return 'UNAUTHORIZED'
  if (status === 403) return 'FORBIDDEN'
  if (status === 404) return 'NOT_FOUND'
  if (status === 409) return 'CONFLICT'
  if (status === 413 || status === 400) return 'INVALID'
  if (status === 504) return 'ORCHESTRATOR_TIMEOUT'
  if (status === 502) return 'ORCHESTRATOR_ERROR'
  return 'INTERNAL'
}

async function parseBody(res: Response): Promise<any> {
  const text = await res.text().catch(() => '')
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

async function toError(res: Response): Promise<MicrosegApiError> {
  const body = await parseBody(res)
  const code = typeof body?.code === 'string' && body.code ? body.code : fallbackCode(res.status)
  const message = typeof body?.error === 'string' ? body.error : undefined
  if (res.status === 409 && code === 'VERSION_CONFLICT') return new MicrosegConflictError(message)
  const detail = body?.detail && typeof body.detail === 'object' && !Array.isArray(body.detail) ? (body.detail as Record<string, unknown>) : undefined
  const connections = Array.isArray(body?.connections) ? (body.connections as unknown[]).filter((c): c is string => typeof c === 'string' && c !== '') : undefined
  return new MicrosegApiError(res.status, code, message, detail, connections)
}

/** GET and mutations of /clusters. */
export type MicrosegClusterList = { clusters: MicrosegCluster[]; max: number }

export type PageParams = { limit?: number; offset?: number }
export type ListRunsParams = PageParams
export type ListEventsParams = {
  limit?: number
  /** Paging cursor: only the events older than this `seq`, exactly. */
  before_seq?: number
  /** RFC3339 time filter: only the events older than it (not for paging, two events may share a second). */
  before?: string
  zone?: string
  verdict?: SuggestionKind
  /** An IP or a port, as a substring. */
  q?: string
}
/** `from` and `to` in RFC3339, `step` in seconds (a multiple of 300, 300 to 21600). */
export type TrafficParams = { from: string; to: string; step: number; direction?: FlowDirection }
/**
 * The volume read: the buckets of the window cut in `step` seconds, or summed (`totals`). A filter given, even empty,
 * keeps its value only: `src_zone: ''` keeps the sources in no zone.
 */
export type VolumeParams = {
  from: string
  to: string
  step?: number
  totals?: boolean
  group?: 'pair'
  src_zone?: string
  dst_zone?: string
  proto?: string
  port?: number
}

/** A read of the volume by pair of guests: the window, and the guests it is narrowed to (0: an end that is no guest). */
export type VolumeGuestParams = Pick<VolumeParams, 'from' | 'to' | 'step' | 'totals'> & { src_vmid?: number; dst_vmid?: number }

/** The query string of a read by pair of guests. */
export function volumeGuestQuery(p: VolumeGuestParams): string {
  const qs = new URLSearchParams({ group: 'guest', from: p.from, to: p.to })
  if (p.totals) qs.set('totals', '1')
  else if (p.step) qs.set('step', String(p.step))
  for (const k of ['src_vmid', 'dst_vmid'] as const) if (p[k] !== undefined) qs.set(k, String(p[k]))
  return `?${qs}`
}

/** The query string of a volume read: unlike query(), an empty zone filter is sent (it asks for no zone). */
export function volumeQuery(p: VolumeParams): string {
  const qs = new URLSearchParams({ from: p.from, to: p.to })
  if (p.totals) qs.set('totals', '1')
  else if (p.step) qs.set('step', String(p.step))
  if (p.group) qs.set('group', p.group)
  for (const k of ['src_zone', 'dst_zone', 'proto'] as const) if (p[k] !== undefined) qs.set(k, p[k] as string)
  if (p.port !== undefined) qs.set('port', String(p.port))
  return `?${qs}`
}
export type ListSuggestionsParams = PageParams & {
  kind?: SuggestionKind
  status?: SuggestionStatus
  zone?: string
  direction?: FlowDirection
  /** Keeps the flows of these services, each "proto" or "proto/dport" (20 at most). */
  service?: string[]
  /** "unknown" keeps the flows whose source is in no zone. */
  source?: 'unknown'
  /** Keeps the flows of one cluster of a shared policy (the server filters; a cluster outside the policy gives none). */
  connection?: string
}

function query(params: Record<string, string | number | string[] | undefined> = {}): string {
  const qs = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (Array.isArray(v)) for (const one of v) qs.append(k, one)
    else if (v !== undefined && v !== '') qs.set(k, String(v))
  }
  const s = qs.toString()
  return s ? `?${s}` : ''
}

/**
 * The reads of one run asked within this time share one request: the window of a check, the strip of runs and the
 * History sub-tab follow the same run at once, and each of them polls it.
 */
export const RUN_READ_SHARE_MS = 1000

const sharedRunReads = new Map<string, Promise<unknown>>()

function abortError(): Error {
  return new DOMException('The operation was aborted.', 'AbortError')
}

/** One request for every caller of `key` within RUN_READ_SHARE_MS; an aborted caller stops waiting, the others do not. */
function shared<T>(key: string, load: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  let pending = sharedRunReads.get(key) as Promise<T> | undefined
  if (!pending) {
    pending = load()
    sharedRunReads.set(key, pending)
    const forget = () => { setTimeout(() => { if (sharedRunReads.get(key) === pending) sharedRunReads.delete(key) }, RUN_READ_SHARE_MS) }
    pending.then(forget, forget)
  }
  if (!signal) return pending
  if (signal.aborted) return Promise.reject(abortError())
  const read = pending
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError())
    signal.addEventListener('abort', onAbort, { once: true })
    read.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

/** Forgets the shared reads (tests start each case from nothing). */
export function forgetSharedReads() {
  sharedRunReads.clear()
}

/**
 * The draft as the browser reads it: an orchestrator older than the exceptions, the assignment rules or the groups
 * does not send them, which reads as none (lists, empty selection ids on the flows). One that does not send the
 * cluster of the rows saved without one has a single cluster per policy: the one it was read through.
 */
function withExceptions(policy: MicrosegPolicy): MicrosegPolicy {
  if (!policy) return policy

  return {
    ...policy,
    legacy_connection_id: typeof policy.legacy_connection_id === 'string' ? policy.legacy_connection_id : policy.policy?.connection_id ?? '',
    exceptions: Array.isArray(policy.exceptions) ? policy.exceptions : [],
    assignments: Array.isArray(policy.assignments) ? policy.assignments : [],
    selections: Array.isArray(policy.selections)
      ? policy.selections.map(s => ({ ...s, rules: Array.isArray(s.rules) ? s.rules : [], guests: Array.isArray(s.guests) ? s.guests : [] }))
      : [],
    flows: Array.isArray(policy.flows)
      ? policy.flows.map(f => ({ ...f, src_selection_id: f.src_selection_id ?? '', dst_selection_id: f.dst_selection_id ?? '' }))
      : policy.flows,
  }
}

/**
 * A revision as the browser reads it: the groups of its snapshot always have their rules and guests, its rules their
 * criteria (a list the orchestrator wrote as null would break the comparison with the draft). A snapshot without the
 * groups or the rules (recorded before they existed) is left so: it held none.
 */
function withSnapshotLists(revision: MicrosegRevision): MicrosegRevision {
  const snap = revision?.snapshot
  if (!snap) return revision
  const { selections, assignments } = snap
  if (!Array.isArray(selections) && !Array.isArray(assignments)) return revision

  return {
    ...revision,
    snapshot: {
      ...snap,
      ...(Array.isArray(selections)
        ? { selections: selections.map(s => ({ ...s, rules: Array.isArray(s.rules) ? s.rules : [], guests: Array.isArray(s.guests) ? s.guests : [] })) }
        : {}),
      ...(Array.isArray(assignments) ? { assignments: assignments.map(a => ({ ...a, match: Array.isArray(a.match) ? a.match : [] })) } : {}),
    },
  }
}

export function microsegBaseUrl(connId: string): string {
  return `/api/v1/firewall/microseg/${encodeURIComponent(connId)}`
}

export type MicrosegApi = ReturnType<typeof microsegApi>

export function microsegApi(connId: string) {
  const base = microsegBaseUrl(connId)

  // Any 2xx is a success (200, and the 202 of the asynchronous runs).
  async function call<T>(method: string, route: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const init: RequestInit = { method, cache: 'no-store', signal }
    if (body !== undefined) {
      init.headers = { 'Content-Type': 'application/json' }
      init.body = JSON.stringify(body)
    }
    let res: Response
    try {
      res = await fetch(`${base}/${route}`, init)
    } catch (e) {
      if ((e as { name?: string })?.name === 'AbortError') throw e
      throw new MicrosegApiError(0, 'NETWORK', e instanceof Error ? e.message : undefined)
    }
    if (!res.ok) throw await toError(res)
    return (await parseBody(res)) as T
  }

  const id = encodeURIComponent

  return {
    getPolicy: async (signal?: AbortSignal) => withExceptions(await call<MicrosegPolicy>('GET', 'policy', undefined, signal)),
    savePolicy: (body: PolicyUpdate) => call<{ version: number; policy: MicrosegPolicy['policy'] }>('PUT', 'policy', body),
    /** R66: the draft back to the last applied revision (empty without one); the answer is the new draft. */
    discardDraft: async (version: number) => withExceptions(await call<MicrosegPolicy>('POST', 'policy/discard', { version })),

    saveZone: ({ id: zoneId, ...body }: ZoneInput) =>
      call<{ version: number; zone: MicrosegZone }>(zoneId ? 'PUT' : 'POST', zoneId ? `zones/${id(zoneId)}` : 'zones', body),
    deleteZone: (zoneId: string, version: number) => call<{ version: number }>('DELETE', `zones/${id(zoneId)}`, { version }),
    setZoneState: (zoneId: string, state: ZoneState, version: number) =>
      call<RunStarted>('POST', `zones/${id(zoneId)}/state`, { version, state }),
    /** Outbound state of a zone (same answer as setZoneState); 400 on a disabled zone, 409 on a stale version. */
    setZoneEgressState: (zoneId: string, state: EgressState, version: number) =>
      call<RunStarted>('POST', `zones/${id(zoneId)}/egress-state`, { state, version }),

    saveFlow: ({ id: flowId, ...body }: FlowInput) =>
      call<{ version: number; flow: MicrosegFlow }>(flowId ? 'PUT' : 'POST', flowId ? `flows/${id(flowId)}` : 'flows', body),
    deleteFlow: (flowId: string, version: number) => call<{ version: number }>('DELETE', `flows/${id(flowId)}`, { version }),

    saveAssignment: ({ id: assignmentId, ...body }: AssignmentInput) =>
      call<{ version: number; assignment: MicrosegAssignment }>(assignmentId ? 'PUT' : 'POST', assignmentId ? `assignments/${id(assignmentId)}` : 'assignments', body),
    deleteAssignment: (assignmentId: string, version: number) => call<{ version: number }>('DELETE', `assignments/${id(assignmentId)}`, { version }),
    /** Moves a rule to `position` (0 first, clamped to the list); the version goes as `expected_version`. */
    moveAssignment: (assignmentId: string, position: number, version: number) =>
      call<{ version: number }>('POST', `assignments/${id(assignmentId)}/move`, { position, expected_version: version }),

    saveSelection: ({ id: selectionId, ...body }: SelectionInput) =>
      call<{ version: number; selection: MicrosegSelection }>(selectionId ? 'PUT' : 'POST', selectionId ? `selections/${id(selectionId)}` : 'selections', body),
    deleteSelection: (selectionId: string, version: number) => call<{ version: number }>('DELETE', `selections/${id(selectionId)}`, { version }),

    /** Where each guest sits as the last revision places it (the engine's memory, no Proxmox call, no audit). */
    membership: async (signal?: AbortSignal): Promise<MicrosegMembership> => {
      const body = await call<Partial<MicrosegMembership> | null>('GET', 'membership', undefined, signal)
      const guests = (Array.isArray(body?.guests) ? body.guests : []).map(g => ({ ...g, selections: Array.isArray(g.selections) ? g.selections : [] }))

      return { computed: body?.computed === true, guests }
    },
    /** A read-only dry run of a rule (`match`) or of a group (`rules`) against the guests the engine knows. */
    previewMembership: async (input: MembershipPreviewInput, signal?: AbortSignal): Promise<MembershipPreview> => {
      const body = await call<Partial<MembershipPreview> | null>('POST', 'membership/preview', input, signal)

      return {
        computed: body?.computed === true,
        matches: Array.isArray(body?.matches) ? body.matches : [],
        moves: Array.isArray(body?.moves) ? body.moves : [],
        deferred: Array.isArray(body?.deferred) ? body.deferred : [],
        self_unknown: body?.self_unknown === true,
      }
    },

    saveException: ({ id: exceptionId, ...body }: ExceptionInput) =>
      call<{ version: number; exception: MicrosegException }>(exceptionId ? 'PUT' : 'POST', exceptionId ? `exceptions/${id(exceptionId)}` : 'exceptions', body),
    deleteException: (exceptionId: string, version: number) => call<{ version: number }>('DELETE', `exceptions/${id(exceptionId)}`, { version }),

    setMembers: (body: MembersInput) => call<{ version: number }>('POST', 'members', body),

    startPlan: () => call<RunStarted>('POST', 'plan'),
    startApply: (version: number) => call<RunStarted>('POST', 'apply', { version }),
    startRemove: () => call<RunStarted>('POST', 'remove'),
    confirmWrites: () => call<{ ok: boolean; was_held: boolean }>('POST', 'confirm-writes'),
    /** The leader answers 200, a follower 202 (applied by the leader within a minute). */
    emergencyStop: (on: boolean) => call<EmergencyStopResult>('POST', 'emergency-stop', { on }),

    /** Turns the cluster firewall of this cluster back on, after the node access rules check (409 SOCLE_MISSING without them); under an emergency stop nothing is written and the lift turns it on (`at_lift`). */
    enableClusterFirewall: () => call<{ ok: boolean; cluster_firewall: 'enabled' | 'already_enabled' | 'at_lift' }>('POST', 'cluster-firewall/enable'),

    /** Queues a manual check (IP collection, then a full run); 409 CHECK_PENDING while one is queued. */
    checkNow: () => call<CheckQueued>('POST', 'check', {}),

    getRun: (runId: string, signal?: AbortSignal) =>
      shared(`${base}/runs/${id(runId)}`, () => call<MicrosegRun>('GET', `runs/${id(runId)}`), signal),
    listRuns: (params: ListRunsParams = {}) =>
      call<{ runs: MicrosegRun[]; limit: number; offset: number }>('GET', `runs${query(params)}`),

    listRevisions: async (limit?: number) =>
      (await call<{ revisions: MicrosegRevision[] }>('GET', `revisions${query({ limit })}`)).revisions.map(withSnapshotLists),
    restoreRevision: (revisionId: string, version: number) =>
      call<RunStarted>('POST', `revisions/${id(revisionId)}/restore`, { version }),

    listSuggestions: (params: ListSuggestionsParams = {}) =>
      call<{ suggestions: MicrosegSuggestion[]; limit: number; offset: number }>('GET', `suggestions${query(params)}`),
    resolveSuggestions: (body: ResolveSuggestionsInput) => call<{ version: number }>('POST', 'suggestions/resolve', body),

    /** `computed` false: the engine has not done its first full run since it started, the list means nothing yet. */
    getDrifts: async (): Promise<MicrosegDriftList> => {
      const body = await call<{ drifts?: MicrosegDrift[] | null; computed?: boolean }>('GET', 'drifts')
      return { drifts: body?.drifts ?? [], computed: body?.computed !== false }
    },
    /** The clusters linked to the policy and the most a policy takes. */
    listClusters: (signal?: AbortSignal) => call<MicrosegClusterList>('GET', 'clusters', undefined, signal),
    associateCluster: (connectionId: string) => call<MicrosegClusterList>('POST', 'clusters', { connection_id: connectionId }),
    dissociateCluster: (connectionId: string) => call<MicrosegClusterList>('DELETE', `clusters/${id(connectionId)}`),
    /** The IP filter of the zone members as the last full run computed it (the engine's memory, no Proxmox call). */
    getIPFilter: async (signal?: AbortSignal): Promise<MicrosegIPFilter> => {
      const body = await call<Partial<MicrosegIPFilter> | null>('GET', 'ipfilter', undefined, signal)
      const guests = (body?.guests ?? []).map(g => ({
        ...g, nics: g.nics ?? {}, held: g.held ?? [], no_address: g.no_address ?? [], manual: g.manual ?? [], dhcp: g.dhcp ?? [], unknown: g.unknown ?? [], extra: g.extra ?? [],
      }))
      return { enabled: body?.enabled === true, computed: body?.computed !== false, computed_at: body?.computed_at ?? null, guests }
    },
    getPreflight: async () => (await call<{ checks: PreflightCheck[] }>('GET', 'preflight')).checks,
    getStatus: (signal?: AbortSignal) => call<MicrosegStatus>('GET', 'status', undefined, signal),
    /** The flows seen towards zone guests, newest first, from the orchestrator's memory (no Proxmox call). */
    getMicrosegEvents: async (params: ListEventsParams = {}, signal?: AbortSignal): Promise<MicrosegEventList> => {
      const body = await call<Partial<MicrosegEventList> | null>('GET', `events${query(params)}`, undefined, signal)
      return { events: body?.events ?? [], truncated: body?.truncated === true, oldest: body?.oldest ?? null }
    },
    /** The persisted history of the flows per bucket (the engine's database, no Proxmox call); 503 NOT_LEADER on a follower. */
    getMicrosegTraffic: async (params: TrafficParams, signal?: AbortSignal): Promise<MicrosegTraffic> => {
      const body = await call<Partial<MicrosegTraffic> | null>('GET', `traffic${query(params)}`, undefined, signal)
      return { step: body?.step ?? params.step, from: body?.from ?? params.from, to: body?.to ?? params.to, buckets: body?.buckets ?? [] }
    },
    /** The sFlow volume between the zones per bucket (the orchestrator's database, no Proxmox call). */
    getMicrosegVolume: async (params: VolumeParams, signal?: AbortSignal): Promise<MicrosegVolume> => {
      const body = await call<Partial<MicrosegVolume> | null>('GET', `volume${volumeQuery(params)}`, undefined, signal)
      return {
        step: body?.step ?? params.step ?? 300, from: body?.from ?? params.from, to: body?.to ?? params.to,
        covered: body?.covered === true, buckets: Array.isArray(body?.buckets) ? body.buckets : [],
      }
    },
    /**
     * The same volume by pair of guests (the orchestrator's database, no Proxmox call). A bucket that names no guest
     * (an orchestrator that does not keep them) is left out.
     */
    getMicrosegVolumeGuests: async (params: VolumeGuestParams, signal?: AbortSignal): Promise<MicrosegGuestVolume> => {
      const body = await call<Partial<MicrosegGuestVolume> | null>('GET', `volume${volumeGuestQuery(params)}`, undefined, signal)
      const buckets = Array.isArray(body?.buckets) ? body.buckets.filter(b => Number.isInteger(b?.src_vmid) && Number.isInteger(b?.dst_vmid)) : []
      return { step: body?.step ?? params.step ?? 300, from: body?.from ?? params.from, to: body?.to ?? params.to, covered: body?.covered === true, buckets }
    },
  }
}

/**
 * A plan computed from an older draft than the current one must be recomputed (UA6).
 * The Go side omits a version of 0, so a plan without a version is the plan of
 * draft 0: stale as soon as the draft has a version.
 */
export function isPlanStale(run: Pick<MicrosegRun, 'result'> | null | undefined, draftVersion: number): boolean {
  const result = run?.result
  if (!result) return false
  if (typeof result.version === 'number') return result.version !== draftVersion
  return draftVersion > 0
}
