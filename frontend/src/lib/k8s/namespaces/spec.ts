// What a namespace ProxCenter creates or edits may say: its name, labels and
// annotations, the Pod Security level its pods are held to, and a quota.
// Shared by the routes (which check) and the dialog (which tells early).

export const POD_SECURITY_LEVELS = ['privileged', 'baseline', 'restricted'] as const
export type PodSecurityLevel = (typeof POD_SECURITY_LEVELS)[number]

/** The Pod Security admission label the level is written in. */
export const POD_SECURITY_LABEL = 'pod-security.kubernetes.io/enforce'
/** The quota and the default requests ProxCenter writes; other quotas are only shown. */
export const QUOTA_NAME = 'proxcenter-quota'
export const DEFAULTS_NAME = 'proxcenter-defaults'
/** Default requests of a container that sets none: a quota on requests refuses such a pod otherwise. */
export const DEFAULT_REQUESTS = { cpu: '100m', memory: '128Mi' } as const

/** The label naming the ProxCenter project a namespace belongs to; ProxCenter writes it, never by hand. */
export const PROJECT_LABEL = 'proxcenter.io/project'

/**
 * Where ProxCenter keeps the ServiceAccounts of the personal kubectl accesses.
 * Whoever may edit that namespace may act as any of those accounts
 * (Kubernetes' `edit` role lets one impersonate a namespace's ServiceAccounts):
 * it is never created by hand, never put in a project, never deleted here.
 */
export const USER_ACCESS_NAMESPACE = 'proxcenter-users'

/**
 * Where ProxCenter installs Velero and its bricks (VELERO_NAMESPACE,
 * BRICK_NAMESPACE; a test keeps the names in step). Each holds a credential
 * (the S3 keys of the backup target, the Proxmox token of the CSI driver) or
 * the admission controller (Kyverno) and is made privileged by its
 * installer: a project that held one would read or stop them. Written here and not imported, this module being client-side too.
 */
const INSTALL_NAMESPACES = ['velero', 'csi-proxmox', 'metallb-system', 'kyverno'] as const

/** Kubernetes' own namespaces, and ProxCenter's: never created or deleted from ProxCenter, never in a project. */
export const PROTECTED_NAMESPACES = ['default', 'kube-system', 'kube-public', 'kube-node-lease', USER_ACCESS_NAMESPACE, ...INSTALL_NAMESPACES] as const
export const isProtectedNamespace = (name: string) => (PROTECTED_NAMESPACES as readonly string[]).includes(name)

export interface NamespaceQuota {
  /** CPU requests, in cores or millicores ("4", "500m"). */
  cpu: string | null
  /** Memory requests ("8Gi", "512Mi"). */
  memory: string | null
  pods: number | null
}

export interface NamespaceSettings {
  labels: Record<string, string>
  annotations: Record<string, string>
  podSecurity: PodSecurityLevel | null
  quota: NamespaceQuota | null
}

export interface NamespaceContents {
  pods: number
  podsRunning: number
  deployments: number
  statefulsets: number
  daemonsets: number
  services: number
  volumes: number
  /** A count reached its cap (500). */
  truncated: boolean
}

export interface NamespaceState {
  name: string
  phase: string
  labels: Record<string, string>
  annotations: Record<string, string>
  /** Kubernetes' own labels and annotations, shown and kept as they are. */
  reserved: Record<string, string>
  podSecurity: PodSecurityLevel | null
  /** The quota ProxCenter wrote, null without one. */
  quota: NamespaceQuota | null
  /** The other quotas of the namespace, shown in its drawer but not edited here. */
  otherQuotas: string[]
  contents: NamespaceContents | null
  helmReleases: string[]
  gitops: 'argocd' | 'flux' | null
  protected: boolean
  /** The ProxCenter brick installed in it (the GET route adds it). */
  brick?: string | null
}

export interface NamespaceCreate extends NamespaceSettings {
  name: string
}

