// Namespaces managed from ProxCenter: create one with its labels, Pod Security
// level and quota, change them, delete it, and read what it holds. Same
// guarded client and per-call deadline as the other cluster operations.

import { AppsV1Api, CoreV1Api, PatchStrategy, setHeaderOptions, type V1ResourceQuota } from '@kubernetes/client-node'
import type { K8sErrorCode } from './errors'
import { classifyK8sError } from './errors'
import { buildKubeClient, type BuildKubeClientInput } from './client'
import { MANAGED_BY, MANAGED_BY_LABEL } from './registryOps'
import { HELM_OWNER_SELECTOR, HELM_SECRET_TYPE } from '../helm/release'
import {
  DEFAULTS_NAME, DEFAULT_REQUESTS, POD_SECURITY_LABEL, POD_SECURITY_LEVELS, PROJECT_LABEL, QUOTA_NAME, isProtectedNamespace, isReservedKey, quotaHard, quotaOf,
  type NamespaceContents, type NamespaceCreate, type NamespaceQuota, type NamespaceSettings, type NamespaceState, type PodSecurityLevel,
} from '../namespaces/spec'
import { DEFAULT_PROJECT_POD_SECURITY, PROJECT_POD_SECURITY } from '../projects/spec'

export type { NamespaceContents, NamespaceState }

const PER_CALL_TIMEOUT_MS = 10_000
/** Each count of a namespace's content stops at this many objects. */
export const CONTENT_LIST_CAP = 500
const METADATA_ONLY = setHeaderOptions('Accept', 'application/json;as=PartialObjectMetadataList;g=meta.k8s.io;v=v1')
const MERGE_PATCH = setHeaderOptions('Content-Type', PatchStrategy.MergePatch)
const MANAGED = { [MANAGED_BY_LABEL]: MANAGED_BY }

type OpResult<T> = { ok: boolean; errorCode?: K8sErrorCode; value?: T }

function withDeadline<T>(p: Promise<T>, ms = PER_CALL_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`k8s call exceeded ${ms}ms deadline`)), ms)
    void p.then(
      (v) => { clearTimeout(timer); resolve(v) },
      (e) => { clearTimeout(timer); reject(e) },
    )
  })
}

const isNotFound = (err: unknown) => classifyK8sError(err) === 'not_found'

function clients(input: BuildKubeClientInput): { core: CoreV1Api; apps: AppsV1Api } | null {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return null
  return { core: built.makeApiClient(CoreV1Api), apps: built.makeApiClient(AppsV1Api) }
}

/** The editable part of a label or annotation map: Kubernetes' own keys are left out. */
const editable = (m: Record<string, string> | undefined) =>
  Object.fromEntries(Object.entries(m ?? {}).filter(([k]) => !isReservedKey(k)))

type MetaList = { items?: { metadata?: { name?: string; labels?: Record<string, string> } }[]; metadata?: { _continue?: string } }

/** A key Flux sets: its prefix is toolkit.fluxcd.io or one of its subdomains (kustomize., helm.). */
function isFluxKey(key: string): boolean {
  const slash = key.indexOf('/')
  if (slash < 0) return false
  const prefix = key.slice(0, slash)
  return prefix === 'toolkit.fluxcd.io' || prefix.endsWith('.toolkit.fluxcd.io')
}

function gitopsOf(labels: Record<string, string>, annotations: Record<string, string>): NamespaceState['gitops'] {
  const keys = [...Object.keys(labels), ...Object.keys(annotations)]
  if (keys.some(k => k.startsWith('argocd.argoproj.io/'))) return 'argocd'
  if (keys.some(isFluxKey)) return 'flux'
  return null
}

/**
 * What a namespace holds, from lists of names only (no object bodies): pods
 * (and how many run), workloads, services, volumes, Helm releases. Eight small
 * lists at once, each capped. A failed count leaves the contents out.
 */
async function readContents(core: CoreV1Api, apps: AppsV1Api, namespace: string): Promise<{ contents: NamespaceContents | null; helmReleases: string[] }> {
  const q = { namespace, limit: CONTENT_LIST_CAP }
  const lists: (MetaList | null)[] = await Promise.all([
    core.listNamespacedPod(q, METADATA_ONLY),
    core.listNamespacedPod({ ...q, fieldSelector: 'status.phase=Running' }, METADATA_ONLY),
    apps.listNamespacedDeployment(q, METADATA_ONLY),
    apps.listNamespacedStatefulSet(q, METADATA_ONLY),
    apps.listNamespacedDaemonSet(q, METADATA_ONLY),
    core.listNamespacedService(q, METADATA_ONLY),
    core.listNamespacedPersistentVolumeClaim(q, METADATA_ONLY),
    core.listNamespacedSecret({ ...q, labelSelector: HELM_OWNER_SELECTOR, fieldSelector: `type=${HELM_SECRET_TYPE}` }, METADATA_ONLY),
  ].map(p => withDeadline(p as Promise<unknown>).then(l => l as MetaList, (): MetaList | null => null)))
  const releaseNames: string[] = (lists[7]?.items ?? []).map(s => s.metadata?.labels?.name ?? '').filter(n => n !== '')
  const releases = [...new Set(releaseNames)].sort((a, b) => a.localeCompare(b))
  if (lists.slice(0, 7).some(l => l === null)) return { contents: null, helmReleases: releases }
  const count = (l: MetaList | null) => l?.items?.length ?? 0
  return {
    contents: {
      pods: count(lists[0]),
      podsRunning: count(lists[1]),
      deployments: count(lists[2]),
      statefulsets: count(lists[3]),
      daemonsets: count(lists[4]),
      services: count(lists[5]),
      volumes: count(lists[6]),
      truncated: lists.slice(0, 7).some(l => !!l?.metadata?._continue),
    },
    helmReleases: releases,
  }
}

