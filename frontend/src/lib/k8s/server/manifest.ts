// The YAML of a resource as Kubernetes holds it, to edit it, and applying YAML
// to a cluster: one object replaced (an edit, refused when the object changed
// meanwhile) or documents applied server-side (an import). Each goes through a
// dry run first: the caller shows what would change, then applies. Same guarded
// client and per-call deadline as the other cluster operations.

import { KubernetesObjectApi, PatchStrategy, type KubernetesObject } from '@kubernetes/client-node'
import { parseAllDocuments, stringify } from 'yaml'
import type { K8sErrorCode } from './errors'
import { classifyK8sError } from './errors'
import { buildImpersonatingKubeClient, buildKubeClient, type BuildKubeClientInput, type ImpersonatedIdentity } from './client'
import { listCrds, parseCustomKind } from './customResources'
import { baselineBreach } from '../podSecurity/baseline'

const PER_CALL_TIMEOUT_MS = 10_000
/** The field manager Kubernetes records for what ProxCenter writes. */
export const FIELD_MANAGER = 'proxcenter'
/** Documents of one import, at most. */
export const MAX_DOCUMENTS = 50
/** Bytes of YAML read at most. */
export const MAX_YAML_BYTES = 1024 * 1024

type OpResult<T> = { ok: boolean; errorCode?: K8sErrorCode | ManifestError; message?: string; value?: T }
export type ManifestError =
  | 'invalid_yaml' | 'too_large' | 'too_many' | 'not_an_object' | 'not_one_object' | 'other_object'
  | 'out_of_project' | 'pod_security' | 'impersonation_off' | 'read_only_namespace' | 'service_type'

function withDeadline<T>(p: Promise<T>, ms = PER_CALL_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`k8s call exceeded ${ms}ms deadline`)), ms)
    void p.then(
      (v) => { clearTimeout(timer); resolve(v) },
      (e) => { clearTimeout(timer); reject(e) },
    )
  })
}

