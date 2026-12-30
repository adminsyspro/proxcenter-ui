import {
  CoreV1Api,
  AppsV1Api,
  BatchV1Api,
  NetworkingV1Api,
} from '@kubernetes/client-node'
import type { ResourceListItem, K8sResourceKind } from '../types'
import type { K8sErrorCode } from './errors'
import { classifyK8sError } from './errors'
import { buildKubeClient, type BuildKubeClientInput } from './client'
import { parseCpuMillis, parseMemBytes } from './metrics'
import { base, rfc3339, LISTED, LIST_CAP } from './listItemBase'
import { ACCESS_KIND_TABLE } from './accessResources'
import { MORE_KIND_TABLE } from './moreKinds'
import { quotaRatio } from '../quantity'

export { projectRole, projectBinding, projectServiceAccount, projectResourceQuota, projectLimitRange } from './accessResources'

type ListResourcesInput = BuildKubeClientInput

function derefI32(n: number | undefined | null): number {
  return n ?? 0
}

// ── per-kind projectors ────────────────────────────────────────────────────

export function projectPod(p: any): ResourceListItem {
  const it = base('pod', p)
  const containers: any[] = p.spec?.containers ?? []
  const statuses: any[] = p.status?.containerStatuses ?? []
  let ready = 0
  let restarts = 0
  for (const cs of statuses) {
    if (cs.ready) ready++
    restarts += cs.restartCount ?? 0
  }
  it.summary['phase'] = p.status?.phase ?? ''
  it.summary['ready'] = `${ready}/${containers.length}`
  it.summary['restarts'] = String(restarts)
  it.summary['node'] = p.spec?.nodeName ?? ''
  it.summary['podIP'] = p.status?.podIP ?? ''
  // Names only, for the terminal and the files: never shown as a column.
  it.summary['containers'] = containers.map(c => c?.name).filter(Boolean).join(',')
  const reason = podReason(p)
  if (reason) it.summary['reason'] = reason
  return it
}

/**
 * Why a pod is unhealthy, in kubectl's words: the waiting or terminated
 * reason of its first failing container (OOMKilled from the last run of a
 * restarting one), else the pod's own reason (Evicted), else Unschedulable
 * for a pod the scheduler could not place. Empty for a healthy pod.
 */
export function podReason(p: any): string {
  for (const cs of [...(p.status?.initContainerStatuses ?? []), ...(p.status?.containerStatuses ?? [])]) {
    if (cs.ready) continue
    const waiting = cs.state?.waiting?.reason
    if (waiting && waiting !== 'ContainerCreating' && waiting !== 'PodInitializing') {
      return cs.lastState?.terminated?.reason === 'OOMKilled' ? 'OOMKilled' : waiting
    }
    const terminated = cs.state?.terminated?.reason
    if (terminated && terminated !== 'Completed') return terminated
  }
  if (p.status?.reason) return p.status.reason
  const scheduled = (p.status?.conditions ?? []).find((c: any) => c.type === 'PodScheduled')
  if (scheduled?.status === 'False' && scheduled.reason) return scheduled.reason
  return ''
}

// Exported for tests.
const NODE_PRESSURE_CONDITIONS = new Set(['MemoryPressure', 'DiskPressure', 'PIDPressure', 'NetworkUnavailable'])

