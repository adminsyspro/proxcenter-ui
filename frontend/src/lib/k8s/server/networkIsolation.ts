// Writing and reading the inbound network policies of namespaces: a project's
// isolation, kept in step as its namespaces change, the common rules of the
// Network tab, and what the tab reads. Only policies ProxCenter labels as its
// own are replaced or removed: one of the same name written by someone else
// is left as it is and reported. No polling: called on a change, or when the
// tab opens.

import { ApisApi, AppsV1Api, CoreV1Api, CustomObjectsApi, NetworkingV1Api } from '@kubernetes/client-node'
import { classifyK8sError } from './errors'
import { buildKubeClient, type BuildKubeClientInput } from './client'
import { groupVersions } from './discovery'
import { clearPolicyCache, getWorkloads, POLICY_LIST_CAP, type WorkloadInfo } from './networkPolicies'
import { clearTrafficCache } from './traffic'
import { toClientBody } from './trafficPolicy'
import { perNamespace } from '../projects/scopedList'
import { projectNamespaceNames } from '../projects/repository'
import { isolatingPolicies, MANAGED_BY, POLICY_LABEL, type IsolatingPolicy } from '../traffic/policies'
import { ISOLATION_POLICY_NAME, isolationPolicy, isolationSources } from '../network/isolation'
import { SAME_PROJECT_POLICY_NAME, presetPolicy } from '../network/presets'
import { detectSystem, systemNamespaces, type SystemSources } from '../network/system'
import type { K8sErrorCode } from '../types'

const PER_CALL_TIMEOUT_MS = 10_000
const CILIUM_GROUP = 'cilium.io'

export type WriteError = K8sErrorCode | 'foreign_policy'

function withDeadline<T>(p: Promise<T>, ms = PER_CALL_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`k8s call exceeded ${ms}ms deadline`)), ms)
    void p.then(
      (v) => { clearTimeout(timer); resolve(v) },
      (e) => { clearTimeout(timer); reject(e) },
    )
  })
}

const items = (list: any): any[] => (Array.isArray(list?.items) ? list.items : [])
const ours = (item: any) => item?.metadata?.labels?.[POLICY_LABEL] === MANAGED_BY

function networking(input: BuildKubeClientInput): NetworkingV1Api | null {
  const built = buildKubeClient(input)
  return built.ok && built.makeApiClient ? built.makeApiClient(NetworkingV1Api) : null
}

/** The traffic view reads the policies again at once. */
function forget(): void {
  clearPolicyCache()
  clearTrafficCache()
}

/** Creates a policy, or replaces the one ProxCenter wrote under that name; never one written by someone else. */
export async function writeManagedPolicy(api: NetworkingV1Api, policy: Record<string, any>): Promise<{ ok: true; replaced: boolean } | { ok: false; errorCode: WriteError }> {
  const { name, namespace } = policy.metadata
  const body = toClientBody(policy)
  try {
    await withDeadline(api.createNamespacedNetworkPolicy({ namespace, body }))
    return { ok: true, replaced: false }
  } catch (e) {
    if (classifyK8sError(e) !== 'conflict') return { ok: false, errorCode: classifyK8sError(e) }
  }
  try {
    const existing: any = await withDeadline(api.readNamespacedNetworkPolicy({ name, namespace }))
    if (!ours(existing)) return { ok: false, errorCode: 'foreign_policy' }
    const replacement = { ...body, metadata: { ...body.metadata, resourceVersion: existing.metadata.resourceVersion } }
    await withDeadline(api.replaceNamespacedNetworkPolicy({ name, namespace, body: replacement }))
    return { ok: true, replaced: true }
  } catch (e) {
    return { ok: false, errorCode: classifyK8sError(e) }
  }
}

/** Removes a policy ProxCenter wrote (absent: done); that very object only, read first. */
export async function removeManagedPolicyIn(api: NetworkingV1Api, namespace: string, name: string): Promise<{ ok: true; removed: boolean } | { ok: false; errorCode: WriteError }> {
  try {
    const existing: any = await withDeadline(api.readNamespacedNetworkPolicy({ name, namespace }))
    if (!ours(existing) || existing?.metadata?.name !== name) return { ok: false, errorCode: 'foreign_policy' }
    const preconditions = { uid: existing.metadata.uid, resourceVersion: existing.metadata.resourceVersion }
    await withDeadline(api.deleteNamespacedNetworkPolicy({ name, namespace, body: { preconditions } }))
    return { ok: true, removed: true }
  } catch (e) {
    const code = classifyK8sError(e)
    return code === 'not_found' ? { ok: true, removed: false } : { ok: false, errorCode: code }
  }
}

/** The cluster's ingress controllers and monitoring namespaces outside its projects (from the workloads, kept a minute). */
export async function readSystemSources(input: BuildKubeClientInput): Promise<SystemSources> {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return { ingress: [], monitoring: [] }
  const [workloads, projects] = await Promise.all([getWorkloads(input, built.makeApiClient(AppsV1Api)), projectNamespaceNames(input.clusterId)])
  return detectSystem(workloads, projects)
}

