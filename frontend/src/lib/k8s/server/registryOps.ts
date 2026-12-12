// Container registries seen from a cluster: which workloads run which images,
// and the image pull secret ProxCenter writes for a registry. Same guarded
// client and per-call deadline as the other cluster operations.

import { AppsV1Api, BatchV1Api, CoreV1Api, PatchStrategy, setHeaderOptions } from '@kubernetes/client-node'
import type { K8sErrorCode } from './errors'
import { classifyK8sError } from './errors'
import { buildKubeClient, type BuildKubeClientInput } from './client'
import { byCodeUnit } from '@/lib/codeUnitOrder'

const PER_CALL_TIMEOUT_MS = 10_000
/** Each workload list stops at this many objects. */
export const WORKLOAD_LIST_CAP = 500
export const MANAGED_BY_LABEL = 'app.kubernetes.io/managed-by'
export const MANAGED_BY = 'proxcenter'
export const REGISTRY_ANNOTATION = 'proxcenter.io/registry'
/** Written since the secrets are listed per registry: a renamed registry keeps its secrets. */
export const REGISTRY_ID_ANNOTATION = 'proxcenter.io/registry-id'
const DOCKER_CONFIG_TYPE = 'kubernetes.io/dockerconfigjson'
/** The managed secrets and the service accounts of a cluster are each read up to this many. */
export const PULL_SECRET_LIST_CAP = 500

type OpResult<T> = { ok: boolean; errorCode?: K8sErrorCode; value?: T }

function withDeadline<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`k8s call exceeded ${ms}ms deadline`)), ms)
    void p.then(
      (v) => { clearTimeout(timer); resolve(v) },
      (e) => { clearTimeout(timer); reject(e) },
    )
  })
}

export type WorkloadKind = 'deployment' | 'statefulset' | 'daemonset' | 'cronjob' | 'job'

export interface WorkloadImage {
  kind: WorkloadKind
  namespace: string
  name: string
  container: string
  image: string
}

type PodSpecLike = { containers?: { name?: string; image?: string }[]; initContainers?: { name?: string; image?: string }[] } | undefined

function imagesOf(kind: WorkloadKind, obj: any, spec: PodSpecLike): WorkloadImage[] {
  const namespace = obj?.metadata?.namespace ?? ''
  const name = obj?.metadata?.name ?? ''
  return [...(spec?.initContainers ?? []), ...(spec?.containers ?? [])]
    .filter(c => !!c?.image)
    .map(c => ({ kind, namespace, name, container: c.name ?? '', image: c.image! }))
}

/** Jobs a CronJob created are counted under the CronJob. */
function ownedByCronJob(job: any): boolean {
  return (job?.metadata?.ownerReferences ?? []).some((o: any) => o?.kind === 'CronJob')
}

type ListFn = () => Promise<{ items?: any[]; metadata?: { _continue?: string } }>

/** Images of the pod templates of every workload, one list per kind, each capped. */
export async function listWorkloadImages(input: BuildKubeClientInput): Promise<OpResult<{ images: WorkloadImage[]; truncated: boolean }>> {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return { ok: false, errorCode: 'config' }
  const apps = built.makeApiClient(AppsV1Api)
  const batch = built.makeApiClient(BatchV1Api)
  const q = { limit: WORKLOAD_LIST_CAP }
  const lists: [WorkloadKind, ListFn, (o: any) => PodSpecLike][] = [
    ['deployment', () => apps.listDeploymentForAllNamespaces(q), o => o?.spec?.template?.spec],
    ['statefulset', () => apps.listStatefulSetForAllNamespaces(q), o => o?.spec?.template?.spec],
    ['daemonset', () => apps.listDaemonSetForAllNamespaces(q), o => o?.spec?.template?.spec],
    ['cronjob', () => batch.listCronJobForAllNamespaces(q), o => o?.spec?.jobTemplate?.spec?.template?.spec],
    ['job', () => batch.listJobForAllNamespaces(q), o => (ownedByCronJob(o) ? undefined : o?.spec?.template?.spec)],
  ]
  try {
    const images: WorkloadImage[] = []
    let truncated = false
    // One kind after the other: five small lists, never five at once.
    for (const [kind, list, spec] of lists) {
      const res = await withDeadline(list(), PER_CALL_TIMEOUT_MS)
      if (res?.metadata?._continue) truncated = true
      for (const obj of res?.items ?? []) images.push(...imagesOf(kind, obj, spec(obj)))
    }
    return { ok: true, value: { images, truncated } }
  } catch (err) {
    return { ok: false, errorCode: classifyK8sError(err) }
  }
}