export function projectNode(n: any): ResourceListItem {
  const it = base('node', n)
  let ready = 'False'
  for (const cnd of (n.status?.conditions ?? [])) {
    if (cnd.type === 'Ready' && cnd.status === 'True') ready = 'True'
  }
  it.summary['ready'] = ready
  it.summary['version'] = n.status?.nodeInfo?.kubeletVersion ?? ''
  for (const a of (n.status?.addresses ?? [])) {
    if (a.type === 'InternalIP') it.summary['internalIP'] = a.address
    if (a.type === 'Hostname') it.summary['hostname'] = a.address
  }
  const roles: string[] = []
  for (const k of Object.keys(n.metadata?.labels ?? {})) {
    if (k.startsWith('node-role.kubernetes.io/')) {
      roles.push(k.slice('node-role.kubernetes.io/'.length))
    }
  }
  roles.sort((a, b) => a.localeCompare(b))
  // No role label at all (a k3s agent, a kubeadm worker): a worker.
  it.summary['roles'] = roles.length > 0 ? roles.join(',') : 'worker'
  // Identity fields for VM-to-K8s-node correlation.
  const rawUuid: string = n.status?.nodeInfo?.systemUUID ?? ''
  if (rawUuid) it.summary['systemUUID'] = rawUuid.toLowerCase()
  const providerID: string = n.spec?.providerID ?? ''
  if (providerID) it.summary['providerID'] = providerID
  it.summary['unschedulable'] = n.spec?.unschedulable === true ? 'true' : 'false'
  // Size of the node as Kubernetes sees it (cores, memory in bytes): the
  // workers of one cluster may differ.
  const cpuMilli = parseCpuMillis(n.status?.capacity?.cpu ?? '')
  const memBytes = parseMemBytes(n.status?.capacity?.memory ?? '')
  if (cpuMilli > 0) it.summary['cpuSize'] = String(cpuMilli / 1000)
  if (memBytes > 0) it.summary['memSize'] = String(memBytes)
  const pressure = (n.status?.conditions ?? [])
    .filter((c: any) => NODE_PRESSURE_CONDITIONS.has(c.type) && c.status === 'True')
    .map((c: any) => c.type)
  if (pressure.length) it.summary['pressure'] = pressure.join(',')
  return it
}

export function projectDeployment(d: any): ResourceListItem {
  const it = base('deployment', d)
  it.summary['ready'] = `${d.status?.readyReplicas ?? 0}/${derefI32(d.spec?.replicas)}`
  it.summary['upToDate'] = String(d.status?.updatedReplicas ?? 0)
  it.summary['available'] = String(d.status?.availableReplicas ?? 0)
  return it
}

export function projectStatefulSet(s: any): ResourceListItem {
  const it = base('statefulset', s)
  it.summary['ready'] = `${s.status?.readyReplicas ?? 0}/${derefI32(s.spec?.replicas)}`
  return it
}

export function projectDaemonSet(d: any): ResourceListItem {
  const it = base('daemonset', d)
  it.summary['ready'] = `${d.status?.numberReady ?? 0}/${d.status?.desiredNumberScheduled ?? 0}`
  return it
}

export function projectJob(j: any): ResourceListItem {
  const it = base('job', j)
  it.summary['completions'] = `${j.status?.succeeded ?? 0}/${derefI32(j.spec?.completions)}`
  if (j.status?.completionTime != null) {
    it.summary['status'] = 'Complete'
  } else if ((j.status?.failed ?? 0) > 0) {
    it.summary['status'] = 'Failed'
  } else {
    it.summary['status'] = 'Running'
  }
  return it
}

function projectCronJob(c: any): ResourceListItem {
  const it = base('cronjob', c)
  it.summary['schedule'] = c.spec?.schedule ?? ''
  it.summary['suspend'] = String(c.spec?.suspend ?? false)
  if (c.status?.lastScheduleTime != null) {
    it.summary['lastSchedule'] = rfc3339(c.status.lastScheduleTime)
  }
  return it
}

function projectService(s: any): ResourceListItem {
  const it = base('service', s)
  it.summary['type'] = s.spec?.type ?? ''
  it.summary['clusterIP'] = s.spec?.clusterIP ?? ''
  const portStrs: string[] = []
  for (const p of (s.spec?.ports ?? [])) {
    portStrs.push(`${p.port}/${p.protocol}`)
  }
  it.summary['ports'] = portStrs.join(',')
  return it
}

