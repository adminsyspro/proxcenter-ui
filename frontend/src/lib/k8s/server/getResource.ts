/**
 * Server-only. Assembles the full ResourceDetail for a single K8s object.
 * Fetches via the appropriate API client, builds base + sections (Task 2),
 * and attaches sanitized YAML (Task 3).
 */
import {
  CoreV1Api,
  AppsV1Api,
  BatchV1Api,
  NetworkingV1Api,
  RbacAuthorizationV1Api,
} from '@kubernetes/client-node'
import type { ResourceDetail, K8sResourceKind } from '../types'
import type { K8sErrorCode } from './errors'
import { classifyK8sError } from './errors'
import { buildKubeClient, type BuildKubeClientInput } from './client'
import { buildDetailBase, tableSection } from './detail'
import { MORE_KIND_FETCH } from './moreKinds'
import { relatedPods } from './relatedPods'
import { sanitizeToYaml } from './sanitize'
import { quotaBars, limitRows, LIMIT_COLUMNS } from './accessDetail'
import { validObjectRef } from '../objectRef'

// ── per-kind fetch dispatch ────────────────────────────────────────────────
//
// C1-C3 LESSON: all ObjectParamAPI get methods return the object directly
// (no .body wrapper). Verified against:
//   ObjectParamAPI.d.ts - readNamespacedPod  -> Promise<V1Pod>
//                       - readNode           -> Promise<V1Node>
//                       - readNamespace      -> Promise<V1Namespace>
//                       - readNamespacedDeployment -> Promise<V1Deployment>
//                       - readNamespacedStatefulSet -> Promise<V1StatefulSet>
//                       - readNamespacedDaemonSet   -> Promise<V1DaemonSet>
//                       - readNamespacedJob         -> Promise<V1Job>
//                       - readNamespacedCronJob     -> Promise<V1CronJob>
//                       - readNamespacedService     -> Promise<V1Service>
//                       - readNamespacedIngress     -> Promise<V1Ingress>
//                       - readNamespacedConfigMap   -> Promise<V1ConfigMap>
//                       - readNamespacedPersistentVolumeClaim -> Promise<V1PersistentVolumeClaim>
//                       - readPersistentVolume      -> Promise<V1PersistentVolume>

type FetchFn = (
  makeApiClient: <T>(cls: new (...a: any[]) => T) => T,
  namespace: string | undefined,
  name: string,
) => Promise<any>

const KIND_FETCH: Partial<Record<K8sResourceKind, FetchFn>> = {
  pod: (make, ns, name) =>
    make(CoreV1Api).readNamespacedPod({ name, namespace: ns! }),

  node: (make, _ns, name) =>
    make(CoreV1Api).readNode({ name }),

  namespace: (make, _ns, name) =>
    make(CoreV1Api).readNamespace({ name }),

  deployment: (make, ns, name) =>
    make(AppsV1Api).readNamespacedDeployment({ name, namespace: ns! }),

  statefulset: (make, ns, name) =>
    make(AppsV1Api).readNamespacedStatefulSet({ name, namespace: ns! }),

  daemonset: (make, ns, name) =>
    make(AppsV1Api).readNamespacedDaemonSet({ name, namespace: ns! }),

  job: (make, ns, name) =>
    make(BatchV1Api).readNamespacedJob({ name, namespace: ns! }),

  cronjob: (make, ns, name) =>
    make(BatchV1Api).readNamespacedCronJob({ name, namespace: ns! }),

  service: (make, ns, name) =>
    make(CoreV1Api).readNamespacedService({ name, namespace: ns! }),

  ingress: (make, ns, name) =>
    make(NetworkingV1Api).readNamespacedIngress({ name, namespace: ns! }),

  configmap: (make, ns, name) =>
    make(CoreV1Api).readNamespacedConfigMap({ name, namespace: ns! }),

  pvc: (make, ns, name) =>
    make(CoreV1Api).readNamespacedPersistentVolumeClaim({ name, namespace: ns! }),

  pv: (make, _ns, name) =>
    make(CoreV1Api).readPersistentVolume({ name }),

  event: (make, ns, name) =>
    make(CoreV1Api).readNamespacedEvent({ name, namespace: ns! }),

  serviceaccount: (make, ns, name) =>
    make(CoreV1Api).readNamespacedServiceAccount({ name, namespace: ns! }),

  role: (make, ns, name) =>
    make(RbacAuthorizationV1Api).readNamespacedRole({ name, namespace: ns! }),

  clusterrole: (make, _ns, name) =>
    make(RbacAuthorizationV1Api).readClusterRole({ name }),

  rolebinding: (make, ns, name) =>
    make(RbacAuthorizationV1Api).readNamespacedRoleBinding({ name, namespace: ns! }),

  clusterrolebinding: (make, _ns, name) =>
    make(RbacAuthorizationV1Api).readClusterRoleBinding({ name }),

  resourcequota: (make, ns, name) =>
    make(CoreV1Api).readNamespacedResourceQuota({ name, namespace: ns! }),

  limitrange: (make, ns, name) =>
    make(CoreV1Api).readNamespacedLimitRange({ name, namespace: ns! }),

  ...MORE_KIND_FETCH,
}

