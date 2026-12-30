import { isMap, isScalar, parseDocument } from 'yaml'
import { HELM_YAML, applyOverrides } from '@/lib/k8s/helm/overrides'
import { CSI_DRIVER } from '@/lib/k8s/infra/bricks'

// The chart sheet's pure helpers. Client code: the name rules of release.ts are
// repeated here because that module reads release secrets with node:zlib.

const RELEASE_NAME_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/
const NAMESPACE_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/

/** A Helm release name: a DNS subdomain of 53 characters at most. */
export function isReleaseNameInput(s: string): boolean {
  return s.length <= 53 && RELEASE_NAME_RE.test(s)
}

/** A Kubernetes namespace name: a DNS label. */
export function isNamespaceName(s: string): boolean {
  return s.length <= 63 && NAMESPACE_RE.test(s)
}

export interface YamlProblem { line: number; reason: string | null }

/**
 * Why the editor's text would be refused as values: a YAML error (its line and
 * the parser's first line of explanation) or a document that is not a mapping
 * (reason null). Empty and comment-only text are valid: no values.
 */
export function yamlProblem(text: string): YamlProblem | null {
  const doc = parseDocument(text, HELM_YAML)
  const err = doc.errors[0]
  if (err) {
    const line = err.linePos?.[0]?.line ?? 1
    const reason = err.message.split('\n')[0].replace(/ at line \d+, column \d+:?$/, '')
    return { line, reason }
  }
  // Empty or comment-only: no values. Anything else must be a mapping, as Helm reads values.
  const root = doc.contents
  if (root === null || isMap(root) || (isScalar(root) && root.value === null)) return null
  return { line: 1, reason: null }
}

/** What the infra route tells of the cluster's storage and LoadBalancer addresses. */
export interface InfraFacts {
  metallb: string
  defaultClass: string | null
  defaultProvisioner?: string | null
  serviceLb?: boolean
  otherLb?: 'cilium' | 'kube-vip' | null
}

export type ProxmoxLine = { ok: boolean; key: string; values?: Record<string, string> }

/** The default StorageClass: served by the Proxmox CSI driver, by another provisioner, or none. */
export function storageLine(d: InfraFacts): ProxmoxLine {
  if (!d.defaultClass) return { ok: false, key: 'storageNone' }
  if (d.defaultProvisioner === CSI_DRIVER) return { ok: true, key: 'storageOk', values: { class: d.defaultClass } }
  return { ok: false, key: 'storageForeign', values: { class: d.defaultClass } }
}

const OTHER_LB_NAMES: Record<'cilium' | 'kube-vip', string> = { cilium: 'Cilium', 'kube-vip': 'kube-vip' }

/** Who gives a LoadBalancer service its address: MetalLB, k3s's ServiceLB, another balancer, or nobody. */
export function addressLine(d: InfraFacts): ProxmoxLine {
  if (d.metallb !== 'absent') return { ok: true, key: 'lbOk' }
  if (d.serviceLb) return { ok: true, key: 'lbServiceLb' }
  if (d.otherLb) return { ok: true, key: 'lbOther', values: { lb: OTHER_LB_NAMES[d.otherLb] ?? d.otherLb } }
  return { ok: false, key: 'lbNone' }
}

/** Refusals of a user writing as itself (relay/actAs): the cluster does not allow it, or its role there reads only. */
const ACTING_AS_ERRORS = new Set(['impersonation_off', 'member_read_only', 'bindings_failed', 'too_many_namespaces'])

const WRITE_ERRORS = new Set([
  'release_exists', 'release_busy', 'helm_busy', 'managed_by_infra', 'digest_mismatch', 'mask_misplaced',
  'source_not_supported', 'chart_too_large', 'not_installable', 'invalid_values', 'catalog_unreachable', 'catalog_rate_limited', 'chart_mismatch',
  'cluster_unreachable', ...ACTING_AS_ERRORS,
])

/** Whether a refusal is one of a user writing as itself: it has a message of its own, nothing to add. */
export const isActingAsError = (code: unknown): code is string => typeof code === 'string' && ACTING_AS_ERRORS.has(code)

/** The refusal code of a refused read or start of the chart, 'generic' when unknown. */
export function writeErrorKey(code: string | null | undefined): string {
  return WRITE_ERRORS.has(code ?? '') ? (code as string) : 'generic'
}

/**
 * The message of a refusal code (writeErrorKey), under kubernetes.helm. A
 * cluster that could not be read says what the Helm view says for it.
 */
export function writeErrorMessageKey(key: string): string {
  return key === 'cluster_unreachable' ? 'error.unreachable' : `chart.error.${key}`
}

/** Helm's failure says the namespace's Pod Security admission refused a pod. */
export function podSecurityRefusal(message: string | null | undefined): boolean {
  return /violates PodSecurity|forbidden: violates/i.test(message ?? '')
}

/** The user's values of a release (masked), as a mapping; anything else is none. */
export function overridesOf(yamlText: string): Record<string, unknown> {
  try {
    const doc = parseDocument(yamlText, HELM_YAML)
    if (doc.errors.length) return {}
    const js: unknown = doc.toJS()
    return js && typeof js === 'object' && !Array.isArray(js) ? (js as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/** The editor's first text for a version: its values.yaml, with the release's own values on an upgrade. */
export function startingValues(defaults: string, overridesYaml: string | undefined): string {
  if (overridesYaml === undefined) return defaults
  return applyOverrides(defaults, overridesOf(overridesYaml))
}

export function helmBase(clusterId: string): string {
  return `/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/helm`
}