function projectIngress(i: any): ResourceListItem {
  const it = base('ingress', i)
  const hosts: string[] = []
  for (const r of (i.spec?.rules ?? [])) {
    if (r.host) hosts.push(r.host)
  }
  it.summary['hosts'] = hosts.join(',')
  return it
}

function projectConfigMap(c: any): ResourceListItem {
  const it = base('configmap', c)
  const keys = Object.keys(c.data ?? {}).length + Object.keys(c.binaryData ?? {}).length
  it.summary['keys'] = String(keys)
  return it
}

const MAX_EVENT_MESSAGE = 2000

function eventTime(e: any): number {
  const t = e.lastTimestamp ?? e.eventTime ?? e.metadata?.creationTimestamp
  const ms = t ? new Date(t).getTime() : 0
  return Number.isNaN(ms) ? 0 : ms
}

function projectEventRow(e: any): ResourceListItem {
  const it = base('event', e)
  const message: string = e.message ?? ''
  it.summary['type'] = e.type ?? ''
  it.summary['reason'] = e.reason ?? ''
  it.summary['object'] = `${e.involvedObject?.kind ?? ''}/${e.involvedObject?.name ?? ''}`
  it.summary['message'] = message.length > MAX_EVENT_MESSAGE ? message.slice(0, MAX_EVENT_MESSAGE) : message
  it.summary['count'] = String(e.count ?? 0)
  const seen = eventTime(e)
  it.summary['lastSeen'] = seen ? rfc3339(new Date(seen)) : ''
  return it
}

export function projectPvc(p: any): ResourceListItem {
  const it = base('pvc', p)
  it.summary['status'] = p.status?.phase ?? ''
  it.summary['storageClass'] = p.spec?.storageClassName ?? ''
  it.summary['capacity'] = p.status?.capacity?.storage ?? ''
  return it
}

function projectPv(p: any): ResourceListItem {
  const it = base('pv', p)
  it.summary['status'] = p.status?.phase ?? ''
  it.summary['storageClass'] = p.spec?.storageClassName ?? ''
  it.summary['capacity'] = p.spec?.capacity?.storage ?? ''
  // The CSI driver behind the volume, when it has one: tells a Proxmox disk from the rest.
  if (p.spec?.csi?.driver) it.summary['driver'] = String(p.spec.csi.driver)
  return it
}

/** Where a namespace row keeps its quota usage between the read and the projection. */
const QUOTA_FIELD = '__pxcQuota'

/** The quota columns of the namespaces table: CPU, memory and pods, each its own. */
export const QUOTA_MEASURES = {
  quotaCpu: ['requests.cpu', 'cpu', 'limits.cpu'],
  quotaMemory: ['requests.memory', 'memory', 'limits.memory'],
  quotaPods: ['pods'],
} as const
type QuotaColumn = keyof typeof QUOTA_MEASURES
type QuotaUse = { ratio: number; used: string; hard: string }

function projectNamespace(n: any): ResourceListItem {
  const it = base('namespace', n)
  it.summary['phase'] = n.status?.phase ?? ''
  const quota = n?.[QUOTA_FIELD] as Partial<Record<QuotaColumn, QuotaUse>> | 'unread' | undefined
  for (const col of Object.keys(QUOTA_MEASURES) as QuotaColumn[]) {
    if (quota === 'unread' || quota === undefined) { it.summary[col] = ''; continue }
    const use = quota[col]
    it.summary[col] = use ? String(Math.round(use.ratio * 100)) : 'none'
    if (use) it.summary[`${col}Text`] = `${use.used}/${use.hard}`
  }
  return it
}

/**
 * The namespaces, each with its quota use per column (CPU, memory, pods): the
 * percent ('none' without such a limit) and "used/hard". Requests are taken
 * before limits; of two quotas limiting the same thing, the most used counts.
 * The quotas are one more list; when it fails the columns stay empty.
 */
