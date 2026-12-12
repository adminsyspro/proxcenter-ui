// The curves of the metrics tab: a pod's containers, a workload's pods (past
// ones included, through the objects that own them), and the cluster's
// hungriest pods. Requests and limits come from the objects themselves,
// restarts and out-of-memory kills from cAdvisor when the Prometheus has them.
import { AppsV1Api, BatchV1Api, CoreV1Api } from '@kubernetes/client-node'
import { buildKubeClient, type BuildKubeClientInput } from '@/lib/k8s/server/client'
import { withDeadline } from '@/lib/k8s/server/integrations'
import { parseQuantity } from '@/lib/k8s/quantity'
import type { MetricsSourceRow } from './sourceRepo'
import { promQuery, promRange, resolveSource, type MetricsError, type Source } from './client'
import {
  cpuByContainer, cpuByPod, cpuSum, memByContainer, memByPod, memSum, ooms as oomsQuery, podSelector, podsSelector, rangeOf,
  starts as startsQuery, topPods as topPodsQuery, withMatchers, workloadPodRegex, type Period, type Range, type WorkloadKind,
} from './promql'

export interface Series { name: string; points: [number, number][] }
export interface Marker { at: number; pod: string; container: string }
export interface Resources { cpu?: number; memory?: number }

export interface PodSeries {
  cpu: Series[]
  memory: Series[]
  restarts: Marker[]
  ooms: Marker[]
  requests: Record<string, Resources>
  limits: Record<string, Resources>
  error?: MetricsError | 'not_found'
}

export interface WorkloadSeries {
  cpuSum: Series[]
  memSum: Series[]
  cpuByPod: Series[]
  memByPod: Series[]
  restarts: Marker[]
  ooms: Marker[]
  requestedTotal: Resources
  /** The Deployment keeps no ReplicaSet of its older revisions: their pods cannot be told apart any more. */
  olderRevisions: boolean
  error?: MetricsError | 'not_found'
}

export interface TopPod { namespace: string; pod: string; value: number }

/** Pods shown one by one on a workload's chart; the rest are summed as "others". */
export const SHOWN_PODS = 20
const MAX_OWNED = 50

type Row = { metric?: Record<string, string>; values?: [number, string][] }

function toSeries(result: unknown, label: string): Series[] {
  return (Array.isArray(result) ? (result as Row[]) : []).map(r => ({
    name: r.metric?.[label] ?? '',
    points: (r.values ?? []).map(([t, v]) => [Number(t), Number(v)] as [number, number]),
  }))
}

/**
 * One mark per kill from `increase(counter[window]) > 0`, which stays positive
 * at every step its window covers: a run of consecutive steps is one event,
 * marked at its first step.
 */
function toOoms(result: unknown, step: number): Marker[] {
  const out: Marker[] = []
  for (const r of Array.isArray(result) ? (result as Row[]) : []) {
    let prev = Number.NEGATIVE_INFINITY
    for (const [t] of [...(r.values ?? [])].sort((a, b) => Number(a[0]) - Number(b[0]))) {
      const at = Number(t)
      if (at - prev > step) out.push({ at, pod: r.metric?.pod ?? '', container: r.metric?.container ?? '' })
      prev = at
    }
  }
  return out
}

function resourcesOf(containers: any[], key: 'requests' | 'limits'): Record<string, Resources> {
  const out: Record<string, Resources> = {}
  for (const c of containers ?? []) {
    const r = c?.resources?.[key] ?? {}
    const cpu = r.cpu ? parseQuantity(String(r.cpu)) : Number.NaN
    const memory = r.memory ? parseQuantity(String(r.memory)) : Number.NaN
    const res: Resources = { ...(Number.isFinite(cpu) ? { cpu } : {}), ...(Number.isFinite(memory) ? { memory } : {}) }
    if (Object.keys(res).length) out[String(c.name)] = res
  }
  return out
}

/** The last out-of-memory end of each container, when it falls in the range: cAdvisor's counter often misses a kill, the instance dying before it is scraped. */
function lastOoms(pod: any, range: Range): Marker[] {
  const out: Marker[] = []
  for (const s of pod?.status?.containerStatuses ?? []) {
    const t = s?.lastState?.terminated
    if (t?.reason !== 'OOMKilled' || !t.finishedAt) continue
    const at = Math.floor(new Date(t.finishedAt).getTime() / 1000)
    if (at >= range.start && at <= range.end) out.push({ at, pod: String(pod?.metadata?.name ?? ''), container: String(s.name) })
  }
  return out
}

