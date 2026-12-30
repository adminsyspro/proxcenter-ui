// The applications of a cluster: its workloads grouped the way the Topology
// groups them (app.kubernetes.io/instance > /name > app > the workload's own
// name), one application across namespaces (its instances), with where it
// comes from (Argo CD, Flux, Helm, a label), its class, environments,
// versions and health. Pure: no I/O; reads raw Kubernetes objects.

export type AppSource = 'argocd' | 'flux' | 'helm' | 'label' | 'ungrouped'
export type AppClass = 'service' | 'worker' | 'job'
export type AppHealth = 'unhealthy' | 'degraded' | 'healthy' | 'idle'
export type WorkloadKind = 'deployment' | 'statefulset' | 'daemonset' | 'cronjob' | 'job'

export interface AppWorkload { kind: WorkloadKind; name: string; namespace: string; uid: string; ready: number; desired: number; health: AppHealth; version?: string }
export interface SourceRef { tool: 'argocd' | 'flux' | 'helm'; name: string; namespace?: string }
export interface AppInstance {
  namespace: string
  env?: string
  health: AppHealth
  ready: number
  desired: number
  versions: string[]
  workloads: AppWorkload[]
  sourceRef?: SourceRef
}
export interface Application {
  name: string
  source: AppSource
  class: AppClass
  health: AppHealth
  /** Every instance runs in a system namespace (an add-on). */
  system: boolean
  ready: number
  desired: number
  envs: string[]
  versions: string[]
  instances: AppInstance[]
  workloadCounts: Partial<Record<WorkloadKind, number>>
}
export interface RawLists { deployments: any[]; statefulsets: any[]; daemonsets: any[]; cronjobs: any[]; jobs: any[]; services: any[] }

const HEALTH_RANK: Record<AppHealth, number> = { unhealthy: 0, degraded: 1, healthy: 2, idle: 3 }
const SOURCE_RANK: Record<AppSource, number> = { argocd: 0, flux: 1, helm: 2, label: 3, ungrouped: 4 }
const SYSTEM_NAMESPACES = new Set(['kube-system', 'kube-public', 'kube-node-lease', 'argocd', 'cert-manager', 'ingress-nginx', 'tigera-operator'])
// A Map, not an object: a namespace segment such as "constructor" must not read Object's own keys.
const ENV_WORDS = new Map(Object.entries({
  dev: 'dev', develop: 'dev', development: 'dev', test: 'test', qa: 'qa', staging: 'staging', stage: 'staging',
  preprod: 'preprod', uat: 'uat', prod: 'prod', production: 'prod',
}))

export function isSystemNamespace(ns: string): boolean {
  return SYSTEM_NAMESPACES.has(ns) || ns.endsWith('-system')
}

export function envOf(labels: Record<string, string>, namespace: string): string | undefined {
  const label = labels['environment'] ?? labels['env'] ?? labels['app.kubernetes.io/environment']
  // A known word takes the namespace's spelling (Production and shop-prod are both prod); others stay as written.
  if (label) return ENV_WORDS.get(label.toLowerCase()) ?? label
  for (const part of namespace.split('-')) {
    const env = ENV_WORDS.get(part)
    if (env) return env
  }
  return undefined
}

export function versionOf(labels: Record<string, string>, podSpec: any): string | undefined {
  const label = labels['app.kubernetes.io/version']
  if (label) return label
  const image: string | undefined = podSpec?.containers?.[0]?.image
  if (!image || image.includes('@')) return undefined
  const last = image.slice(image.lastIndexOf('/') + 1)
  const at = last.lastIndexOf(':')
  return at > 0 ? last.slice(at + 1) : undefined
}

function healthOf(ready: number, desired: number): AppHealth {
  if (desired === 0) return 'idle'
  if (ready === 0) return 'unhealthy'
  return ready < desired ? 'degraded' : 'healthy'
}

/** The worst of several healths; idle only when all are idle. */
function worst(healths: AppHealth[]): AppHealth {
  let out: AppHealth = 'idle'
  for (const h of healths) {
    if (h !== 'idle' && (out === 'idle' || HEALTH_RANK[h] < HEALTH_RANK[out])) out = h
  }
  return out
}

interface Item {
  workload: AppWorkload
  app: string
  labels: Record<string, string>
  podLabels: Record<string, string>
  source: AppSource
  sourceRef?: SourceRef
}

/** An Argo CD application's name; "<namespace>_<name>" when applications live in any namespace. */
function argoRef(id: string): SourceRef {
  const sep = id.indexOf('_')
  return sep > 0 ? { tool: 'argocd', name: id.slice(sep + 1), namespace: id.slice(0, sep) } : { tool: 'argocd', name: id }
}

function sourceOf(labels: Record<string, string>, annotations: Record<string, string>): { source: AppSource; ref?: SourceRef } {
  const argo = labels['argocd.argoproj.io/instance'] ?? annotations['argocd.argoproj.io/tracking-id']?.split(':')[0]
  if (argo) return { source: 'argocd', ref: argoRef(argo) }
  for (const kind of ['kustomize', 'helm']) {
    const name = labels[`${kind}.toolkit.fluxcd.io/name`]
    if (name) return { source: 'flux', ref: { tool: 'flux', name, namespace: labels[`${kind}.toolkit.fluxcd.io/namespace`] } }
  }
  const release = annotations['meta.helm.sh/release-name']
  if (release) return { source: 'helm', ref: { tool: 'helm', name: release, namespace: annotations['meta.helm.sh/release-namespace'] } }
  const labelled = labels['app.kubernetes.io/instance'] ?? labels['app.kubernetes.io/name'] ?? labels['app']
  return { source: labelled ? 'label' : 'ungrouped' }
}