async function namespacesWithQuota(core: CoreV1Api): Promise<any[]> {
  const [namespaces, quotas] = await Promise.all([
    core.listNamespace(LISTED).then(r => r.items),
    core.listResourceQuotaForAllNamespaces().then(r => r.items, () => null),
  ])
  if (!quotas) return namespaces.map((n: any) => ({ ...n, [QUOTA_FIELD]: 'unread' }))
  const uses = new Map<string, Partial<Record<QuotaColumn, QuotaUse>>>()
  for (const q of quotas as any[]) {
    const ns = String(q?.metadata?.namespace ?? '')
    const hard: Record<string, string> = q?.status?.hard ?? q?.spec?.hard ?? {}
    const used: Record<string, string> = q?.status?.used ?? {}
    const row = uses.get(ns) ?? {}
    for (const col of Object.keys(QUOTA_MEASURES) as QuotaColumn[]) {
      const key = QUOTA_MEASURES[col].find(k => hard[k] !== undefined)
      if (!key) continue
      const use = { ratio: quotaRatio(used[key] ?? '0', hard[key]) ?? 0, used: used[key] ?? '0', hard: hard[key] }
      if (!row[col] || use.ratio > row[col]!.ratio) row[col] = use
    }
    uses.set(ns, row)
  }
  return namespaces.map((n: any) => ({ ...n, [QUOTA_FIELD]: uses.get(String(n?.metadata?.name ?? '')) ?? {} }))
}

// ── dispatch table ─────────────────────────────────────────────────────────

type KindEntry = {
  scope: 'cluster' | 'namespaced'
  fetch: (makeApiClient: <T>(cls: new (...a: any[]) => T) => T, namespace?: string) => Promise<any[]>
  project: (obj: any) => ResourceListItem
  /** Keep the order returned by fetch instead of sorting by namespace and name. */
  keepOrder?: boolean
}

