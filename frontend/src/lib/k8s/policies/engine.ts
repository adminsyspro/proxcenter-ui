// How ProxCenter installs Kyverno (orchestrator brick "kyverno", chart 3.10.0,
// Kyverno 1.20.0): the admission controller (1 or 3 replicas) and the reports
// controller, nothing else; every image from one registry when a mirror is
// given; the namespaces the webhooks never see. Pure.

export const KYVERNO_VERSION = 'v1.20.0'
export const KYVERNO_NAMESPACE = 'kyverno'
export const KYVERNO_RELEASE = 'kyverno'
/** Where the chart pulls from by default; a mirror replaces both. */
const DEFAULT_IMAGES = [
  'reg.kyverno.io/kyverno/kyverno',
  'reg.kyverno.io/kyverno/kyvernopre',
  'reg.kyverno.io/kyverno/reports-controller',
  'reg.kyverno.io/kyverno/kyverno-cli',
  'ghcr.io/kyverno/readiness-checker',
] as const

export type KyvernoReplicas = 1 | 3

export interface KyvernoOptions {
  replicas: KyvernoReplicas
  /** A registry (and path) holding a copy of the images: `harbor.example.com/kyverno-mirror`. */
  mirror?: string
  /** Namespaces Kyverno's webhooks never receive. */
  excluded: string[]
}

/** The namespaces the webhooks skip by default: Kubernetes' and ProxCenter's own, never `default` (rule 5 watches it). */
export function defaultExcluded(protectedNamespaces: readonly string[]): string[] {
  return [...new Set(['kube-system', KYVERNO_NAMESPACE, ...protectedNamespaces.filter(n => n !== 'default')])].sort((a, b) => a.localeCompare(b))
}

/** The images the install pulls, as a mirror must hold them (same paths under the mirror). */
export function kyvernoImages(mirror?: string): string[] {
  return DEFAULT_IMAGES.map(img => {
    const path = img.slice(img.indexOf('/') + 1)
    return `${mirror ? `${mirror}/${path}` : img}:${KYVERNO_VERSION}`
  })
}

/** The chart values. */
export function kyvernoValues(o: KyvernoOptions): Record<string, unknown> {
  const excluded = [...new Set(['kube-system', ...o.excluded])].sort((a, b) => a.localeCompare(b))
  return {
    ...(o.mirror ? { global: { image: { registry: o.mirror } } } : {}),
    // The chart would add write on Kyverno's namespaced policies and on the
    // policy reports to Kubernetes' `admin` role, which a project owner holds
    // in its namespaces: a mutating policy of its own would rewrite the quota
    // ProxCenter writes, and it could delete its reports. Reading them stays.
    rbac: { roles: { aggregate: { admin: false, view: true } } },
    admissionController: { replicas: o.replicas },
    // Generation, mutation of existing objects and cleanup policies are not used.
    backgroundController: { enabled: false },
    cleanupController: { enabled: false },
    // The rules match kubectl debug's subresource; the background scan checks it may read every
    // resource a rule names, or reports nothing for the rule: read access, nothing more.
    reportsController: { enabled: true, rbac: { clusterRole: { extraResources: [{ apiGroups: [''], resources: ['pods/ephemeralcontainers'] }] } } },
    config: {
      excludeKyvernoNamespace: true,
      webhooks: { namespaceSelector: { matchExpressions: [{ key: 'kubernetes.io/metadata.name', operator: 'NotIn', values: excluded }] } },
    },
  }
}