/** A namespace as the drawer and the edit dialog show it. */
export async function readNamespaceState(input: BuildKubeClientInput, name: string): Promise<OpResult<NamespaceState>> {
  const c = clients(input)
  if (!c) return { ok: false, errorCode: 'config' }
  try {
    const ns = await withDeadline(c.core.readNamespace({ name }))
    const labels = ns.metadata?.labels ?? {}
    const annotations = ns.metadata?.annotations ?? {}
    const [quotas, content] = await Promise.all([
      withDeadline(c.core.listNamespacedResourceQuota({ namespace: name })).then(r => r.items, (): V1ResourceQuota[] => []),
      readContents(c.core, c.apps, name),
    ])
    const ours = quotas.find(q => q.metadata?.name === QUOTA_NAME)
    const level = labels[POD_SECURITY_LABEL]
    return {
      ok: true,
      value: {
        name,
        phase: ns.status?.phase ?? '',
        labels: editable(labels),
        annotations: editable(annotations),
        reserved: Object.fromEntries([...Object.entries(labels), ...Object.entries(annotations)].filter(([k]) => isReservedKey(k))),
        podSecurity: (POD_SECURITY_LEVELS as readonly string[]).includes(level) ? (level as PodSecurityLevel) : null,
        quota: quotaOf(ours?.spec?.hard as Record<string, string> | undefined),
        otherQuotas: quotas.map(q => q.metadata?.name ?? '').filter(n => n && n !== QUOTA_NAME),
        contents: content.contents,
        helmReleases: content.helmReleases,
        gitops: gitopsOf(labels, annotations),
        protected: isProtectedNamespace(name),
      },
    }
  } catch (err) {
    return { ok: false, errorCode: classifyK8sError(err) }
  }
}

/**
 * The quota ProxCenter writes, with default requests for the containers that
 * set none (a quota on requests refuses such pods). Without a quota, both go.
 */
async function applyQuota(core: CoreV1Api, namespace: string, quota: NamespaceQuota | null): Promise<void> {
  if (!quota) {
    const gone = (err: unknown) => { if (!isNotFound(err)) throw err }
    await withDeadline<unknown>(core.deleteNamespacedResourceQuota({ name: QUOTA_NAME, namespace })).catch(gone)
    await withDeadline<unknown>(core.deleteNamespacedLimitRange({ name: DEFAULTS_NAME, namespace })).catch(gone)
    return
  }
  const body = { metadata: { name: QUOTA_NAME, namespace, labels: MANAGED }, spec: { hard: quotaHard(quota) } }
  const existing = await withDeadline(core.readNamespacedResourceQuota({ name: QUOTA_NAME, namespace })).catch(err => {
    if (isNotFound(err)) return null
    throw err
  })
  if (existing) {
    await withDeadline(core.replaceNamespacedResourceQuota({ name: QUOTA_NAME, namespace, body: { ...body, metadata: { ...body.metadata, resourceVersion: existing.metadata?.resourceVersion } } }))
  } else {
    await withDeadline(core.createNamespacedResourceQuota({ namespace, body }))
  }
  const defaults = {
    metadata: { name: DEFAULTS_NAME, namespace, labels: MANAGED },
    spec: { limits: [{ type: 'Container', defaultRequest: { ...DEFAULT_REQUESTS } }] },
  }
  await withDeadline(core.createNamespacedLimitRange({ namespace, body: defaults })).catch(err => {
    if (classifyK8sError(err) !== 'conflict') throw err
  })
}

function withLevel(labels: Record<string, string>, level: PodSecurityLevel | null): Record<string, string> {
  return level ? { ...labels, [POD_SECURITY_LABEL]: level } : labels
}

/**
 * Creates a namespace with its labels, annotations and level, then its quota.
 * A quota that fails leaves the namespace created: quotaError says why.
 * `project`: the project label it is created with.
 */