/** The cluster cannot be reached: the namespaces left would each wait out their deadline for nothing. */
const UNREACHABLE: ReadonlySet<string> = new Set(['unreachable', 'auth_failed', 'config'])

export interface ProjectNetwork { name: string; namespaces: string[]; networkIsolation: boolean }

/** A namespace the cluster did not take a change in, and why. */
export interface NetworkError { namespace: string; error: WriteError }

/**
 * Brings a project's namespaces in step with its isolation: each holds the
 * isolation policy (listing the project's namespaces of now) when it is on,
 * none when it is off. With `membershipChanged`, the "same project" rule the
 * Network tab wrote is rewritten too; the namespaces in `removed` (taken out
 * of the project) lose both. The namespaces the cluster refused, in `errors`.
 */
export async function syncProjectNetwork(
  input: BuildKubeClientInput,
  project: ProjectNetwork,
  opts: { membershipChanged?: boolean; removed?: string[] } = {},
): Promise<{ errors: NetworkError[] }> {
  const api = networking(input)
  const all = [...project.namespaces, ...(opts.removed ?? [])]
  if (!api) return { errors: all.map(namespace => ({ namespace, error: 'config' as const })) }
  const sources = project.networkIsolation ? isolationSources(project.namespaces, systemNamespaces(await readSystemSources(input))) : []
  let down: WriteError | null = null
  const results = await perNamespace(all, async (namespace): Promise<NetworkError | null> => {
    if (down) return { namespace, error: down }
    const r = await syncNamespace(api, namespace, project, sources, opts)
    if (r && UNREACHABLE.has(r.error)) down = r.error
    return r
  })
  forget()
  return { errors: results.filter((r): r is NetworkError => r !== null) }
}

/** One namespace of a project brought in step (see syncProjectNetwork). */
async function syncNamespace(api: NetworkingV1Api, namespace: string, project: ProjectNetwork, sources: string[], opts: { membershipChanged?: boolean }): Promise<NetworkError | null> {
  const leaving = !project.namespaces.includes(namespace)
  const isolation = project.networkIsolation && !leaving
    ? await writeManagedPolicy(api, isolationPolicy(namespace, project.name, sources))
    : await removeManagedPolicyIn(api, namespace, ISOLATION_POLICY_NAME)
  if (isolation.ok === false) return { namespace, error: isolation.errorCode }
  if (leaving) {
    const r = await removeManagedPolicyIn(api, namespace, SAME_PROJECT_POLICY_NAME)
    return r.ok === false && r.errorCode !== 'foreign_policy' ? { namespace, error: r.errorCode } : null
  }
  if (opts.membershipChanged) return rewriteSameProject(api, namespace, project.namespaces)
  return null
}

/** Rewrites the "same project" rule of a namespace, when ProxCenter wrote one there. */
async function rewriteSameProject(api: NetworkingV1Api, namespace: string, projectNamespaces: string[]): Promise<NetworkError | null> {
  try {
    const existing: any = await withDeadline(api.readNamespacedNetworkPolicy({ name: SAME_PROJECT_POLICY_NAME, namespace }))
    if (!ours(existing)) return null
  } catch (e) {
    const code = classifyK8sError(e)
    return code === 'not_found' ? null : { namespace, error: code }
  }
  const built = presetPolicy({ namespace, preset: 'same-project' }, { projectNamespaces })
  if (built.ok === false) return null
  const r = await writeManagedPolicy(api, built.policy)
  return r.ok === false ? { namespace, error: r.errorCode } : null
}

/** What the Network tab reads from the cluster: namespaces with their labels, every inbound policy, the workloads. */
export interface ClusterNetwork {
  namespaces: { name: string; labels: Record<string, string> }[]
  /** The policies as the API holds them (NetworkPolicies and Cilium's), for their origin and the isolation's drift. */
  raw: { kind: IsolatingPolicy['kind']; item: any }[]
  isolating: IsolatingPolicy[]
  workloads: Map<string, WorkloadInfo> | null
  system: SystemSources
  truncated: boolean
}

interface Clients { core: CoreV1Api; net: NetworkingV1Api; custom: CustomObjectsApi; apis: ApisApi; apps: AppsV1Api }

function clientsOf(input: BuildKubeClientInput): Clients | null {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return null
  const make = built.makeApiClient
  return { core: make(CoreV1Api), net: make(NetworkingV1Api), custom: make(CustomObjectsApi), apis: make(ApisApi), apps: make(AppsV1Api) }
}

const labelsOf = (item: any): Record<string, string> => Object.fromEntries(Object.entries(item?.metadata?.labels ?? {}).filter(([, v]) => typeof v === 'string')) as Record<string, string>

