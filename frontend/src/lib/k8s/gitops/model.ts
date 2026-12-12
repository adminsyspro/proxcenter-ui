// Argo CD and Flux objects, read from their custom resources and brought to
// one row shape: who manages it, where it comes from, whether the cluster
// matches it (sync) and how it runs (health). Pure: no client, no I/O.

export const GITOPS_KINDS = {
  Application: { tool: 'argocd', group: 'argoproj.io', plural: 'applications' },
  ApplicationSet: { tool: 'argocd', group: 'argoproj.io', plural: 'applicationsets' },
  AppProject: { tool: 'argocd', group: 'argoproj.io', plural: 'appprojects' },
  Kustomization: { tool: 'flux', group: 'kustomize.toolkit.fluxcd.io', plural: 'kustomizations' },
  HelmRelease: { tool: 'flux', group: 'helm.toolkit.fluxcd.io', plural: 'helmreleases' },
  GitRepository: { tool: 'flux', group: 'source.toolkit.fluxcd.io', plural: 'gitrepositories' },
} as const

export type GitOpsKind = keyof typeof GITOPS_KINDS
export type GitOpsTool = 'argocd' | 'flux'
export const GITOPS_KIND_NAMES = Object.keys(GITOPS_KINDS) as GitOpsKind[]

/** Flux sources a Kustomization or a HelmRelease can point at, refreshed with it on a sync. */
export const FLUX_SOURCE_PLURALS: Record<string, string> = {
  GitRepository: 'gitrepositories',
  OCIRepository: 'ocirepositories',
  Bucket: 'buckets',
  HelmChart: 'helmcharts',
}
export const FLUX_SOURCE_GROUP = 'source.toolkit.fluxcd.io'

export type SyncState = 'synced' | 'out_of_sync' | 'failed' | 'unknown' | 'none'
export type HealthState = 'healthy' | 'progressing' | 'degraded' | 'suspended' | 'missing' | 'unknown' | 'none'
export type GitOpsAction = 'sync' | 'suspend' | 'resume'
export const GITOPS_ACTIONS: readonly GitOpsAction[] = ['sync', 'suspend', 'resume']

/** Where ProxCenter keeps an Application's automated sync policy while it is suspended. */
export const SUSPENDED_AUTOMATED_ANNOTATION = 'proxcenter.io/suspended-automated'
/** The annotation `flux reconcile` sets; the controller reconciles when it changes. */
export const FLUX_RECONCILE_ANNOTATION = 'reconcile.fluxcd.io/requestedAt'
const IN_CLUSTER = 'https://kubernetes.default.svc'

export interface GitOpsRow {
  tool: GitOpsTool
  kind: GitOpsKind
  namespace: string
  name: string
  sync: SyncState
  health: HealthState
  suspended: boolean
  /** An Application's automated sync is on. */
  autoSync?: boolean
  /** A sync of the Application is running. */
  operating?: boolean
  source?: string
  path?: string
  targetRevision?: string
  revision?: string
  destination?: string
  /** The namespace it deploys into, for the explorer's namespace filter. */
  targetNamespace?: string
  /** Why it is not synced or healthy, as the controller words it. */
  message?: string
  updatedAt?: string
  /** Applications generated (ApplicationSet) or attached (AppProject). */
  count?: number
  actions: GitOpsAction[]
}

export interface GitOpsCondition { type: string; status?: string; reason?: string; message?: string; at?: string }
export interface GitOpsResource { kind: string; namespace?: string; name: string; sync?: string; health?: string }
export interface GitOpsHistoryEntry { revision: string; at?: string; by?: string; status?: string }

export interface GitOpsDetail {
  row: GitOpsRow
  conditions: GitOpsCondition[]
  resources: GitOpsResource[]
  history: GitOpsHistoryEntry[]
  /** Flux: the last reconcile request the controller handled. */
  lastHandledReconcileAt?: string
  /** AppProject: what it allows. */
  sourceRepos?: string[]
  destinations?: string[]
}

type Obj = Record<string, any>

const OBJECT_NAME_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/
const NAMESPACE_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/