/** Every start of a container after its earliest one seen, within the range: its restarts. */
function toRestarts(result: unknown, range: Range): Marker[] {
  const byContainer = new Map<string, { pod: string; container: string; at: number[] }>()
  for (const r of Array.isArray(result) ? (result as { metric?: Record<string, string>; value?: [number, string] }[]) : []) {
    const at = Math.floor(Number(r.value?.[1]))
    if (!Number.isFinite(at)) continue
    const pod = r.metric?.pod ?? ''
    const container = r.metric?.container ?? ''
    const entry = byContainer.get(`${pod}/${container}`) ?? { pod, container, at: [] }
    entry.at.push(at)
    byContainer.set(`${pod}/${container}`, entry)
  }
  const out: Marker[] = []
  for (const e of byContainer.values()) {
    const sorted = [...new Set(e.at)].sort((a, b) => a - b)
    for (const at of sorted.slice(1)) if (at >= range.start && at <= range.end) out.push({ at, pod: e.pod, container: e.container })
  }
  return out.sort((a, b) => a.at - b.at)
}

async function marks(source: Source, sel: string, range: Range): Promise<{ restarts: Marker[]; ooms: Marker[] }> {
  const [r, o] = await Promise.all([promQuery(source, startsQuery(sel, range.end - range.start)), promRange(source, oomsQuery(sel, range.window), range)])
  return { restarts: r.ok ? toRestarts(r.result, range) : [], ooms: o.ok ? toOoms(o.result, range.step) : [] }
}

/**
 * The kills read on the pods (exact end time) and those cAdvisor counted, one
 * mark per kill: a counted kill within a window of one read on the same
 * container is the same event.
 */
function merged(counted: Marker[], read: Marker[], window: number): Marker[] {
  const same = (a: Marker, b: Marker) => a.pod === b.pod && a.container === b.container && Math.abs(a.at - b.at) <= window
  return [...read, ...counted.filter(c => !read.some(r => same(c, r)))].sort((x, y) => x.at - y.at)
}

const EMPTY_POD: PodSeries = { cpu: [], memory: [], restarts: [], ooms: [], requests: {}, limits: {} }

const isNotFound = (e: unknown) => (e as { code?: number })?.code === 404

export async function podSeries(input: BuildKubeClientInput, row: MetricsSourceRow | null, namespace: string, pod: string, period: Period, now = Date.now()): Promise<PodSeries> {
  const resolved = await resolveSource(input, row)
  if (!resolved.ok) return { ...EMPTY_POD, error: resolved.error }
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return { ...EMPTY_POD, error: 'config' }
  let obj: any
  try {
    obj = await withDeadline(built.makeApiClient(CoreV1Api).readNamespacedPod({ name: pod, namespace }))
  } catch (e) {
    if (isNotFound(e)) return { ...EMPTY_POD, error: 'not_found' }
    obj = null
  }
  const source = resolved.source
  const range = rangeOf(period, now)
  const sel = withMatchers(podSelector(namespace, pod), source.matchers)
  const [cpu, mem, m] = await Promise.all([
    promRange(source, cpuByContainer(sel, range.window), range),
    promRange(source, memByContainer(sel, range.window), range),
    marks(source, sel, range),
  ])
  if (!cpu.ok) return { ...EMPTY_POD, error: cpu.error }
  if (!mem.ok) return { ...EMPTY_POD, error: mem.error }
  const containers = obj?.spec?.containers ?? []
  return {
    cpu: toSeries(cpu.result, 'container'),
    memory: toSeries(mem.result, 'container'),
    restarts: m.restarts,
    ooms: merged(m.ooms, lastOoms(obj, range), range.window),
    requests: resourcesOf(containers, 'requests'),
    limits: resourcesOf(containers, 'limits'),
  }
}

/** The 20 pods that peak highest, then one "others" series summing the rest point by point. */
function shown(series: Series[]): Series[] {
  const peak = (s: Series) => s.points.reduce((m, [, v]) => Math.max(m, v), 0)
  const sorted = [...series].sort((a, b) => peak(b) - peak(a))
  const rest = sorted.slice(SHOWN_PODS)
  if (rest.length === 0) return sorted
  const sum = new Map<number, number>()
  for (const s of rest) for (const [t, v] of s.points) sum.set(t, (sum.get(t) ?? 0) + v)
  return [...sorted.slice(0, SHOWN_PODS), { name: 'others', points: [...sum.entries()].sort((a, b) => a[0] - b[0]) }]
}

