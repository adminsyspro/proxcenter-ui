// What ProxCenter reads and writes of Kyverno in a cluster: its own
// ValidatingPolicies (server-side applied, removed when a rule is turned
// off), the policies written by others (read only), the identity of
// ProxCenter's credential (its own writes are never held back), and the
// policy reports. Each call is bounded; the reports are kept a minute per
// cluster and scope, and read only when the Policies view asks.

import { AdmissionregistrationV1Api, ApiextensionsV1Api, AuthenticationV1Api, CustomObjectsApi, PatchStrategy, setHeaderOptions } from '@kubernetes/client-node'
import type { KubernetesNamespaceScope } from '@/lib/rbac'
import { buildKubeClient, type BuildKubeClientInput } from '@/lib/k8s/server/client'
import { classifyK8sError, type K8sErrorCode } from '@/lib/k8s/server/errors'
import { withDeadline } from '@/lib/k8s/server/integrations'
import { perNamespace } from '@/lib/k8s/projects/scopedList'
import { byCodeUnit } from '@/lib/codeUnitOrder'
import { MANAGED_BY, MANAGED_BY_LABEL, POLICY_GROUP, POLICY_PLURAL, RULE_LABEL, policyName, type RuleId, RULE_IDS } from './catalog'
import { REPORT_GROUP, REPORT_VERSION, violationsOf, type Violation } from './reports'

const FIELD_MANAGER = 'proxcenter'
const POLICY_VERSION = 'v1'
const LIST_CAP = 500
/** Reports read per list: one per resource a policy matched. */
export const REPORT_LIST_CAP = 2000
const REPORT_TTL_MS = 60_000
const CACHE_MAX = 100

type Result<T> = { ok: true; value: T; errorCode?: undefined } | { ok: false; errorCode: K8sErrorCode; value?: undefined }

function customOf(input: BuildKubeClientInput): CustomObjectsApi | null {
  const built = buildKubeClient(input)
  return built.ok && built.makeApiClient ? built.makeApiClient(CustomObjectsApi) : null
}

const fail = <T>(e: unknown): Result<T> => ({ ok: false, errorCode: classifyK8sError(e) })
const itemsOf = (list: any): any[] => (Array.isArray(list?.items) ? list.items : [])

/** The user ProxCenter's credential is in the cluster (SelfSubjectReview); null when it cannot be told. */
export async function proxcenterIdentity(input: BuildKubeClientInput): Promise<string | null> {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return null
  try {
    const r: any = await withDeadline(built.makeApiClient(AuthenticationV1Api).createSelfSubjectReview({ body: { apiVersion: 'authentication.k8s.io/v1', kind: 'SelfSubjectReview' } }))
    const name = r?.status?.userInfo?.username
    return typeof name === 'string' && name ? name : null
  } catch {
    return null
  }
}

export interface PolicyStatus {
  name: string
  /** Kyverno accepted the policy (it compiled and its webhook is in place). */
  ready: boolean | null
  message?: string
  actions: string[]
}

export interface PolicyListing {
  /** ProxCenter's, by rule. */
  ours: Partial<Record<RuleId, PolicyStatus>>
  /** Written by others: shown, never changed. */
  external: PolicyStatus[]
  truncated: boolean
}

function statusOf(p: any): PolicyStatus {
  const cs = p?.status?.conditionStatus
  const conditions: any[] = Array.isArray(cs?.conditions) ? cs.conditions : (Array.isArray(p?.status?.conditions) ? p.status.conditions : [])
  const notReady = conditions.find(c => c?.status === 'False')
  let ready: boolean | null = typeof cs?.ready === 'boolean' ? cs.ready : null
  if (ready === null && conditions.length) ready = !notReady
  return {
    name: String(p?.metadata?.name ?? ''),
    ready,
    ...(notReady?.message ? { message: String(notReady.message).slice(0, 500) } : {}),
    actions: Array.isArray(p?.spec?.validationActions) ? p.spec.validationActions.map(String) : [],
  }
}

