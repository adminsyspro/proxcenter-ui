import type { AccessSubjectRef } from './access/subjectKey'

export type K8sCredentialKind = 'token' | 'client_cert'

// ── Slice 2a: K8s read-only explorer types ─────────────────────────────────

export type K8sResourceKind =
  | 'node' | 'namespace' | 'pod' | 'deployment' | 'statefulset' | 'daemonset'
  | 'job' | 'cronjob' | 'service' | 'ingress' | 'configmap' | 'pvc' | 'pv' | 'event'
  | 'serviceaccount' | 'role' | 'clusterrole' | 'rolebinding' | 'clusterrolebinding'
  | 'resourcequota' | 'limitrange'
  | 'secret' | 'hpa' | 'pdb' | 'networkpolicy' | 'storageclass' | 'replicaset'

export interface ResourceRef { kind: string; namespace?: string; name: string; uid: string }

export interface ResourceListItem {
  kind: string
  namespace?: string
  name: string
  uid: string
  createdAt: string
  summary: Record<string, string>
  /** A node being added that Kubernetes does not list yet: shown waiting, without actions. */
  pending?: boolean
}

export interface OwnerRef { kind: string; name: string; uid?: string }

/** Requests or limits by resource name (cpu, memory, nvidia.com/gpu, ephemeral-storage...). */
export type ContainerResources = Record<string, string>

export interface ContainerInfo {
  name: string
  image: string
  ready: boolean
  restartCount: number
  state: string
  /** An init container. */
  init?: boolean
  /** Why the container waits now (CrashLoopBackOff, ImagePullBackOff...). */
  waiting?: { reason: string; message?: string }
  /** How it last ended, when it restarted. */
  lastExit?: { reason: string; exitCode: number; finishedAt?: string }
  /** "8080/TCP". */
  ports?: string[]
  requests?: ContainerResources
  limits?: ContainerResources
}

/** A pod of a workload, listed in its drawer. */
export interface RelatedPod {
  name: string
  namespace: string
  uid: string
  phase: string
  /** "1/2". */
  ready: string
  restarts: number
  /** Why it is not running well (CrashLoopBackOff...). */
  reason?: string
}

export interface DetailRow { label: string; value: string }
export interface DetailTable { columns: string[]; rows: string[][]; truncated?: boolean }
/** A bar of a quota: how much of `hard` is `used`; ratio null when it cannot be told. */
export interface DetailBar {
  label: string
  used: string
  hard: string
  ratio: number | null
  /** The Kubernetes resource (requests.cpu, pods) and the quota it belongs to, for a label people read. */
  resource?: string
  quota?: string
}
export interface DetailSection { title: string; rows?: DetailRow[]; table?: DetailTable; bars?: DetailBar[] }

export interface ResourceDetail {
  ref: ResourceRef
  createdAt: string
  labels: Record<string, string>
  annotations: Record<string, string>
  summary: Record<string, string>
  owners?: OwnerRef[]
  containers?: ContainerInfo[]
  sections?: DetailSection[]
  /** The pods of a Deployment, StatefulSet, DaemonSet or Job (50 at most). */
  pods?: RelatedPod[]
  podsTruncated?: boolean
  /** The subjects a binding names, or a service account itself: each opens its rights. */
  subjects?: AccessSubjectRef[]
  /** The role a binding grants. */
  roleRef?: { kind: 'Role' | 'ClusterRole'; name: string; namespace?: string }
  yaml: string
}

export interface EventItem {
  type: string
  reason: string
  message: string
  object: string
  count: number
  firstSeen: string
  lastSeen: string
}

export type K8sErrorCode = 'forbidden' | 'not_found' | 'conflict' | 'auth_failed' | 'unreachable' | 'config' | 'metrics_unavailable'

export interface ListResourcesResult { items: ResourceListItem[]; truncated: boolean; errorCode?: K8sErrorCode; errorMessage?: string }
export interface GetResourceResult { detail: ResourceDetail | null; errorCode?: K8sErrorCode; errorMessage?: string }
export interface EventsResult { items: EventItem[]; errorCode?: K8sErrorCode; errorMessage?: string }
export interface PodLogsResult { container: string; logs: string; truncated: boolean; errorCode?: K8sErrorCode; errorMessage?: string }

export interface SanitizedCredential {
  apiServerUrl: string
  caDataPem?: string
  tlsServerName?: string
  insecureSkipTlsVerify: boolean
  credentialType: K8sCredentialKind
  credential: string // token, or `${clientCertPem}\n${clientKeyPem}`
  contextName: string
}

export interface ClusterHealth {
  state: 'healthy' | 'degraded' | 'unreachable' | 'auth_failed' | 'stale' | 'unknown'
  version?: string
  nodesReady?: number
  nodesTotal?: number
  errorCode?: string
  errorMessage?: string
}

// ── Phase 2: node resource utilisation ─────────────────────────────────────

export interface NodeUtilization {
  name: string
  cpuUsedMilli: number
  cpuAllocMilli: number
  memUsedBytes: number
  memAllocBytes: number
}

export interface NodeMetricsResult {
  nodes: NodeUtilization[]
  totalNodes: number
  reportingNodes: number
  sampleTime?: string
  errorCode?: string
  errorMessage?: string
}

// Per-pod CPU/RAM usage expressed as a percentage of the pod's node capacity
// (allocatable). Used for the Pods table progress columns.
export interface PodUtilization {
  namespace: string
  name: string
  cpuPct: number
  memPct: number
}

export interface PodMetricsResult {
  pods: PodUtilization[]
  sampleTime?: string
  errorCode?: string
  errorMessage?: string
}