/**
 * The network of the cluster (`namespaces` null) or of these namespaces only
 * (a project member's: one read per namespace, never a cluster-wide list
 * filtered afterwards). Cilium's clusterwide policies are read for the whole
 * cluster only.
 */
export async function readClusterNetwork(input: BuildKubeClientInput, namespaces: string[] | null): Promise<{ ok: true; value: ClusterNetwork } | { ok: false; errorCode: K8sErrorCode }> {
  const c = clientsOf(input)
  if (!c) return { ok: false, errorCode: 'config' }
  try {
    const versions = await groupVersions(input, c.apis)
    const cilium = versions.get(CILIUM_GROUP)
    const ciliumIn = async (ns: string | null): Promise<any[]> => {
      if (!cilium) return []
      const plural = 'ciliumnetworkpolicies'
      const list = ns === null
        ? c.custom.listClusterCustomObject({ group: CILIUM_GROUP, version: cilium, plural, limit: POLICY_LIST_CAP })
        : c.custom.listNamespacedCustomObject({ group: CILIUM_GROUP, version: cilium, namespace: ns, plural, limit: POLICY_LIST_CAP })
      return items(await withDeadline(list))
    }
    let nsItems: any[]
    let policies: any[]
    let ciliumItems: any[]
    let clusterwide: any[] = []
    if (namespaces === null) {
      const [nsList, np, cnp, ccnp] = await Promise.all([
        withDeadline(c.core.listNamespace({ limit: POLICY_LIST_CAP })),
        withDeadline(c.net.listNetworkPolicyForAllNamespaces({ limit: POLICY_LIST_CAP })).then(items),
        ciliumIn(null),
        cilium ? withDeadline(c.custom.listClusterCustomObject({ group: CILIUM_GROUP, version: cilium, plural: 'ciliumclusterwidenetworkpolicies', limit: POLICY_LIST_CAP })).then(items) : Promise.resolve([]),
      ])
      nsItems = items(nsList)
      policies = np
      ciliumItems = cnp
      clusterwide = ccnp
    } else {
      const per = await perNamespace(namespaces, async ns => {
        const [n, np, cnp] = await Promise.all([
          withDeadline(c.core.readNamespace({ name: ns })).catch(e => (classifyK8sError(e) === 'not_found' ? null : Promise.reject(e))),
          withDeadline(c.net.listNamespacedNetworkPolicy({ namespace: ns, limit: POLICY_LIST_CAP })).then(items),
          ciliumIn(ns),
        ])
        return { n, np, cnp }
      })
      nsItems = per.map(p => p.n).filter(Boolean)
      policies = per.flatMap(p => p.np)
      ciliumItems = per.flatMap(p => p.cnp)
    }
    const [workloads, projects] = await Promise.all([getWorkloads(input, c.apps), projectNamespaceNames(input.clusterId)])
    const scoped = workloads && namespaces !== null ? new Map([...workloads].filter(([k]) => namespaces.includes(k.slice(0, k.indexOf('/'))))) : workloads
    const truncated = [nsItems, policies, ciliumItems, clusterwide].some(l => l.length >= POLICY_LIST_CAP)
    return {
      ok: true,
      value: {
        namespaces: nsItems
          .map(n => ({ name: String(n?.metadata?.name ?? ''), labels: labelsOf(n) }))
          .filter(n => n.name)
          .sort((a, b) => a.name.localeCompare(b.name)),
        raw: [
          ...policies.map(item => ({ kind: 'NetworkPolicy' as const, item })),
          ...ciliumItems.map(item => ({ kind: 'CiliumNetworkPolicy' as const, item })),
          ...clusterwide.map(item => ({ kind: 'CiliumClusterwideNetworkPolicy' as const, item })),
        ],
        isolating: isolatingPolicies({ networkPolicies: policies, cilium: ciliumItems, ciliumClusterwide: clusterwide }),
        workloads: scoped,
        system: detectSystem(workloads, projects),
        truncated,
      },
    }
  } catch (e) {
    return { ok: false, errorCode: classifyK8sError(e) }
  }
}

/** Writes a rule of the Network tab. */
export async function writePresetPolicy(input: BuildKubeClientInput, policy: Record<string, any>): Promise<{ ok: true; replaced: boolean } | { ok: false; errorCode: WriteError }> {
  const api = networking(input)
  if (!api) return { ok: false, errorCode: 'config' }
  const r = await writeManagedPolicy(api, policy)
  if (r.ok) forget()
  return r
}

/** Removes a rule ProxCenter wrote; `not_found` when it is not there. */
export async function removePresetPolicy(input: BuildKubeClientInput, namespace: string, name: string): Promise<{ ok: true } | { ok: false; errorCode: WriteError }> {
  const api = networking(input)
  if (!api) return { ok: false, errorCode: 'config' }
  const r = await removeManagedPolicyIn(api, namespace, name)
  if (r.ok === false) return r
  forget()
  return r.removed ? { ok: true } : { ok: false, errorCode: 'not_found' }
}