export function isGitOpsKind(s: unknown): s is GitOpsKind {
  return typeof s === 'string' && Object.hasOwn(GITOPS_KINDS, s)
}
export function isObjectName(s: unknown): s is string {
  return typeof s === 'string' && s.length <= 253 && OBJECT_NAME_RE.test(s)
}
export function isNamespaceName(s: unknown): s is string {
  return typeof s === 'string' && s.length <= 63 && NAMESPACE_RE.test(s)
}
export function isGitOpsAction(s: unknown): s is GitOpsAction {
  return typeof s === 'string' && (GITOPS_ACTIONS as readonly string[]).includes(s)
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)

/** The object without its undefined fields, so an absent value never reaches the JSON as a key. */
function compact<T extends object>(o: T): T {
  for (const k of Object.keys(o) as (keyof T)[]) if (o[k] === undefined) delete o[k]
  return o
}

const firstOf = (v: unknown): unknown => (Array.isArray(v) ? v[0] : undefined)

/** `master@sha1:c3f3b68445…` as `master@c3f3b68`, a bare commit as its 7 first characters. */
export function shortRevision(rev: unknown): string | undefined {
  const s = str(rev)
  if (!s) return undefined
  const m = /^(.*?)@?(?:sha1|sha256):([0-9a-f]{7,})$/.exec(s)
  if (m) {
    const ref = m[1] ? m[1] + '@' : ''
    return ref + m[2].slice(0, 7)
  }
  if (/^[0-9a-f]{40}$/.test(s)) return s.slice(0, 7)
  return s
}

function conditionsOf(obj: Obj): GitOpsCondition[] {
  const list = Array.isArray(obj?.status?.conditions) ? obj.status.conditions : []
  return list
    .filter((c: Obj) => typeof c?.type === 'string')
    .map((c: Obj) => compact({ type: c.type, status: str(c.status), reason: str(c.reason), message: str(c.message), at: str(c.lastTransitionTime) }))
}

const ARGO_HEALTH: Record<string, HealthState> = {
  Healthy: 'healthy', Progressing: 'progressing', Degraded: 'degraded', Suspended: 'suspended', Missing: 'missing',
}
const ARGO_SYNC: Record<string, SyncState> = { Synced: 'synced', OutOfSync: 'out_of_sync' }

function argoSource(spec: Obj): Obj | undefined {
  if (spec?.source && typeof spec.source === 'object') return spec.source
  return firstOf(spec?.sources) as Obj | undefined
}

/** Repository, path or chart, and target revision of an Argo CD source. */
function argoSourceFields(source: Obj | undefined): Pick<GitOpsRow, 'source' | 'path' | 'targetRevision'> {
  return { source: str(source?.repoURL), path: str(source?.path) ?? str(source?.chart), targetRevision: str(source?.targetRevision) }
}

function argoDestination(dest: Obj | undefined): string | undefined {
  if (!dest) return undefined
  const server = dest.server === IN_CLUSTER ? 'in-cluster' : str(dest.server)
  return [str(dest.name) ?? server, str(dest.namespace)].filter(Boolean).join(' / ') || undefined
}

/** An automated sync policy is on unless absent or `enabled: false` (Argo CD 3). */
export function argoAutoSync(obj: Obj): boolean {
  const automated = obj?.spec?.syncPolicy?.automated
  return !!automated && typeof automated === 'object' && automated.enabled !== false
}

const AUTOMATED_FLAGS = ['prune', 'selfHeal', 'allowEmpty'] as const

/** The known booleans of an automated policy, nothing else. */
function automatedFlags(source: Obj): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const k of AUTOMATED_FLAGS) if (typeof source[k] === 'boolean') out[k] = source[k]
  return out
}

/** The automated policy kept by a ProxCenter suspend, or null. Only its known booleans survive. */
export function suspendedAutomated(obj: Obj): Record<string, boolean> | null {
  const raw = obj?.metadata?.annotations?.[SUSPENDED_AUTOMATED_ANNOTATION]
  if (typeof raw !== 'string') return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? automatedFlags(parsed) : null
  } catch {
    return null
  }
}

function argoOperating(obj: Obj): boolean {
  const phase = obj?.status?.operationState?.phase
  return phase === 'Running' || phase === 'Terminating' || (!!obj?.operation && !obj?.status?.operationState?.finishedAt)
}