/**
 * The quotas and LimitRanges of a namespace, read when its drawer opens (two
 * lists). A refused or failed read leaves its section out.
 */
async function addNamespacePolicies(core: CoreV1Api, namespace: string, detail: ResourceDetail): Promise<void> {
  const [quotas, limits] = await Promise.all([
    core.listNamespacedResourceQuota({ namespace }).then(r => r.items, () => null),
    core.listNamespacedLimitRange({ namespace }).then(r => r.items, () => null),
  ])
  const sections = detail.sections ?? []
  const bars = (quotas ?? []).flatMap((q: any) => quotaBars(q, String(q?.metadata?.name ?? '')))
  if (bars.length) sections.push({ title: 'quota', bars })
  const limitSection = tableSection('limits', LIMIT_COLUMNS, (limits ?? []).flatMap((l: any) => limitRows(l)))
  if (limitSection) sections.push(limitSection)
  if (sections.length) detail.sections = sections
}

/** Kinds whose drawer lists their pods. */
const WITH_PODS = new Set<K8sResourceKind>(['deployment', 'statefulset', 'daemonset', 'job'])

// ── public API ─────────────────────────────────────────────────────────────

export async function getResourceDetail(
  input: BuildKubeClientInput,
  kind: K8sResourceKind,
  namespace: string | undefined,
  name: string,
): Promise<{ ok: boolean; errorCode?: K8sErrorCode; value?: ResourceDetail }> {
  const fetchFn = KIND_FETCH[kind]
  if (!fetchFn || !validObjectRef(namespace, name)) return { ok: false, errorCode: 'not_found' }

  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return { ok: false, errorCode: 'config' }

  let obj: any
  try {
    obj = await fetchFn(built.makeApiClient, namespace, name)
  } catch (err) {
    return { ok: false, errorCode: classifyK8sError(err) }
  }

  const detail = buildDetailBase(kind, obj)
  // The YAML sanitizer goes by the object's kind: a Secret read without one is still masked.
  if (kind === 'secret' && obj && !obj.kind) obj.kind = 'Secret'
  detail.yaml = sanitizeToYaml(obj)
  if (kind === 'namespace') await addNamespacePolicies(built.makeApiClient(CoreV1Api), name, detail)
  if (WITH_PODS.has(kind) && namespace) {
    const related = await relatedPods(built.makeApiClient(CoreV1Api), { kind, name, namespace }, obj?.spec?.selector)
    if (related) {
      detail.pods = related.pods
      if (related.truncated) detail.podsTruncated = true
    }
  }

  return { ok: true, value: detail }
}