/** The API version and kind of each explorer kind. */
export const KIND_REFS: Record<string, { apiVersion: string; kind: string }> = {
  node: { apiVersion: 'v1', kind: 'Node' },
  namespace: { apiVersion: 'v1', kind: 'Namespace' },
  pod: { apiVersion: 'v1', kind: 'Pod' },
  deployment: { apiVersion: 'apps/v1', kind: 'Deployment' },
  statefulset: { apiVersion: 'apps/v1', kind: 'StatefulSet' },
  daemonset: { apiVersion: 'apps/v1', kind: 'DaemonSet' },
  replicaset: { apiVersion: 'apps/v1', kind: 'ReplicaSet' },
  job: { apiVersion: 'batch/v1', kind: 'Job' },
  cronjob: { apiVersion: 'batch/v1', kind: 'CronJob' },
  hpa: { apiVersion: 'autoscaling/v2', kind: 'HorizontalPodAutoscaler' },
  pdb: { apiVersion: 'policy/v1', kind: 'PodDisruptionBudget' },
  service: { apiVersion: 'v1', kind: 'Service' },
  ingress: { apiVersion: 'networking.k8s.io/v1', kind: 'Ingress' },
  networkpolicy: { apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy' },
  configmap: { apiVersion: 'v1', kind: 'ConfigMap' },
  secret: { apiVersion: 'v1', kind: 'Secret' },
  pvc: { apiVersion: 'v1', kind: 'PersistentVolumeClaim' },
  pv: { apiVersion: 'v1', kind: 'PersistentVolume' },
  storageclass: { apiVersion: 'storage.k8s.io/v1', kind: 'StorageClass' },
  serviceaccount: { apiVersion: 'v1', kind: 'ServiceAccount' },
  role: { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'Role' },
  clusterrole: { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole' },
  rolebinding: { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'RoleBinding' },
  clusterrolebinding: { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRoleBinding' },
  resourcequota: { apiVersion: 'v1', kind: 'ResourceQuota' },
  limitrange: { apiVersion: 'v1', kind: 'LimitRange' },
}

/** An explorer kind ("deployment", "cr:metallb.io/v1beta1/ipaddresspools") as API version and kind. */
export async function refOfKind(input: BuildKubeClientInput, kind: string): Promise<{ apiVersion: string; kind: string } | null> {
  if (KIND_REFS[kind]) return KIND_REFS[kind]
  const custom = parseCustomKind(kind)
  if (!custom) return null
  const crds = await listCrds(input)
  const crd = crds.value?.crds.find(c => c.group === custom.group && c.plural === custom.plural)
  return crd ? { apiVersion: `${custom.group}/${custom.version}`, kind: crd.kind } : null
}

/** Valid UTF-8 text with no control character but tabs and line breaks: shown as text. */
function readableText(bytes: Buffer): string | null {
  const text = bytes.toString('utf8')
  if (!Buffer.from(text, 'utf8').equals(bytes)) return null
  return /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text) ? null : text
}

/**
 * An object as one edits it: no status, no managed fields, no server-set
 * identity; resourceVersion stays, so an edit of an object changed meanwhile
 * is refused. A Secret's values read as text under stringData (those that are
 * text), Kubernetes encodes them back.
 */
export function editableObject(obj: any): any {
  const o = JSON.parse(JSON.stringify(obj ?? {}))
  delete o.status
  if (o.metadata) {
    for (const k of ['managedFields', 'uid', 'creationTimestamp', 'generation', 'selfLink']) delete o.metadata[k]
  }
  if (o.kind === 'Secret' && o.data && typeof o.data === 'object') {
    const stringData: Record<string, string> = {}
    const data: Record<string, string> = {}
    for (const [k, v] of Object.entries<string>(o.data)) {
      const text = readableText(Buffer.from(String(v ?? ''), 'base64'))
      if (text === null) data[k] = v
      else stringData[k] = text
    }
    o.stringData = { ...(o.stringData ?? {}), ...stringData }
    if (Object.keys(data).length) o.data = data
    else delete o.data
  }
  return o
}

const toYaml = (o: unknown) => stringify(o, { lineWidth: 0 })

/** The YAML of a resource to edit it, with its true values (a Secret's included). */
export async function readManifest(input: BuildKubeClientInput, kind: string, namespace: string | undefined, name: string): Promise<OpResult<{ yaml: string }>> {
  const ref = await refOfKind(input, kind)
  if (!ref) return { ok: false, errorCode: 'not_found' }
  const built = buildKubeClient(input)
  if (!built.ok || !built.kc) return { ok: false, errorCode: 'config' }
  try {
    const api = KubernetesObjectApi.makeApiClient(built.kc)
    const obj = await withDeadline(api.read({ ...ref, metadata: { name, ...(namespace ? { namespace } : {}) } }))
    return { ok: true, value: { yaml: toYaml(editableObject(obj)) } }
  } catch (err) {
    return { ok: false, errorCode: classifyK8sError(err) }
  }
}

/**
 * Whether a parsed YAML value is made of maps, lists and scalars only. An
 * explicit tag (`!!set`, `!!omap`, `!!binary`, `!!timestamp`) parses to a Set,
 * a Map, bytes or a Date: none is an array or a plain object, so a check that
 * reads `containers` or `externalIPs` as a list would see nothing there, while
 * the Kubernetes client still sends each as the list it stands for. Such YAML
 * is not applied. `seen` keeps the walk linear over aliased nodes.
 */
function plainData(v: unknown, seen = new WeakSet<object>()): boolean {
  if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return true
  if (typeof v !== 'object') return false
  if (seen.has(v)) return true
  seen.add(v)
  if (Array.isArray(v)) return v.every(x => plainData(x, seen))
  const proto = Object.getPrototypeOf(v)
  if (proto !== Object.prototype && proto !== null) return false
  return Object.values(v).every(x => plainData(x, seen))
}

/** The objects of a YAML text, each one with apiVersion, kind and a name. */
export function parseObjects(text: string): { ok: true; value: KubernetesObject[] } | { ok: false; error: ManifestError; message?: string } {
  if (Buffer.byteLength(text, 'utf8') > MAX_YAML_BYTES) return { ok: false, error: 'too_large' }
  const docs = parseAllDocuments(text)
  const objects: KubernetesObject[] = []
  for (const doc of Array.isArray(docs) ? docs : [docs]) {
    if (doc.errors.length) return { ok: false, error: 'invalid_yaml', message: doc.errors[0].message }
    const v = doc.toJS()
    if (v === null || v === undefined) continue
    if (!plainData(v)) return { ok: false, error: 'invalid_yaml', message: 'only maps, lists and plain values are applied (no !!set, !!omap, !!binary or !!timestamp tag)' }
    const items = v?.kind === 'List' && Array.isArray(v.items) ? v.items : [v]
    for (const o of items) {
      if (!o || typeof o !== 'object' || Array.isArray(o) || !o.apiVersion || !o.kind || !o.metadata?.name) return { ok: false, error: 'not_an_object' }
      objects.push(o)
    }
  }
  if (objects.length > MAX_DOCUMENTS) return { ok: false, error: 'too_many' }
  return { ok: true, value: objects }
}

export interface ApplyResult {
  apiVersion: string
  kind: string
  namespace?: string
  name: string
  /** What applying does or did: creates the object, changes it, or leaves it as it is. */
  action: 'create' | 'update' | 'unchanged' | 'failed'
  /** The YAML before and after, for the diff of a dry run. */
  before?: string
  after?: string
  error?: string
  message?: string
  /** Dry run: the object goes in a namespace this same YAML creates, so Kubernetes could not check it yet. */
  pendingNamespace?: boolean
}

/** Namespaces, then CRDs, then the rest, each group in the order written: what others need goes first. */
export function applyOrder(objects: KubernetesObject[]): KubernetesObject[] {
  const rank = (o: KubernetesObject) => (o.kind === 'Namespace' ? 0 : o.kind === 'CustomResourceDefinition' ? 1 : 2)
  return objects.map((o, i) => ({ o, i })).sort((a, b) => rank(a.o) - rank(b.o) || a.i - b.i).map(x => x.o)
}

/** The object compared before and after: what Kubernetes moves on every write left out. */
function comparableObject(obj: any): any {
  const o = editableObject(obj)
  if (o.metadata) delete o.metadata.resourceVersion
  return o
}

const SECRET_FIELDS = ['data', 'stringData'] as const
const secretValue = (o: any, key: string): string | undefined => {
  for (const field of SECRET_FIELDS) {
    const v = o?.[field]?.[key]
    if (v !== undefined) return `${field}:${String(v)}`
  }
  return undefined
}

/**
 * A Secret as a dry run may show it: its keys, never a value. A value that
 * differs from the one `was` holds under the same key is marked changed, so
 * the review still says what an apply would move. The dry run answers anyone
 * who may apply (API tokens too) and writes no audit row: it must not be a
 * way to read Secrets.
 */
function maskedSecret(o: any, was: any | null): any {
  const cp = { ...o }
  for (const field of SECRET_FIELDS) {
    if (!cp[field] || typeof cp[field] !== 'object') continue
    cp[field] = Object.fromEntries(Object.keys(cp[field]).map(key => {
      const before = was ? secretValue(was, key) : undefined
      return [key, before !== undefined && before !== secretValue(o, key) ? '[redacted, changed]' : '[redacted]']
    }))
  }
  return cp
}

/** The YAML of an object for the dry-run review. */
const reviewYaml = (o: any, was: any | null): string => toYaml(o?.kind === 'Secret' ? maskedSecret(o, was) : o)

const errText = (err: unknown) => {
  const body = (err as { body?: unknown })?.body
  const parsed = typeof body === 'string' ? (() => { try { return JSON.parse(body) } catch { return null } })() : body
  return String((parsed as { message?: string } | null)?.message ?? (err as Error)?.message ?? '').slice(0, 500)
}

// What a project member may apply. The apply is made as the member (see
// applyManifest), so Kubernetes holds it to its role; this list is ProxCenter's
// own limit on top, for what a cluster's RBAC may have opened wider: a
// HelmChart (k3s, RKE2) or a Flux Kustomization placed in the project's
// namespace is run by a controller that is cluster-admin. These are the kinds
// Kubernetes' own `edit` role writes, the role the member acts under: no RBAC,
// no quota or limit of the namespace, no custom kind.
const PROJECT_KINDS: ReadonlySet<string> = new Set([
  '/Pod', '/Service', '/ConfigMap', '/Secret', '/PersistentVolumeClaim', '/ServiceAccount',
  'apps/Deployment', 'apps/StatefulSet', 'apps/DaemonSet', 'apps/ReplicaSet',
  'batch/Job', 'batch/CronJob',
  'autoscaling/HorizontalPodAutoscaler', 'policy/PodDisruptionBudget',
  'networking.k8s.io/Ingress', 'networking.k8s.io/NetworkPolicy',
])

function projectMayWrite(o: KubernetesObject): boolean {
  const apiVersion = String(o.apiVersion ?? '')
  const group = apiVersion.includes('/') ? apiVersion.slice(0, apiVersion.indexOf('/')) : ''
  return PROJECT_KINDS.has(`${group}/${o.kind ?? ''}`)
}

const nameOf = (o: KubernetesObject) => `${o.kind ?? '?'}/${o.metadata?.name ?? '?'}`

/**
 * Why a member's objects are not applied, the message naming the first one
 * concerned; null when nothing stands in the way. Kubernetes checks the
 * member's role again on each write: these are ProxCenter's own limits, the
 * same whatever the cluster's RBAC says, and they refuse the whole YAML.
 */
async function memberRefusal(
  api: KubernetesObjectApi,
  objects: KubernetesObject[],
  member: MemberApply,
  opts: { mode: 'edit' | 'import'; namespace?: string },
): Promise<{ errorCode: ManifestError; message: string } | null> {
  const reach = new Set([...member.namespaces, ...(member.readOnly ?? [])])
  const outside = await outsideNamespaces(api, objects, reach, opts)
  if (outside) return { errorCode: 'out_of_project', message: outside }
  for (const o of objects) {
    const ns = o.metadata?.namespace ?? (opts.mode === 'import' ? opts.namespace : undefined)
    if (!ns || !member.namespaces.has(ns)) return { errorCode: 'read_only_namespace', message: nameOf(o) }
    // The namespace's Pod Security admission is the guard of record; this one
    // holds for a project namespace that lost its level outside ProxCenter.
    const breach = baselineBreach(o as Record<string, unknown>)
    if (breach) return { errorCode: 'pod_security', message: `${nameOf(o)}: ${breach}` }
    const exposure = serviceExposure(o)
    if (exposure && !member.exposures.has(exposure)) return { errorCode: 'service_type', message: `${nameOf(o)}: ${exposure}` }
    if (!member.exposures.has('NodePort')) {
      if (claimsExternalIPs(o)) return { errorCode: 'service_type', message: `${nameOf(o)}: externalIPs` }
      if (opensNodePorts(o)) return { errorCode: 'service_type', message: `${nameOf(o)}: LoadBalancer with node ports (allocateLoadBalancerNodePorts: false closes them)` }
    }
  }
  return null
}

/**
 * The first object (as "Kind/name") that is not a namespaced object of one of
 * `namespaces`, the namespace an import gives counting for those that have
 * none; null when every one is. An unknown kind is refused with it, and so is
 * a kind a project may not write (projectMayWrite).
 */
async function outsideNamespaces(
  api: KubernetesObjectApi,
  objects: KubernetesObject[],
  namespaces: ReadonlySet<string>,
  opts: { mode: 'edit' | 'import'; namespace?: string },
): Promise<string | null> {
  for (const o of objects) {
    // The kind first: nothing is asked of the cluster for one a project may not write.
    if (!projectMayWrite(o)) return nameOf(o)
    const res = await (api as any).resource(o.apiVersion, o.kind).catch(() => null)
    const ns = o.metadata?.namespace ?? (opts.mode === 'import' ? opts.namespace : undefined)
    if (!res?.namespaced || !ns || !namespaces.has(ns)) return nameOf(o)
  }
  return null
}

/** How a Service is reached from outside the cluster, by its type; null for one that is not. */
export type ServiceExposure = 'NodePort' | 'LoadBalancer'
export const SERVICE_EXPOSURES: readonly ServiceExposure[] = ['NodePort', 'LoadBalancer']

/** The exposure a Service asks for: a NodePort opens a port on every node, a LoadBalancer takes an address of the pool. */
export function serviceExposure(o: KubernetesObject): ServiceExposure | null {
  if (o.kind !== 'Service' || String(o.apiVersion ?? '') !== 'v1') return null
  const type = (o as { spec?: { type?: unknown } }).spec?.type
  return SERVICE_EXPOSURES.find(x => x === type) ?? null
}

/**
 * Whether a Service of any type claims addresses of its own (`externalIPs`):
 * every node then takes the traffic sent to them, as a NodePort does on the
 * nodes' own addresses. Held to the same permission as a NodePort.
 */
export function claimsExternalIPs(o: KubernetesObject): boolean {
  if (o.kind !== 'Service' || String(o.apiVersion ?? '') !== 'v1') return false
  const ips = (o as { spec?: { externalIPs?: unknown } }).spec?.externalIPs
  // Anything there that is not an empty list counts: what this cannot read, Kubernetes might.
  return ips !== undefined && ips !== null && !(Array.isArray(ips) && ips.length === 0)
}

/**
 * Whether a LoadBalancer Service also opens a port on every node: Kubernetes
 * allocates one for each of its ports unless the Service says
 * `allocateLoadBalancerNodePorts: false`, and a port may name its own. With
 * the NodePort exposure closed to members, a LoadBalancer must open none.
 */
export function opensNodePorts(o: KubernetesObject): boolean {
  if (serviceExposure(o) !== 'LoadBalancer') return false
  const spec = (o as { spec?: { allocateLoadBalancerNodePorts?: unknown; ports?: unknown; externalTrafficPolicy?: unknown; healthCheckNodePort?: unknown } }).spec ?? {}
  if (spec.allocateLoadBalancerNodePorts !== false) return true
  // With externalTrafficPolicy Local, Kubernetes opens a health check port on every node.
  if (spec.externalTrafficPolicy === 'Local' || (spec.healthCheckNodePort !== undefined && spec.healthCheckNodePort !== null && spec.healthCheckNodePort !== 0)) return true
  if (spec.ports === undefined || spec.ports === null) return false
  if (!Array.isArray(spec.ports)) return true
  return spec.ports.some(p => (p as { nodePort?: unknown } | null)?.nodePort !== undefined && (p as { nodePort?: unknown }).nodePort !== null)
}

/** What a project member's apply is held to, on top of what Kubernetes allows its role. */
export interface MemberApply {
  /** Who the apply is made as in the cluster: the member, never ProxCenter's credential. */
  as: ImpersonatedIdentity
  /** The namespaces of its projects where its role writes: every object must be a namespaced one of these. */
  namespaces: ReadonlySet<string>
  /** Namespaces of its projects where its role only reads: named in the refusal. */
  readOnly?: ReadonlySet<string>
  /** The Service exposures the cluster lets its project members create. */
  exposures: ReadonlySet<ServiceExposure>
}

/**
 * Applies YAML. "edit": one object, replaced as written, refused (conflict) when
 * it changed since it was read. "import": each document applied server-side,
 * taking over the fields another writer set,
 * created when it does not exist, the namespace given for namespaced objects
 * that have none. With dryRun, Kubernetes checks everything and changes nothing.
 * `member` (a project member's apply): made as the member in the cluster, dry
 * run included, so its own role decides; before that, every object must be a
 * namespaced one of `member.namespaces`, else nothing is applied
 * (`out_of_project` or `read_only_namespace`, the message naming it), no pod may
 * break the baseline Pod Security level (`pod_security`) and no Service may
 * ask for an exposure the cluster keeps from its members (`service_type`).
 */
export async function applyManifest(
  input: BuildKubeClientInput,
  text: string,
  opts: { mode: 'edit' | 'import'; dryRun: boolean; namespace?: string; expect?: { kind: string; namespace?: string; name: string }; member?: MemberApply },
): Promise<OpResult<{ results: ApplyResult[] }>> {
  const parsed = parseObjects(text)
  if ('error' in parsed) return { ok: false, errorCode: parsed.error, message: parsed.message }
  const objects = parsed.value
  if (opts.mode === 'edit') {
    if (objects.length !== 1) return { ok: false, errorCode: 'not_one_object' }
    const o = objects[0]
    const e = opts.expect
    if (e && (o.kind !== e.kind || o.metadata?.name !== e.name || (o.metadata?.namespace ?? undefined) !== (e.namespace ?? undefined))) return { ok: false, errorCode: 'other_object' }
  }
  const member = opts.member
  // A member's apply never goes out under ProxCenter's own credential: without
  // an identity to act as, there is no client to apply with.
  const built = member ? buildImpersonatingKubeClient(input, member.as) : buildKubeClient(input)
  if (!built.ok || !built.kc) return { ok: false, errorCode: member ? 'impersonation_off' : 'config' }
  const api = KubernetesObjectApi.makeApiClient(built.kc)
  if (member) {
    const refusal = await memberRefusal(api, objects, member, opts)
    if (refusal) return { ok: false, ...refusal }
  }
  const dry = opts.dryRun ? 'All' : undefined
  const results: ApplyResult[] = []
  // Namespaces this YAML creates: a dry run cannot create them, so what goes in them waits for the real apply.
  const created = new Set<string>()
  for (const o of opts.mode === 'import' ? applyOrder(objects) : objects) {
    const meta = o.metadata ?? {}
    if (opts.mode === 'import' && !meta.namespace && opts.namespace) {
      const res = await (api as any).resource(o.apiVersion, o.kind).catch(() => null)
      if (res?.namespaced) o.metadata = { ...meta, namespace: opts.namespace }
    }
    const base = { apiVersion: o.apiVersion!, kind: o.kind!, name: o.metadata!.name!, ...(o.metadata?.namespace ? { namespace: o.metadata.namespace } : {}) }
    const current = await withDeadline(api.read({ apiVersion: o.apiVersion!, kind: o.kind!, metadata: { name: base.name, ...(base.namespace ? { namespace: base.namespace } : {}) } })).catch(err => {
      if (classifyK8sError(err) === 'not_found') return null
      throw err
    }).catch(err => ({ __error: err }))
    if (current && (current as any).__error) {
      results.push({ ...base, action: 'failed', error: classifyK8sError((current as any).__error), message: errText((current as any).__error) })
      continue
    }
    try {
      const written = opts.mode === 'edit'
        ? await withDeadline(api.replace(o, undefined, dry, FIELD_MANAGER))
        // An import asks that the object read as written: fields another writer set are taken over (kubectl apply --server-side --force-conflicts).
        : await withDeadline(api.patch(o, undefined, dry, FIELD_MANAGER, true, PatchStrategy.ServerSideApply))
      const was = current ? comparableObject(current) : null
      const now = comparableObject(written)
      // Compared on the true values; the review below carries no Secret value.
      const action = !was ? 'create' : toYaml(was) === toYaml(now) ? 'unchanged' : 'update'
      if (o.kind === 'Namespace' && action === 'create') created.add(base.name)
      results.push({ ...base, action, ...(opts.dryRun ? { before: was ? reviewYaml(was, null) : '', after: reviewYaml(now, was) } : {}) })
    } catch (err) {
      if (opts.dryRun && base.namespace && created.has(base.namespace) && classifyK8sError(err) === 'not_found') {
        results.push({ ...base, action: 'create', pendingNamespace: true })
        continue
      }
      results.push({ ...base, action: 'failed', error: classifyK8sError(err), message: errText(err) })
    }
  }
  return { ok: true, value: { results } }
}