/** The cluster's ValidatingPolicies, ProxCenter's apart. */
export async function listPolicies(input: BuildKubeClientInput): Promise<Result<PolicyListing>> {
  const custom = customOf(input)
  if (!custom) return { ok: false, errorCode: 'config' }
  try {
    const list: any = await withDeadline(custom.listClusterCustomObject({ group: POLICY_GROUP, version: POLICY_VERSION, plural: POLICY_PLURAL, limit: LIST_CAP }))
    const ours: PolicyListing['ours'] = {}
    const external: PolicyStatus[] = []
    for (const p of itemsOf(list)) {
      const labels = p?.metadata?.labels ?? {}
      const rule = labels[RULE_LABEL]
      if (labels[MANAGED_BY_LABEL] === MANAGED_BY && RULE_IDS.includes(rule) && p?.metadata?.name === policyName(rule)) ours[rule as RuleId] = statusOf(p)
      else external.push(statusOf(p))
    }
    external.sort((a, b) => byCodeUnit(a.name, b.name))
    return { ok: true, value: { ours, external, truncated: !!list?.metadata?.continue } }
  } catch (e) {
    return fail(e)
  }
}

/**
 * Writes the wanted policies (server-side apply, ProxCenter's field manager)
 * and removes ProxCenter's policies of the rules turned off. Never touches a
 * policy it did not write.
 */
export async function syncPolicies(input: BuildKubeClientInput, wanted: { id: RuleId; policy: Record<string, unknown> }[]): Promise<Result<{ applied: RuleId[]; removed: RuleId[] }>> {
  const custom = customOf(input)
  if (!custom) return { ok: false, errorCode: 'config' }
  const listed = await listPolicies(input)
  if (listed.ok === false) return { ok: false, errorCode: listed.errorCode }
  try {
    for (const { policy } of wanted) {
      const name = String((policy.metadata as { name: string }).name)
      await withDeadline(custom.patchClusterCustomObject(
        { group: POLICY_GROUP, version: POLICY_VERSION, plural: POLICY_PLURAL, name, body: policy, fieldManager: FIELD_MANAGER, force: true },
        setHeaderOptions('Content-Type', PatchStrategy.ServerSideApply),
      ))
    }
    const keep = new Set(wanted.map(w => w.id))
    const removed = (Object.keys(listed.value.ours) as RuleId[]).filter(id => !keep.has(id))
    for (const id of removed) {
      await withDeadline(custom.deleteClusterCustomObject({ group: POLICY_GROUP, version: POLICY_VERSION, plural: POLICY_PLURAL, name: policyName(id) })).catch((e: unknown) => {
        if (classifyK8sError(e) !== 'not_found') throw e
      })
    }
    clearReportCache(input.clusterId)
    return { ok: true, value: { applied: wanted.map(w => w.id), removed } }
  } catch (e) {
    return fail(e)
  }
}

/** Removes every policy ProxCenter wrote, before Kyverno goes; none to remove when its kinds are gone already. */
export async function removeOurPolicies(input: BuildKubeClientInput): Promise<Result<RuleId[]>> {
  const r = await syncPolicies(input, [])
  if (r.ok) return { ok: true, value: r.value.removed }
  return r.errorCode === 'not_found' ? { ok: true, value: [] } : { ok: false, errorCode: r.errorCode }
}

// ---- Webhooks left behind ----

const WEBHOOK_SELECTOR = 'webhook.kyverno.io/managed-by=kyverno'
type WebhookKind = 'validatingwebhookconfigurations' | 'mutatingwebhookconfigurations'

/**
 * The webhook configurations Kyverno registered, once its chart is gone: the
 * chart's own clean-up removes them; any left would send every request to a
 * service that no longer answers. Removed here; the names of those that
 * could not be removed come back.
 */
export async function removeKyvernoWebhooks(input: BuildKubeClientInput): Promise<string[]> {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return ['unreachable']
  const adm = built.makeApiClient(AdmissionregistrationV1Api)
  const left: string[] = []
  const kinds: [WebhookKind, () => Promise<any>, (name: string) => Promise<unknown>][] = [
    ['validatingwebhookconfigurations', () => adm.listValidatingWebhookConfiguration({ labelSelector: WEBHOOK_SELECTOR, limit: LIST_CAP }), name => adm.deleteValidatingWebhookConfiguration({ name })],
    ['mutatingwebhookconfigurations', () => adm.listMutatingWebhookConfiguration({ labelSelector: WEBHOOK_SELECTOR, limit: LIST_CAP }), name => adm.deleteMutatingWebhookConfiguration({ name })],
  ]
  for (const [kind, list, del] of kinds) {
    let items: any[]
    try {
      items = itemsOf(await withDeadline(list()))
    } catch {
      left.push(kind)
      continue
    }
    for (const w of items) {
      const name = String(w?.metadata?.name ?? '')
      try {
        await withDeadline(del(name))
      } catch (e) {
        if (classifyK8sError(e) !== 'not_found') left.push(`${kind}/${name}`)
      }
    }
  }
  return left
}