function argoMessage(obj: Obj): string | undefined {
  const failing = conditionsOf(obj).find(c => /Error|Warning/.test(c.type) && c.message)
  if (failing) return failing.message
  const op = obj?.status?.operationState
  return op?.phase === 'Failed' || op?.phase === 'Error' ? str(op.message) : undefined
}

function argoActions(operating: boolean, autoSync: boolean, canResume: boolean): GitOpsAction[] {
  const actions: GitOpsAction[] = []
  if (!operating) actions.push('sync')
  if (autoSync) actions.push('suspend')
  if (canResume) actions.push('resume')
  return actions
}

/** The revision applied; a comparison that failed (sync Unknown) reports the target instead, so none. */
function argoRevision(sync: Obj | undefined): string | undefined {
  if (sync?.status !== 'Synced' && sync?.status !== 'OutOfSync') return undefined
  return shortRevision(sync.revision ?? firstOf(sync.revisions))
}

function applicationRow(obj: Obj): GitOpsRow {
  const meta = obj.metadata ?? {}
  const st = obj.status ?? {}
  const autoSync = argoAutoSync(obj)
  const operating = argoOperating(obj)
  const canResume = !autoSync && (obj?.spec?.syncPolicy?.automated?.enabled === false || suspendedAutomated(obj) !== null)
  const history = Array.isArray(st.history) ? st.history : []
  return compact({
    tool: 'argocd',
    kind: 'Application',
    namespace: meta.namespace ?? '',
    name: meta.name ?? '',
    sync: ARGO_SYNC[st.sync?.status] ?? 'unknown',
    health: ARGO_HEALTH[st.health?.status] ?? 'unknown',
    suspended: canResume,
    autoSync,
    operating: operating || undefined,
    ...argoSourceFields(argoSource(obj.spec ?? {})),
    revision: argoRevision(st.sync),
    destination: argoDestination(obj.spec?.destination),
    targetNamespace: str(obj.spec?.destination?.namespace),
    message: argoMessage(obj),
    updatedAt: str(st.operationState?.finishedAt) ?? str(history.at(-1)?.deployedAt),
    actions: argoActions(operating, autoSync, canResume),
  })
}

function applicationSetHealth(st: Obj, conds: GitOpsCondition[]): HealthState {
  if (st.health?.status) return ARGO_HEALTH[st.health.status] ?? 'unknown'
  if (conds.some(c => c.type === 'ErrorOccurred' && c.status === 'True')) return 'degraded'
  return conds.some(c => c.type === 'ResourcesUpToDate' && c.status === 'True') ? 'healthy' : 'unknown'
}

function applicationSetRow(obj: Obj): GitOpsRow {
  const meta = obj.metadata ?? {}
  const st = obj.status ?? {}
  const conds = conditionsOf(obj)
  const error = conds.find(c => c.type === 'ErrorOccurred' && c.status === 'True')
  const generated = Array.isArray(st.resources) ? st.resources.length : undefined
  const { source, path } = argoSourceFields(argoSource(obj.spec?.template?.spec ?? {}))
  return compact({
    tool: 'argocd',
    kind: 'ApplicationSet',
    namespace: meta.namespace ?? '',
    name: meta.name ?? '',
    sync: 'none',
    health: applicationSetHealth(st, conds),
    suspended: false,
    source,
    path,
    message: error?.message,
    updatedAt: conds.find(c => c.type === 'ResourcesUpToDate')?.at,
    count: typeof st.resourcesCount === 'number' ? st.resourcesCount : generated,
    actions: [],
  })
}

function appProjectRow(obj: Obj, applications: GitOpsRow[]): GitOpsRow {
  const meta = obj.metadata ?? {}
  const repos: string[] = Array.isArray(obj.spec?.sourceRepos) ? obj.spec.sourceRepos.filter((r: unknown) => typeof r === 'string') : []
  return compact({
    tool: 'argocd',
    kind: 'AppProject',
    namespace: meta.namespace ?? '',
    name: meta.name ?? '',
    sync: 'none',
    health: 'none',
    suspended: false,
    source: repos.length === 1 ? repos[0] : undefined,
    message: str(obj.spec?.description),
    // Applications may live in other namespaces than their project (apps in any namespace).
    count: applications.filter(a => projectOf(a) === meta.name).length,
    actions: [],
  })
}