export async function createNamespace(
  input: BuildKubeClientInput,
  spec: NamespaceCreate,
  opts: { project?: string } = {},
): Promise<OpResult<{ quotaError: K8sErrorCode | null }>> {
  const c = clients(input)
  if (!c) return { ok: false, errorCode: 'config' }
  const labels = { ...withLevel(spec.labels, spec.podSecurity) }
  if (opts.project) labels[PROJECT_LABEL] = opts.project
  try {
    await withDeadline(c.core.createNamespace({
      body: { metadata: { name: spec.name, labels, annotations: spec.annotations } },
    }))
  } catch (err) {
    return { ok: false, errorCode: classifyK8sError(err) }
  }
  if (!spec.quota) return { ok: true, value: { quotaError: null } }
  try {
    await applyQuota(c.core, spec.name, spec.quota)
    return { ok: true, value: { quotaError: null } }
  } catch (err) {
    return { ok: true, value: { quotaError: classifyK8sError(err) } }
  }
}

/**
 * The merge patch that takes a namespace's editable labels and annotations to
 * the ones asked: removed keys go (null), Kubernetes' own keys are not touched,
 * the Pod Security label follows the level.
 */
export function settingsPatch(current: { labels?: Record<string, string>; annotations?: Record<string, string> }, next: NamespaceSettings) {
  const diff = (now: Record<string, string>, want: Record<string, string>) => {
    const out: Record<string, string | null> = {}
    for (const k of Object.keys(now)) if (!(k in want)) out[k] = null
    for (const [k, v] of Object.entries(want)) if (now[k] !== v) out[k] = v
    return out
  }
  const labels = diff(editable(current.labels), next.labels)
  const level = current.labels?.[POD_SECURITY_LABEL] ?? null
  if (level !== next.podSecurity) labels[POD_SECURITY_LABEL] = next.podSecurity
  return { metadata: { labels, annotations: diff(editable(current.annotations), next.annotations) } }
}

/** Changes a namespace's labels, annotations, level and quota. */
export async function updateNamespace(input: BuildKubeClientInput, name: string, settings: NamespaceSettings): Promise<OpResult<{ updated: true }>> {
  const c = clients(input)
  if (!c) return { ok: false, errorCode: 'config' }
  try {
    const ns = await withDeadline(c.core.readNamespace({ name }))
    const patch = settingsPatch({ labels: ns.metadata?.labels, annotations: ns.metadata?.annotations }, settings)
    await withDeadline(c.core.patchNamespace({ name, body: patch }, MERGE_PATCH))
    await applyQuota(c.core, name, settings.quota)
    return { ok: true, value: { updated: true } }
  } catch (err) {
    return { ok: false, errorCode: classifyK8sError(err) }
  }
}

/** Writes (a project name) or removes (null) the project label of a namespace. */
export async function setProjectLabel(input: BuildKubeClientInput, name: string, project: string | null): Promise<OpResult<{ labelled: true }>> {
  const c = clients(input)
  if (!c) return { ok: false, errorCode: 'config' }
  try {
    await withDeadline(c.core.patchNamespace({ name, body: { metadata: { labels: { [PROJECT_LABEL]: project } } } }, MERGE_PATCH))
    return { ok: true, value: { labelled: true } }
  } catch (err) {
    return { ok: false, errorCode: classifyK8sError(err) }
  }
}

/**
 * Holds a namespace joining a project to a project's Pod Security level: one
 * without a level, or a privileged one, is raised to baseline. A member applies
 * through ProxCenter's own credential and opens pod terminals there: without
 * the level, a privileged pod would take them out of the project onto the node.
 * Pods already running keep running; the level applies to the next ones.
 */
export async function holdToProjectPodSecurity(input: BuildKubeClientInput, name: string): Promise<OpResult<{ level: PodSecurityLevel; raised: boolean }>> {
  const c = clients(input)
  if (!c) return { ok: false, errorCode: 'config' }
  try {
    const ns = await withDeadline(c.core.readNamespace({ name }))
    const level = ns.metadata?.labels?.[POD_SECURITY_LABEL] as PodSecurityLevel | undefined
    if (level && PROJECT_POD_SECURITY.includes(level)) return { ok: true, value: { level, raised: false } }
    await withDeadline(c.core.patchNamespace({ name, body: { metadata: { labels: { [POD_SECURITY_LABEL]: DEFAULT_PROJECT_POD_SECURITY } } } }, MERGE_PATCH))
    return { ok: true, value: { level: DEFAULT_PROJECT_POD_SECURITY, raised: true } }
  } catch (err) {
    return { ok: false, errorCode: classifyK8sError(err) }
  }
}

/** Deletes a namespace and all it holds; Kubernetes' own are refused (conflict). */
export async function deleteNamespace(input: BuildKubeClientInput, name: string): Promise<OpResult<{ deleted: true }>> {
  if (isProtectedNamespace(name)) return { ok: false, errorCode: 'conflict' }
  const c = clients(input)
  if (!c) return { ok: false, errorCode: 'config' }
  try {
    await withDeadline(c.core.deleteNamespace({ name }))
    return { ok: true, value: { deleted: true } }
  } catch (err) {
    return { ok: false, errorCode: classifyK8sError(err) }
  }
}