export interface PullSecretSpec {
  namespace: string
  name: string
  /** The .dockerconfigjson content. */
  dockerConfigJson: string
  registryName: string
  registryId?: string
  /** Service account to add the secret to, in the same namespace. */
  serviceAccount?: string
}

export interface PullSecretResult {
  created: boolean
  serviceAccountUpdated: boolean
}

function isNotFound(err: unknown): boolean {
  return classifyK8sError(err) === 'not_found'
}

/** Creates the secret, or replaces it when ProxCenter wrote it: `conflict` for anyone else's. */
async function writeSecret(core: CoreV1Api, body: any): Promise<{ created: boolean } | 'conflict'> {
  const { name, namespace } = body.metadata
  let existing: any = null
  try {
    existing = await withDeadline(core.readNamespacedSecret({ name, namespace }), PER_CALL_TIMEOUT_MS)
  } catch (err) {
    if (!isNotFound(err)) throw err
  }
  if (!existing) {
    await withDeadline(core.createNamespacedSecret({ namespace, body }), PER_CALL_TIMEOUT_MS)
    return { created: true }
  }
  if (existing.metadata?.labels?.[MANAGED_BY_LABEL] !== MANAGED_BY) return 'conflict'
  const replaced = { ...body, metadata: { ...body.metadata, resourceVersion: existing.metadata?.resourceVersion } }
  await withDeadline(core.replaceNamespacedSecret({ name, namespace, body: replaced }), PER_CALL_TIMEOUT_MS)
  return { created: false }
}

/** Adds the secret to the service account's imagePullSecrets when missing; true when it did. */
async function addToServiceAccount(core: CoreV1Api, sa: any, account: string, namespace: string, name: string): Promise<boolean> {
  const current: { name?: string }[] = sa?.imagePullSecrets ?? []
  if (current.some(s => s?.name === name)) return false
  // A JSON patch appends without rewriting the secrets already listed.
  const patch = current.length
    ? [{ op: 'add', path: '/imagePullSecrets/-', value: { name } }]
    : [{ op: 'add', path: '/imagePullSecrets', value: [{ name }] }]
  await withDeadline(
    core.patchNamespacedServiceAccount({ name: account, namespace, body: patch }, setHeaderOptions('Content-Type', PatchStrategy.JsonPatch)),
    PER_CALL_TIMEOUT_MS,
  )
  return true
}

/**
 * Creates the image pull secret, or replaces it when ProxCenter wrote it; a
 * secret of that name ProxCenter did not write is a conflict. Then adds it to
 * the service account's imagePullSecrets when asked and missing.
 */
export async function applyPullSecret(input: BuildKubeClientInput, spec: PullSecretSpec): Promise<OpResult<PullSecretResult>> {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return { ok: false, errorCode: 'config' }
  const core = built.makeApiClient(CoreV1Api)
  const { namespace, name } = spec
  const body = {
    apiVersion: 'v1',
    kind: 'Secret',
    type: DOCKER_CONFIG_TYPE,
    metadata: {
      name,
      namespace,
      labels: { [MANAGED_BY_LABEL]: MANAGED_BY },
      annotations: { [REGISTRY_ANNOTATION]: spec.registryName, ...(spec.registryId ? { [REGISTRY_ID_ANNOTATION]: spec.registryId } : {}) },
    },
    data: { '.dockerconfigjson': Buffer.from(spec.dockerConfigJson, 'utf8').toString('base64') },
  }
  try {
    // The service account first: a missing one fails before anything is written.
    const sa = spec.serviceAccount
      ? await withDeadline(core.readNamespacedServiceAccount({ name: spec.serviceAccount, namespace }), PER_CALL_TIMEOUT_MS)
      : null
    const written = await writeSecret(core, body)
    if (written === 'conflict') return { ok: false, errorCode: 'conflict' }
    const serviceAccountUpdated = spec.serviceAccount ? await addToServiceAccount(core, sa, spec.serviceAccount, namespace, name) : false
    return { ok: true, value: { created: written.created, serviceAccountUpdated } }
  } catch (err) {
    return { ok: false, errorCode: classifyK8sError(err) }
  }
}

/** A pull secret ProxCenter wrote, as read from the cluster. SERVER ONLY: it carries the secret's content. */
export interface ManagedPullSecret {
  namespace: string
  name: string
  registryName: string | null
  registryId: string | null
  createdAt: string | null
  /** The .dockerconfigjson in clear: compared on the server, never served. */
  dockerConfigJson: string
  /** The service accounts of its namespace that list it. */
  serviceAccounts: string[]
}

/**
 * The image pull secrets ProxCenter wrote in a cluster (its label), each with
 * the service accounts of its namespace that list it. Two lists, all
 * namespaces, each capped: `truncated` when either stops short.
 */