// The project an Application row belongs to, kept off the row's public shape.
const PROJECTS = new WeakMap<GitOpsRow, string>()
function projectOf(row: GitOpsRow): string {
  return PROJECTS.get(row) ?? 'default'
}

function fluxSync(ready: GitOpsCondition | undefined, stalled: boolean): SyncState {
  if (ready?.status === 'True') return 'synced'
  return ready?.status === 'False' || stalled ? 'failed' : 'unknown'
}

function fluxStates(obj: Obj): { sync: SyncState; health: HealthState } {
  const conds = conditionsOf(obj)
  const sync = fluxSync(conds.find(c => c.type === 'Ready'), conds.some(c => c.type === 'Stalled' && c.status === 'True'))
  const reconciling = conds.some(c => c.type === 'Reconciling' && c.status === 'True')
  let health: HealthState = 'unknown'
  if (obj?.spec?.suspend === true) health = 'suspended'
  else if (sync === 'synced') health = 'healthy'
  else if (sync === 'failed') health = 'degraded'
  else if (reconciling) health = 'progressing'
  return { sync, health }
}

function fluxSourceLabel(ref: Obj | undefined, ownNamespace: string, urls: Map<string, string>): string | undefined {
  if (!ref || !str(ref.kind) || !str(ref.name)) return undefined
  const ns = str(ref.namespace) ?? ownNamespace
  return urls.get(`${ref.kind}/${ns}/${ref.name}`) ?? `${ref.kind}/${ref.name}`
}

function gitRef(ref: Obj | undefined): string | undefined {
  if (!ref) return undefined
  return str(ref.name) ?? str(ref.tag) ?? str(ref.semver) ?? str(ref.branch) ?? str(ref.commit)
}

type FluxFields = Pick<GitOpsRow, 'source' | 'path' | 'targetRevision' | 'revision' | 'destination' | 'targetNamespace'>

function kustomizationFields(spec: Obj, st: Obj, ns: string, urls: Map<string, string>): FluxFields {
  const target = str(spec.targetNamespace)
  return { source: fluxSourceLabel(spec.sourceRef, ns, urls), path: str(spec.path), revision: shortRevision(st.lastAppliedRevision), destination: target, targetNamespace: target }
}

function helmReleaseFields(spec: Obj, st: Obj, ns: string, urls: Map<string, string>): FluxFields {
  const chart = spec.chart?.spec ?? {}
  const target = str(spec.targetNamespace) ?? ns
  return {
    source: fluxSourceLabel(chart.sourceRef ?? spec.chartRef, ns, urls),
    path: str(chart.chart),
    targetRevision: str(chart.version),
    revision: str((firstOf(st.history) as Obj | undefined)?.chartVersion) ?? str(st.lastAttemptedRevision),
    destination: target,
    targetNamespace: target,
  }
}

function gitRepositoryFields(spec: Obj, st: Obj): FluxFields {
  return { source: str(spec.url), targetRevision: gitRef(spec.ref), revision: shortRevision(st.artifact?.revision) }
}

function fluxRow(obj: Obj, kind: 'Kustomization' | 'HelmRelease' | 'GitRepository', urls: Map<string, string>): GitOpsRow {
  const meta = obj.metadata ?? {}
  const spec = obj.spec ?? {}
  const st = obj.status ?? {}
  const ns: string = meta.namespace ?? ''
  const ready = conditionsOf(obj).find(c => c.type === 'Ready')
  const suspended = spec.suspend === true
  let fields: FluxFields
  if (kind === 'Kustomization') fields = kustomizationFields(spec, st, ns, urls)
  else if (kind === 'HelmRelease') fields = helmReleaseFields(spec, st, ns, urls)
  else fields = gitRepositoryFields(spec, st)
  return compact({
    tool: 'flux',
    kind,
    namespace: ns,
    name: meta.name ?? '',
    ...fluxStates(obj),
    suspended,
    ...fields,
    message: ready?.status === 'True' ? undefined : ready?.message,
    updatedAt: ready?.at,
    actions: suspended ? ['resume'] : ['sync', 'suspend'],
  })
}

export type ListedObjects = Partial<Record<GitOpsKind, Obj[]>>