export type SpecError = 'invalid_name' | 'invalid_labels' | 'invalid_annotations' | 'invalid_pod_security' | 'invalid_quota'
type Parsed<T> = { ok: true; value: T } | { ok: false; error: SpecError }

const DNS_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/
const DNS_SUBDOMAIN = /^(?=.{1,253}$)[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/
const KEY_NAME = /^[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/
const LABEL_VALUE = /^([A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?)?$/
const CPU = /^(\d+(\.\d{1,3})?|\d+m)$/
const MEMORY = /^\d+(\.\d+)?(Ki|Mi|Gi|Ti|Pi|k|M|G|T|P)?$/
const MAX_ENTRIES = 64
const MAX_ANNOTATION = 4096
const MAX_PODS = 100_000

/** A namespace name: a DNS label, 63 characters at most. */
export const validNamespaceName = (name: unknown): name is string => typeof name === 'string' && DNS_LABEL.test(name)

/** A label or annotation key: an optional DNS subdomain prefix, then a name. */
export function validKey(key: string): boolean {
  const slash = key.lastIndexOf('/')
  const prefix = slash >= 0 ? key.slice(0, slash) : null
  const name = slash >= 0 ? key.slice(slash + 1) : key
  return KEY_NAME.test(name) && (prefix === null || DNS_SUBDOMAIN.test(prefix))
}

/**
 * Keys Kubernetes and its tools write (kubernetes.io/metadata.name, the Pod
 * Security labels, kubectl's last applied configuration, Argo CD's and Flux's
 * tracking, ProxCenter's project label): shown, kept, never edited by hand,
 * which would detach the namespace from its tool or its project. The Pod
 * Security level has its own field.
 */
export function isReservedKey(key: string): boolean {
  if (key === PROJECT_LABEL) return true
  const slash = key.indexOf('/')
  if (slash < 0) return false
  const prefix = key.slice(0, slash)
  return /(^|\.)(kubernetes\.io|k8s\.io|argoproj\.io|fluxcd\.io)$/.test(prefix)
}

function readMap(raw: unknown, value: (v: string) => boolean): Record<string, string> | null {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) return null
  const entries = Object.entries(raw as Record<string, unknown>)
  if (entries.length > MAX_ENTRIES) return null
  const out: Record<string, string> = {}
  for (const [k, v] of entries) {
    if (typeof v !== 'string' || !validKey(k) || isReservedKey(k) || !value(v)) return null
    out[k] = v
  }
  return out
}

export const validLabelValue = (v: string) => LABEL_VALUE.test(v)
export const MAX_ANNOTATION_LENGTH = MAX_ANNOTATION
export const MAX_QUOTA_PODS = MAX_PODS
export const validCpu = (v: string) => CPU.test(v) && v !== '0' && v !== '0m'
export const validMemory = (v: string) => MEMORY.test(v) && !/^0+(\.0+)?[A-Za-z]*$/.test(v)

/** A quota from a request body: null when none is asked, undefined when it is invalid. */
export function readQuota(raw: unknown): NamespaceQuota | null | undefined {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const q = raw as Record<string, unknown>
  const cpu = q.cpu === null || q.cpu === undefined || q.cpu === '' ? null : q.cpu
  const memory = q.memory === null || q.memory === undefined || q.memory === '' ? null : q.memory
  const pods = q.pods === null || q.pods === undefined || q.pods === '' ? null : q.pods
  if (cpu !== null && (typeof cpu !== 'string' || !validCpu(cpu))) return undefined
  if (memory !== null && (typeof memory !== 'string' || !validMemory(memory))) return undefined
  if (pods !== null && (!Number.isInteger(pods) || (pods as number) < 1 || (pods as number) > MAX_PODS)) return undefined
  if (cpu === null && memory === null && pods === null) return null
  return { cpu: cpu as string | null, memory: memory as string | null, pods: pods as number | null }
}

/** The editable settings of a namespace, from a request body. */
export function parseNamespaceSettings(body: unknown): Parsed<NamespaceSettings> {
  const b = (body ?? {}) as Record<string, unknown>
  const labels = readMap(b.labels, v => LABEL_VALUE.test(v))
  if (!labels) return { ok: false, error: 'invalid_labels' }
  const annotations = readMap(b.annotations, v => v.length <= MAX_ANNOTATION)
  if (!annotations) return { ok: false, error: 'invalid_annotations' }
  const podSecurity = b.podSecurity === undefined || b.podSecurity === null || b.podSecurity === '' ? null : b.podSecurity
  if (podSecurity !== null && !(POD_SECURITY_LEVELS as readonly unknown[]).includes(podSecurity)) return { ok: false, error: 'invalid_pod_security' }
  const quota = readQuota(b.quota)
  if (quota === undefined) return { ok: false, error: 'invalid_quota' }
  return { ok: true, value: { labels, annotations, podSecurity: podSecurity as PodSecurityLevel | null, quota } }
}

/** A namespace to create: a valid name and its settings. */
export function parseNamespaceCreate(body: unknown): Parsed<NamespaceCreate> {
  const name = (body as { name?: unknown } | null)?.name
  if (!validNamespaceName(name)) return { ok: false, error: 'invalid_name' }
  const settings = parseNamespaceSettings(body)
  if ('error' in settings) return { ok: false, error: settings.error }
  return { ok: true, value: { name, ...settings.value } }
}

/** Quota values the dialog starts from when a limit is first asked. */
export const QUOTA_DEFAULTS = { cores: 4, memoryMiB: 8192, pods: 50 } as const

const MEMORY_FACTORS: Record<string, number> = {
  '': 1 / (1024 * 1024), k: 1000 / (1024 * 1024), Ki: 1 / 1024, M: 1e6 / (1024 * 1024), Mi: 1, G: 1e9 / (1024 * 1024), Gi: 1024,
  T: 1e12 / (1024 * 1024), Ti: 1024 * 1024, P: 1e15 / (1024 * 1024), Pi: 1024 * 1024 * 1024,
}

/** A CPU quantity in whole cores, rounded up ("500m" is 1, "2.5" is 3); null when it is none. */
export function cpuToCores(v: string | null | undefined): number | null {
  if (!v || !validCpu(v)) return null
  const cores = v.endsWith('m') ? Number(v.slice(0, -1)) / 1000 : Number(v)
  return Math.max(1, Math.ceil(cores))
}

/** A memory quantity in MiB, rounded up ("1Gi" is 1024, "8G" is 7630); null when it is none. */
export function memoryToMiB(v: string | null | undefined): number | null {
  if (!v || !validMemory(v)) return null
  const m = /^(\d+(?:\.\d+)?)([A-Za-z]*)$/.exec(v)
  if (!m || !(m[2] in MEMORY_FACTORS)) return null
  return Math.max(1, Math.ceil(Number(m[1]) * MEMORY_FACTORS[m[2]]))
}

/** The ResourceQuota spec of a quota: requests and pods only, what is set. */
export function quotaHard(q: NamespaceQuota): Record<string, string> {
  const hard: Record<string, string> = {}
  if (q.cpu) hard['requests.cpu'] = q.cpu
  if (q.memory) hard['requests.memory'] = q.memory
  if (q.pods) hard.pods = String(q.pods)
  return hard
}

/** A quota ProxCenter wrote, read back from its ResourceQuota. */
export function quotaOf(hard: Record<string, string> | undefined): NamespaceQuota | null {
  if (!hard) return null
  const pods = hard.pods ? Number(hard.pods) : null
  const q = { cpu: hard['requests.cpu'] ?? null, memory: hard['requests.memory'] ?? null, pods: Number.isInteger(pods) ? pods : null }
  return q.cpu || q.memory || q.pods ? q : null
}