// The client returns creationTimestamp as a Date: compare instants, never strings.
const createdAt = (o: any) => new Date(o?.metadata?.creationTimestamp ?? 0).getTime() || 0
const newestFirst = (a: any, b: any) => createdAt(b) - createdAt(a)
const ownedBy = (uid: string) => (o: any) => (o?.metadata?.ownerReferences ?? []).some((r: any) => r?.uid === uid)

/** `matchLabels` as a label selector; empty when the workload selects by expressions only. */
function selectorOf(spec: any): string {
  const labels: Record<string, string> = spec?.selector?.matchLabels ?? {}
  return Object.entries(labels).map(([k, v]) => `${k}=${v}`).join(',')
}

/** The Deployment's revision of a ReplicaSet (its annotation), or 0. */
const revisionOf = (o: any) => Number(o?.metadata?.annotations?.['deployment.kubernetes.io/revision']) || 0

interface Workload {
  owned: string[]
  desired: number
  containers: any[]
  olderRevisions: boolean
  indexed: boolean
  /** Its current pods, for the kills they recorded; empty when they cannot be told by labels. */
  podSelector: string
}

async function readWorkload(input: BuildKubeClientInput, kind: WorkloadKind, namespace: string, name: string): Promise<Workload | null> {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return null
  const apps = built.makeApiClient(AppsV1Api)
  const batch = built.makeApiClient(BatchV1Api)
  const base = { owned: [] as string[], olderRevisions: false, indexed: false }
  switch (kind) {
    case 'deployment': {
      const d: any = await withDeadline(apps.readNamespacedDeployment({ name, namespace }))
      const selector = selectorOf(d?.spec)
      const list: any = await withDeadline(apps.listNamespacedReplicaSet({ namespace, limit: 500, ...(selector ? { labelSelector: selector } : {}) }))
      const owned = (list?.items ?? []).filter(ownedBy(d?.metadata?.uid)).sort(newestFirst)
      // Revisions start at 1: when the oldest one kept is later, older ReplicaSets (and their pods' names) are gone.
      const revisions: number[] = owned.map(revisionOf).filter((n: number) => n > 0)
      const olderRevisions = revisions.length > 0 && Math.min(...revisions) > 1
      return { ...base, owned: owned.slice(0, MAX_OWNED).map((o: any) => String(o.metadata.name)), desired: d?.spec?.replicas ?? 1, containers: d?.spec?.template?.spec?.containers ?? [], olderRevisions, podSelector: selector }
    }
    case 'statefulset': {
      const s: any = await withDeadline(apps.readNamespacedStatefulSet({ name, namespace }))
      return { ...base, desired: s?.spec?.replicas ?? 1, containers: s?.spec?.template?.spec?.containers ?? [], podSelector: selectorOf(s?.spec) }
    }
    case 'daemonset': {
      const s: any = await withDeadline(apps.readNamespacedDaemonSet({ name, namespace }))
      return { ...base, desired: s?.status?.desiredNumberScheduled ?? 0, containers: s?.spec?.template?.spec?.containers ?? [], podSelector: selectorOf(s?.spec) }
    }
    case 'job': {
      const j: any = await withDeadline(batch.readNamespacedJob({ name, namespace }))
      return { ...base, desired: j?.spec?.parallelism ?? 1, containers: j?.spec?.template?.spec?.containers ?? [], indexed: j?.spec?.completionMode === 'Indexed', podSelector: selectorOf(j?.spec) }
    }
    case 'cronjob': {
      const c: any = await withDeadline(batch.readNamespacedCronJob({ name, namespace }))
      // Jobs carry no label of their CronJob: listed, then kept by owner.
      const list: any = await withDeadline(batch.listNamespacedJob({ namespace, limit: 500 }))
      const owned: string[] = (list?.items ?? []).filter(ownedBy(c?.metadata?.uid)).sort(newestFirst).slice(0, MAX_OWNED).map((o: any) => String(o.metadata.name))
      const tmpl = c?.spec?.jobTemplate?.spec
      return { ...base, owned, desired: tmpl?.parallelism ?? 1, containers: tmpl?.template?.spec?.containers ?? [], podSelector: owned.length ? `job-name in (${owned.join(',')})` : '' }
    }
  }
}