/** Every listed object as a row, sorted by tool, namespace and name. */
export function buildRows(listed: ListedObjects): GitOpsRow[] {
  const urls = new Map<string, string>()
  for (const g of listed.GitRepository ?? []) {
    if (str(g?.spec?.url)) urls.set(`GitRepository/${g.metadata?.namespace}/${g.metadata?.name}`, g.spec.url)
  }
  const applications = (listed.Application ?? []).map((o) => {
    const row = applicationRow(o)
    PROJECTS.set(row, str(o?.spec?.project) ?? 'default')
    return row
  })
  const rows: GitOpsRow[] = [
    ...applications,
    ...(listed.ApplicationSet ?? []).map(applicationSetRow),
    ...(listed.AppProject ?? []).map(o => appProjectRow(o, applications)),
    ...(['Kustomization', 'HelmRelease', 'GitRepository'] as const).flatMap(k => (listed[k] ?? []).map(o => fluxRow(o, k, urls))),
  ]
  return rows.sort((a, b) => a.tool.localeCompare(b.tool) || a.namespace.localeCompare(b.namespace) || a.name.localeCompare(b.name) || a.kind.localeCompare(b.kind))
}

/** A Flux inventory id is `<namespace>_<name>_<group>_<kind>` (names never hold `_`). */
export function parseInventoryId(id: unknown): GitOpsResource | null {
  if (typeof id !== 'string') return null
  const parts = id.split('_')
  if (parts.length !== 4 || !parts[1] || !parts[3]) return null
  return compact({ kind: parts[3], name: parts[1], namespace: parts[0] || undefined })
}

function argoResources(obj: Obj): GitOpsResource[] {
  const list = Array.isArray(obj?.status?.resources) ? obj.status.resources : []
  return list
    .filter((r: Obj) => str(r?.kind) && str(r?.name))
    .map((r: Obj) => compact({ kind: r.kind, name: r.name, namespace: str(r.namespace), sync: str(r.status), health: str(r.health?.status) }))
}

function argoHistory(obj: Obj): GitOpsHistoryEntry[] {
  const list = Array.isArray(obj?.status?.history) ? obj.status.history : []
  return list.slice().reverse().map((h: Obj) => {
    const by = h.initiatedBy?.automated ? 'automated' : str(h.initiatedBy?.username)
    return compact({ revision: shortRevision(h.revision ?? firstOf(h.revisions)) ?? '', at: str(h.deployedAt), by })
  })
}

function fluxHistory(kind: GitOpsKind, obj: Obj): GitOpsHistoryEntry[] {
  const list = Array.isArray(obj?.status?.history) ? obj.status.history : []
  if (kind === 'HelmRelease') {
    return list.map((h: Obj) => compact({
      revision: [str(h.chartVersion), typeof h.version === 'number' ? 'v' + h.version : undefined].filter(Boolean).join(' '),
      at: str(h.lastDeployed),
      status: str(h.status),
    }))
  }
  return list.map((h: Obj) => compact({ revision: shortRevision(h.metadata?.revision) ?? '', at: str(h.lastReconciled), status: str(h.lastReconciledStatus) }))
}

/** One object as the drawer shows it. `applications` serves an AppProject's count. */
export function buildDetail(kind: GitOpsKind, obj: Obj, applications: Obj[] = []): GitOpsDetail {
  const listed: ListedObjects = { [kind]: [obj] }
  if (kind === 'AppProject') listed.Application = applications
  const row = buildRows(listed).find(r => r.kind === kind)!
  const tool = GITOPS_KINDS[kind].tool
  const inventory = Array.isArray(obj?.status?.inventory?.entries) ? obj.status.inventory.entries : []
  let resources: GitOpsResource[] = []
  if (kind === 'Application' || kind === 'ApplicationSet') resources = argoResources(obj)
  else if (tool === 'flux') resources = inventory.map((e: Obj) => parseInventoryId(e?.id)).filter((r: GitOpsResource | null): r is GitOpsResource => r !== null)
  let history: GitOpsHistoryEntry[] = []
  if (kind === 'Application') history = argoHistory(obj)
  else if (kind === 'Kustomization' || kind === 'HelmRelease') history = fluxHistory(kind, obj)
  const detail: GitOpsDetail = { row, conditions: conditionsOf(obj), resources, history }
  if (str(obj?.status?.lastHandledReconcileAt)) detail.lastHandledReconcileAt = obj.status.lastHandledReconcileAt
  if (kind === 'AppProject') {
    detail.sourceRepos = (obj.spec?.sourceRepos ?? []).filter((r: unknown) => typeof r === 'string')
    detail.destinations = (obj.spec?.destinations ?? []).map((d: Obj) => argoDestination(d) ?? '').filter(Boolean)
  }
  return detail
}