const KYVERNO_INSTANCE = 'app.kubernetes.io/instance=kyverno'
const KYVERNO_GROUPS = /(^|\.)kyverno\.io$|^wgpolicyk8s\.io$/

/**
 * The kinds Kyverno's chart keeps when it goes (`helm.sh/resource-policy:
 * keep`, the legacy kyverno.io policies): removed when they hold nothing,
 * else left with the objects they hold, named. Deleting a kind deletes its
 * objects: a policy written by hand is never lost here.
 */
export async function removeKyvernoKinds(input: BuildKubeClientInput): Promise<string[]> {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return ['unreachable']
  const ext = built.makeApiClient(ApiextensionsV1Api)
  const custom = built.makeApiClient(CustomObjectsApi)
  let crds: any[]
  try {
    crds = itemsOf(await withDeadline(ext.listCustomResourceDefinition({ labelSelector: KYVERNO_INSTANCE, limit: LIST_CAP })))
  } catch {
    return ['customresourcedefinitions']
  }
  const left: string[] = []
  for (const crd of crds.filter(c => KYVERNO_GROUPS.test(String(c?.spec?.group ?? '')))) {
    const name = String(crd.metadata?.name ?? '')
    const version = (crd.spec?.versions ?? []).find((v: any) => v?.served)?.name
    try {
      const held = version ? itemsOf(await withDeadline(custom.listClusterCustomObject({ group: crd.spec.group, version, plural: crd.spec.names?.plural, limit: 1 }))) : []
      if (held.length) { left.push(`customresourcedefinitions/${name}`); continue }
      await withDeadline(ext.deleteCustomResourceDefinition({ name }))
    } catch (e) {
      if (classifyK8sError(e) !== 'not_found') left.push(`customresourcedefinitions/${name}`)
    }
  }
  return left
}

// ---- Reports ----

export interface ReportsView {
  violations: Violation[]
  /** A list was cut at its cap: there may be more. */
  truncated: boolean
  readAt: string
}

const reportCache = new Map<string, { value: ReportsView; expiresAt: number }>()

export function clearReportCache(clusterId?: string): void {
  if (!clusterId) return reportCache.clear()
  for (const k of reportCache.keys()) if (k.startsWith(`${clusterId}:`)) reportCache.delete(k)
}

const scopeKey = (scope: KubernetesNamespaceScope) => (scope.all ? 'all' : [...scope.namespaces].sort(byCodeUnit).join(','))

/**
 * The violations the policy reports hold: across the cluster (and its
 * cluster-scoped report) for whoever sees it whole, else the namespaces of
 * the scope, one list each. Kept a minute.
 */
export async function readViolations(input: BuildKubeClientInput, scope: KubernetesNamespaceScope, now = Date.now()): Promise<Result<ReportsView>> {
  const key = `${input.clusterId}:${input.credentialVersion}:${scopeKey(scope)}`
  const hit = reportCache.get(key)
  if (hit && hit.expiresAt > now) return { ok: true, value: hit.value }
  const custom = customOf(input)
  if (!custom) return { ok: false, errorCode: 'config' }
  const base = { group: REPORT_GROUP, version: REPORT_VERSION, limit: REPORT_LIST_CAP }
  try {
    let lists: any[]
    if (scope.all) {
      lists = await Promise.all([
        withDeadline(custom.listClusterCustomObject({ ...base, plural: 'policyreports' })),
        withDeadline(custom.listClusterCustomObject({ ...base, plural: 'clusterpolicyreports' })),
      ])
    } else {
      lists = await perNamespace([...scope.namespaces].sort(byCodeUnit), (namespace: string) => withDeadline(custom.listNamespacedCustomObject({ ...base, namespace, plural: 'policyreports' })))
    }
    const reports = lists.flatMap(itemsOf).filter(r => scope.all || scope.namespaces.has(String(r?.metadata?.namespace ?? '')))
    const value: ReportsView = { violations: violationsOf(reports), truncated: lists.some(l => !!l?.metadata?.continue), readAt: new Date(now).toISOString() }
    if (reportCache.size >= CACHE_MAX) reportCache.delete(reportCache.keys().next().value as string)
    reportCache.set(key, { value, expiresAt: now + REPORT_TTL_MS })
    return { ok: true, value }
  } catch (e) {
    // No report kinds yet (Kyverno absent or still starting): nothing to show.
    if (classifyK8sError(e) === 'not_found') return { ok: true, value: { violations: [], truncated: false, readAt: new Date(now).toISOString() } }
    return fail(e)
  }
}