/** The out-of-memory ends the workload's current pods recorded. */
async function podsOoms(input: BuildKubeClientInput, namespace: string, selector: string, range: Range): Promise<Marker[]> {
  if (!selector) return []
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return []
  try {
    const list: any = await withDeadline(built.makeApiClient(CoreV1Api).listNamespacedPod({ namespace, labelSelector: selector, limit: 500 }))
    return (list?.items ?? []).flatMap((p: any) => lastOoms(p, range))
  } catch {
    return []
  }
}

function total(containers: any[], replicas: number): Resources {
  const out: Resources = {}
  for (const r of Object.values(resourcesOf(containers, 'requests'))) {
    if (r.cpu !== undefined) out.cpu = (out.cpu ?? 0) + r.cpu
    if (r.memory !== undefined) out.memory = (out.memory ?? 0) + r.memory
  }
  if (out.cpu !== undefined) out.cpu = Math.round(out.cpu * replicas * 1000) / 1000
  if (out.memory !== undefined) out.memory *= replicas
  return out
}

const EMPTY_WORKLOAD: WorkloadSeries = { cpuSum: [], memSum: [], cpuByPod: [], memByPod: [], restarts: [], ooms: [], requestedTotal: {}, olderRevisions: false }

export async function workloadSeries(input: BuildKubeClientInput, row: MetricsSourceRow | null, kind: WorkloadKind, namespace: string, name: string, period: Period, now = Date.now()): Promise<WorkloadSeries> {
  const resolved = await resolveSource(input, row)
  if (!resolved.ok) return { ...EMPTY_WORKLOAD, error: resolved.error }
  let w: Workload | null
  try {
    w = await readWorkload(input, kind, namespace, name)
  } catch (e) {
    return { ...EMPTY_WORKLOAD, error: isNotFound(e) ? 'not_found' : 'unreachable' }
  }
  if (!w) return { ...EMPTY_WORKLOAD, error: 'config' }
  const base: WorkloadSeries = { ...EMPTY_WORKLOAD, requestedTotal: total(w.containers, w.desired), olderRevisions: w.olderRevisions }
  const regex = workloadPodRegex(kind, name, w.owned, { indexed: w.indexed })
  if (!regex) return base
  const source = resolved.source
  const range = rangeOf(period, now)
  const sel = withMatchers(podsSelector(namespace, regex), source.matchers)
  const [cs, ms, cp, mp, m, read] = await Promise.all([
    promRange(source, cpuSum(sel, range.window), range),
    promRange(source, memSum(sel, range.window), range),
    promRange(source, cpuByPod(sel, range.window), range),
    promRange(source, memByPod(sel, range.window), range),
    marks(source, sel, range),
    podsOoms(input, namespace, w.podSelector, range),
  ])
  for (const r of [cs, ms, cp, mp]) if (!r.ok) return { ...base, error: r.error }
  return {
    ...base,
    cpuSum: toSeries(cs.result, 'none').map(s => ({ ...s, name: 'total' })),
    memSum: toSeries(ms.result, 'none').map(s => ({ ...s, name: 'total' })),
    cpuByPod: shown(toSeries(cp.result, 'pod')),
    memByPod: shown(toSeries(mp.result, 'pod')),
    restarts: m.restarts,
    ooms: merged(m.ooms, read, range.window),
  }
}

function toTop(result: unknown): TopPod[] {
  return (Array.isArray(result) ? (result as { metric?: Record<string, string>; value?: [number, string] }[]) : []).map(r => ({
    namespace: r.metric?.namespace ?? '',
    pod: r.metric?.pod ?? '',
    value: Number(r.value?.[1] ?? 0),
  }))
}

export async function topPods(input: BuildKubeClientInput, row: MetricsSourceRow | null): Promise<{ cpu: TopPod[]; memory: TopPod[]; error?: MetricsError }> {
  const resolved = await resolveSource(input, row)
  if (!resolved.ok) return { cpu: [], memory: [], error: resolved.error }
  const source = resolved.source
  const [cpu, mem] = await Promise.all([promQuery(source, topPodsQuery('cpu', source.matchers)), promQuery(source, topPodsQuery('memory', source.matchers))])
  if (!cpu.ok) return { cpu: [], memory: [], error: cpu.error }
  if (!mem.ok) return { cpu: [], memory: [], error: mem.error }
  return { cpu: toTop(cpu.result), memory: toTop(mem.result) }
}