/** The merge patch an action sends, or why the object refuses it. */
export type ActionPatch = { ok: true; patch: Obj } | { ok: false; error: 'not_allowed' | 'busy' }

type Metadata = (annotations?: Record<string, string | null>) => Obj

function argoSyncPatch(obj: Obj, metadata: Metadata): Obj {
  // The application's own sync options and retry go with it, as `argocd app sync` sends them
  // (an operation without them ignores CreateNamespace=true and the like).
  const policy = obj?.spec?.syncPolicy ?? {}
  const syncOptions = Array.isArray(policy.syncOptions) ? policy.syncOptions.filter((o: unknown) => typeof o === 'string') : []
  return {
    metadata: metadata(),
    operation: compact({
      initiatedBy: { username: 'proxcenter' },
      info: [{ name: 'Reason', value: 'Sync requested from ProxCenter' }],
      sync: compact({ syncStrategy: { hook: {} }, syncOptions: syncOptions.length ? syncOptions : undefined }),
      retry: policy.retry && typeof policy.retry === 'object' ? policy.retry : undefined,
    }),
  }
}

function argoPatch(obj: Obj, action: GitOpsAction, metadata: Metadata): Obj {
  if (action === 'sync') return argoSyncPatch(obj, metadata)
  const automated = obj?.spec?.syncPolicy?.automated
  if (action === 'suspend') {
    return { metadata: metadata({ [SUSPENDED_AUTOMATED_ANNOTATION]: JSON.stringify(automatedFlags(automated)) }), spec: { syncPolicy: { automated: null } } }
  }
  if (automated?.enabled === false) return { metadata: metadata(), spec: { syncPolicy: { automated: { enabled: true } } } }
  return { metadata: metadata({ [SUSPENDED_AUTOMATED_ANNOTATION]: null }), spec: { syncPolicy: { automated: suspendedAutomated(obj) } } }
}

function fluxPatch(action: GitOpsAction, metadata: Metadata, now: Date): Obj {
  const requested = { [FLUX_RECONCILE_ANNOTATION]: now.toISOString() }
  if (action === 'sync') return { metadata: metadata(requested) }
  if (action === 'suspend') return { metadata: metadata(), spec: { suspend: true } }
  return { metadata: metadata(requested), spec: { suspend: false } }
}

/** Sync, suspend or resume, guarded by the object's resourceVersion (409 when it moved meanwhile). */
export function actionPatch(kind: GitOpsKind, obj: Obj, action: GitOpsAction, now: Date): ActionPatch {
  const row = buildRows({ [kind]: [obj] })[0]
  if (!row?.actions.includes(action)) {
    const busy = kind === 'Application' && action === 'sync' && row?.operating
    return { ok: false, error: busy ? 'busy' : 'not_allowed' }
  }
  const resourceVersion = obj?.metadata?.resourceVersion
  const metadata: Metadata = annotations => compact({ resourceVersion, annotations })
  return { ok: true, patch: kind === 'Application' ? argoPatch(obj, action, metadata) : fluxPatch(action, metadata, now) }
}

/** The Flux source a sync refreshes first, like `flux reconcile --with-source`. */
export function fluxSourceOf(kind: GitOpsKind, obj: Obj): { kind: string; namespace: string; name: string } | null {
  const ns = obj?.metadata?.namespace
  let ref: Obj | undefined
  if (kind === 'Kustomization') ref = obj?.spec?.sourceRef
  else if (kind === 'HelmRelease') {
    const chart = str(obj?.status?.helmChart)
    if (chart && chart.includes('/')) {
      const [cns, cname] = chart.split('/')
      ref = { kind: 'HelmChart', namespace: cns, name: cname }
    } else ref = obj?.spec?.chartRef
  }
  if (!ref || !FLUX_SOURCE_PLURALS[ref.kind] || !isObjectName(ref.name)) return null
  const namespace = str(ref.namespace) ?? ns
  return isNamespaceName(namespace) ? { kind: ref.kind, namespace, name: ref.name } : null
}