function itemOf(kind: WorkloadKind, obj: any, podTemplate: any, ready: number, desired: number, health?: AppHealth): Item {
  const meta = obj?.metadata ?? {}
  const labels: Record<string, string> = meta.labels ?? {}
  const name: string = meta.name ?? ''
  const namespace: string = meta.namespace ?? ''
  const { source, ref } = sourceOf(labels, meta.annotations ?? {})
  const version = versionOf(labels, podTemplate?.spec)
  return {
    workload: { kind, name, namespace, uid: meta.uid ?? '', ready, desired, health: health ?? healthOf(ready, desired), ...(version ? { version } : {}) },
    app: labels['app.kubernetes.io/instance'] ?? labels['app.kubernetes.io/name'] ?? labels['app'] ?? name,
    labels,
    podLabels: podTemplate?.metadata?.labels ?? {},
    source,
    ...(ref ? { sourceRef: ref } : {}),
  }
}

function itemsOf(raw: RawLists): Item[] {
  const replicas = (o: any) => o?.spec?.replicas ?? 1
  const failed = (o: any) => (o?.status?.conditions ?? []).some((c: any) => c.type === 'Failed' && c.status === 'True')
  return [
    ...raw.deployments.map(o => itemOf('deployment', o, o?.spec?.template, o?.status?.readyReplicas ?? 0, replicas(o))),
    ...raw.statefulsets.map(o => itemOf('statefulset', o, o?.spec?.template, o?.status?.readyReplicas ?? 0, replicas(o))),
    ...raw.daemonsets.map(o => itemOf('daemonset', o, o?.spec?.template, o?.status?.numberReady ?? 0, o?.status?.desiredNumberScheduled ?? 0)),
    ...raw.cronjobs.map(o => itemOf('cronjob', o, o?.spec?.jobTemplate?.spec?.template, 0, 0, o?.spec?.suspend ? 'idle' : 'healthy')),
    // A Job its CronJob created is the CronJob's run, not a workload of its own.
    ...raw.jobs
      .filter(o => !(o?.metadata?.ownerReferences ?? []).some((r: any) => r.kind === 'CronJob'))
      .map(o => itemOf('job', o, o?.spec?.template, 0, 0, failed(o) ? 'unhealthy' : 'healthy')),
  ]
}

/** Whether a Service of the namespace selects the pods of this workload. */
function served(item: Item, services: any[]): boolean {
  return services.some(s => {
    const selector: Record<string, string> = s?.spec?.selector ?? {}
    const keys = Object.keys(selector)
    return s?.metadata?.namespace === item.workload.namespace && keys.length > 0 && keys.every(k => item.podLabels[k] === selector[k])
  })
}

function bestRef(items: Item[]): SourceRef | undefined {
  return [...items].sort((a, b) => SOURCE_RANK[a.source] - SOURCE_RANK[b.source]).find(i => i.sourceRef)?.sourceRef
}

const uniqueSorted = (values: (string | undefined)[]) => [...new Set(values.filter((v): v is string => !!v))].sort((a, b) => a.localeCompare(b))

function instanceOf(namespace: string, items: Item[]): AppInstance {
  const workloads = items.map(i => i.workload).sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name))
  const env = items.map(i => envOf(i.labels, namespace)).find(Boolean)
  const ref = bestRef(items)
  return {
    namespace,
    ...(env ? { env } : {}),
    health: worst(workloads.map(w => w.health)),
    ready: workloads.reduce((n, w) => n + w.ready, 0),
    desired: workloads.reduce((n, w) => n + w.desired, 0),
    versions: uniqueSorted(workloads.map(w => w.version)),
    workloads,
    ...(ref ? { sourceRef: ref } : {}),
  }
}

function classOf(items: Item[], services: any[]): AppClass {
  if (items.every(i => i.workload.kind === 'job' || i.workload.kind === 'cronjob')) return 'job'
  return items.some(i => served(i, services)) ? 'service' : 'worker'
}

export function buildApplications(raw: RawLists): Application[] {
  const byApp = new Map<string, Item[]>()
  for (const item of itemsOf(raw)) {
    const list = byApp.get(item.app)
    if (list) list.push(item)
    else byApp.set(item.app, [item])
  }

  const apps: Application[] = []
  for (const [name, items] of byApp) {
    const byNs = new Map<string, Item[]>()
    for (const i of items) {
      const list = byNs.get(i.workload.namespace)
      if (list) list.push(i)
      else byNs.set(i.workload.namespace, [i])
    }
    const instances = [...byNs].map(([ns, list]) => instanceOf(ns, list)).sort((a, b) => a.namespace.localeCompare(b.namespace))
    const workloadCounts: Partial<Record<WorkloadKind, number>> = {}
    for (const i of items) workloadCounts[i.workload.kind] = (workloadCounts[i.workload.kind] ?? 0) + 1
    apps.push({
      name,
      source: items.reduce<AppSource>((s, i) => (SOURCE_RANK[i.source] < SOURCE_RANK[s] ? i.source : s), 'ungrouped'),
      class: classOf(items, raw.services),
      health: worst(instances.map(i => i.health)),
      system: instances.every(i => isSystemNamespace(i.namespace)),
      ready: instances.reduce((n, i) => n + i.ready, 0),
      desired: instances.reduce((n, i) => n + i.desired, 0),
      envs: uniqueSorted(instances.map(i => i.env)),
      versions: uniqueSorted(instances.flatMap(i => i.versions)),
      instances,
      workloadCounts,
    })
  }
  return apps.sort((a, b) => HEALTH_RANK[a.health] - HEALTH_RANK[b.health] || a.name.localeCompare(b.name))
}