export async function listManagedPullSecrets(input: BuildKubeClientInput): Promise<OpResult<{ secrets: ManagedPullSecret[]; truncated: boolean }>> {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return { ok: false, errorCode: 'config' }
  const core = built.makeApiClient(CoreV1Api)
  try {
    const secrets: any = await withDeadline(core.listSecretForAllNamespaces({
      labelSelector: `${MANAGED_BY_LABEL}=${MANAGED_BY}`, fieldSelector: `type=${DOCKER_CONFIG_TYPE}`, limit: PULL_SECRET_LIST_CAP,
    }), PER_CALL_TIMEOUT_MS)
    if (!secrets?.items?.length) return { ok: true, value: { secrets: [], truncated: !!secrets?.metadata?._continue } }
    const accounts: any = await withDeadline(core.listServiceAccountForAllNamespaces({ limit: PULL_SECRET_LIST_CAP }), PER_CALL_TIMEOUT_MS)
    const listing = new Map<string, string[]>()
    for (const sa of accounts?.items ?? []) {
      for (const ref of sa?.imagePullSecrets ?? []) {
        const key = `${sa?.metadata?.namespace}/${ref?.name}`
        listing.set(key, [...(listing.get(key) ?? []), String(sa?.metadata?.name ?? '')])
      }
    }
    const out: ManagedPullSecret[] = []
    for (const sec of secrets.items) {
      const namespace = String(sec?.metadata?.namespace ?? '')
      const name = String(sec?.metadata?.name ?? '')
      const raw = sec?.data?.['.dockerconfigjson']
      if (!namespace || !name || typeof raw !== 'string') continue
      const annotations = sec?.metadata?.annotations ?? {}
      const created = sec?.metadata?.creationTimestamp
      out.push({
        namespace,
        name,
        registryName: annotations[REGISTRY_ANNOTATION] ?? null,
        registryId: annotations[REGISTRY_ID_ANNOTATION] ?? null,
        createdAt: created ? new Date(created).toISOString() : null,
        dockerConfigJson: Buffer.from(raw, 'base64').toString('utf8'),
        serviceAccounts: (listing.get(`${namespace}/${name}`) ?? []).sort(byCodeUnit),
      })
    }
    return { ok: true, value: { secrets: out, truncated: !!secrets?.metadata?._continue || !!accounts?.metadata?._continue } }
  } catch (err) {
    return { ok: false, errorCode: classifyK8sError(err) }
  }
}

/**
 * Removes an image pull secret ProxCenter wrote: first from the
 * imagePullSecrets of every service account of its namespace that lists it,
 * then the secret. A secret of that name ProxCenter did not write is a
 * conflict and nothing changes.
 */
export async function deletePullSecret(input: BuildKubeClientInput, namespace: string, name: string): Promise<OpResult<{ serviceAccounts: string[] }>> {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return { ok: false, errorCode: 'config' }
  const core = built.makeApiClient(CoreV1Api)
  try {
    const existing: any = await withDeadline(core.readNamespacedSecret({ name, namespace }), PER_CALL_TIMEOUT_MS)
    if (existing?.metadata?.labels?.[MANAGED_BY_LABEL] !== MANAGED_BY) return { ok: false, errorCode: 'conflict' }
    const accounts: any = await withDeadline(core.listNamespacedServiceAccount({ namespace, limit: PULL_SECRET_LIST_CAP }), PER_CALL_TIMEOUT_MS)
    const cleared: string[] = []
    for (const sa of accounts?.items ?? []) {
      const refs: { name?: string }[] = sa?.imagePullSecrets ?? []
      const at = refs.findIndex(r => r?.name === name)
      if (at < 0) continue
      // The test makes the removal fail rather than drop another entry if the list moved meanwhile.
      const patch = [{ op: 'test', path: `/imagePullSecrets/${at}/name`, value: name }, { op: 'remove', path: `/imagePullSecrets/${at}` }]
      const account = String(sa?.metadata?.name ?? '')
      await withDeadline(
        core.patchNamespacedServiceAccount({ name: account, namespace, body: patch }, setHeaderOptions('Content-Type', PatchStrategy.JsonPatch)),
        PER_CALL_TIMEOUT_MS,
      )
      cleared.push(account)
    }
    await withDeadline(core.deleteNamespacedSecret({ name, namespace }), PER_CALL_TIMEOUT_MS)
    return { ok: true, value: { serviceAccounts: cleared.sort(byCodeUnit) } }
  } catch (err) {
    return { ok: false, errorCode: classifyK8sError(err) }
  }
}