export const KIND_TABLE: Partial<Record<K8sResourceKind, KindEntry>> = {
  pod: {
    scope: 'namespaced',
    fetch: (make, ns) => {
      const api = make(CoreV1Api)
      return ns
        ? api.listNamespacedPod({ namespace: ns, ...LISTED }).then(r => r.items)
        : api.listPodForAllNamespaces(LISTED).then(r => r.items)
    },
    project: projectPod,
  },
  node: {
    scope: 'cluster',
    fetch: (make) => make(CoreV1Api).listNode(LISTED).then(r => r.items),
    project: projectNode,
  },
  namespace: {
    scope: 'cluster',
    fetch: (make) => namespacesWithQuota(make(CoreV1Api)),
    project: projectNamespace,
  },
  deployment: {
    scope: 'namespaced',
    fetch: (make, ns) => {
      const api = make(AppsV1Api)
      return ns
        ? api.listNamespacedDeployment({ namespace: ns, ...LISTED }).then(r => r.items)
        : api.listDeploymentForAllNamespaces(LISTED).then(r => r.items)
    },
    project: projectDeployment,
  },
  statefulset: {
    scope: 'namespaced',
    fetch: (make, ns) => {
      const api = make(AppsV1Api)
      return ns
        ? api.listNamespacedStatefulSet({ namespace: ns, ...LISTED }).then(r => r.items)
        : api.listStatefulSetForAllNamespaces(LISTED).then(r => r.items)
    },
    project: projectStatefulSet,
  },
  daemonset: {
    scope: 'namespaced',
    fetch: (make, ns) => {
      const api = make(AppsV1Api)
      return ns
        ? api.listNamespacedDaemonSet({ namespace: ns, ...LISTED }).then(r => r.items)
        : api.listDaemonSetForAllNamespaces(LISTED).then(r => r.items)
    },
    project: projectDaemonSet,
  },
  job: {
    scope: 'namespaced',
    fetch: (make, ns) => {
      const api = make(BatchV1Api)
      return ns
        ? api.listNamespacedJob({ namespace: ns, ...LISTED }).then(r => r.items)
        : api.listJobForAllNamespaces(LISTED).then(r => r.items)
    },
    project: projectJob,
  },
  cronjob: {
    scope: 'namespaced',
    fetch: (make, ns) => {
      const api = make(BatchV1Api)
      return ns
        ? api.listNamespacedCronJob({ namespace: ns, ...LISTED }).then(r => r.items)
        : api.listCronJobForAllNamespaces(LISTED).then(r => r.items)
    },
    project: projectCronJob,
  },
  service: {
    scope: 'namespaced',
    fetch: (make, ns) => {
      const api = make(CoreV1Api)
      return ns
        ? api.listNamespacedService({ namespace: ns, ...LISTED }).then(r => r.items)
        : api.listServiceForAllNamespaces(LISTED).then(r => r.items)
    },
    project: projectService,
  },
  ingress: {
    scope: 'namespaced',
    fetch: (make, ns) => {
      const api = make(NetworkingV1Api)
      return ns
        ? api.listNamespacedIngress({ namespace: ns, ...LISTED }).then(r => r.items)
        : api.listIngressForAllNamespaces(LISTED).then(r => r.items)
    },
    project: projectIngress,
  },
  // Most recent first: the table shows what is happening now, not an
  // alphabetical list of generated event names.
  event: {
    scope: 'namespaced',
    keepOrder: true,
    fetch: (make, ns) => {
      const api = make(CoreV1Api)
      const list = ns ? api.listNamespacedEvent({ namespace: ns }) : api.listEventForAllNamespaces()
      return list.then(r => [...r.items].sort((a, b) => eventTime(b) - eventTime(a)))
    },
    project: projectEventRow,
  },
  configmap: {
    scope: 'namespaced',
    fetch: (make, ns) => {
      const api = make(CoreV1Api)
      return ns
        ? api.listNamespacedConfigMap({ namespace: ns, ...LISTED }).then(r => r.items)
        : api.listConfigMapForAllNamespaces(LISTED).then(r => r.items)
    },
    project: projectConfigMap,
  },
  pvc: {
    scope: 'namespaced',
    fetch: (make, ns) => {
      const api = make(CoreV1Api)
      return ns
        ? api.listNamespacedPersistentVolumeClaim({ namespace: ns, ...LISTED }).then(r => r.items)
        : api.listPersistentVolumeClaimForAllNamespaces(LISTED).then(r => r.items)
    },
    project: projectPvc,
  },
  pv: {
    scope: 'cluster',
    fetch: (make) => make(CoreV1Api).listPersistentVolume(LISTED).then(r => r.items),
    project: projectPv,
  },
  ...ACCESS_KIND_TABLE,
  ...MORE_KIND_TABLE,
}

// ── public API ─────────────────────────────────────────────────────────────

export async function listResources(
  input: ListResourcesInput,
  kind: K8sResourceKind,
  namespace?: string,
): Promise<{ ok: boolean; errorCode?: K8sErrorCode; value?: { items: ResourceListItem[]; truncated: boolean } }> {
  const entry = KIND_TABLE[kind]
  if (!entry) return { ok: false, errorCode: 'not_found' }

  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) {
    return { ok: false, errorCode: 'config' }
  }

  const ns = entry.scope === 'cluster' ? undefined : namespace

  let rawItems: any[]
  try {
    rawItems = await entry.fetch(built.makeApiClient, ns)
  } catch (err) {
    return { ok: false, errorCode: classifyK8sError(err) }
  }

  const projected = rawItems.map(entry.project)

  if (!entry.keepOrder) {
    projected.sort((a, b) => {
      const nsCmp = (a.namespace ?? '').localeCompare(b.namespace ?? '')
      if (nsCmp !== 0) return nsCmp
      return a.name.localeCompare(b.name)
    })
  }

  const truncated = projected.length > LIST_CAP
  const items = truncated ? projected.slice(0, LIST_CAP) : projected

  return { ok: true, value: { items, truncated } }
}
