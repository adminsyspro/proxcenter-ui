import type { CheckCategory, HardeningCheck, Severity } from '@/lib/compliance/hardening'
import { parseImageRef } from '../registries/imageRef'
import { isSystemName, isSystemNamespace, type AuditWorkload, type ClusterInventory } from './inventory'

// The Kubernetes audit: pure functions over what the cluster served. Each
// check judges workloads, namespaces or RBAC objects and lists what fails it;
// a check over many resources earns its points in proportion to the compliant
// ones, a check over RBAC all or nothing. Same scoring as the Proxmox
// hardening checks, so the score, the risk acceptances and the framework
// assessment work unchanged.

export const MAX_FINDINGS = 50

export interface AuditFinding {
  kind: string
  namespace?: string
  name: string
  container?: string
  /** What is wrong, in a few words (a path, a capability, a value). */
  detail?: string
}

export interface K8sAuditCheck extends HardeningCheck {
  /** Resources judged and how many fail. */
  total: number
  affected: number
  /** The failing resources, MAX_FINDINGS at most. */
  findings: AuditFinding[]
  /** A list the check reads was cut at its cap. */
  incomplete?: boolean
  /** Why a skipped check could not be judged (a code the UI translates). */
  reason?: string
}

type Scoring = 'ratio' | 'binary'

interface CheckDef {
  id: string
  category: CheckCategory
  severity: Severity
  maxPoints: number
  scoring: Scoring
  /** Inventory lists the check reads (for `incomplete`). */
  sources: string[]
  run: (inv: ClusterInventory) => { total: number; failing: Map<string, AuditFinding[]> }
  /** Why the check could not be judged, when it says so. */
  reason?: (inv: ClusterInventory) => string | undefined
}

const WORKLOAD_SOURCES = ['deployments', 'statefulsets', 'daemonsets', 'cronjobs', 'jobs', 'pods']

/** Capabilities that open the host or the network stack to a container. */
export const DANGEROUS_CAPABILITIES = new Set(['ALL', 'SYS_ADMIN', 'NET_ADMIN', 'NET_RAW', 'SYS_PTRACE', 'SYS_MODULE', 'SYS_RAWIO', 'DAC_READ_SEARCH', 'BPF', 'PERFMON', 'SYS_BOOT', 'SYS_TIME'])

/** Cluster roles Kubernetes ships, whose wildcards are by design. */
const BUILT_IN_ROLES = new Set(['cluster-admin', 'admin', 'edit', 'view'])

const ENFORCED_LEVELS = new Set(['baseline', 'restricted'])

type Container = { name?: string; image?: string; securityContext?: any; resources?: any; env?: any[]; envFrom?: any[]; livenessProbe?: unknown; readinessProbe?: unknown }

function workloadsOf(inv: ClusterInventory): AuditWorkload[] {
  return inv.workloads.filter(w => !isSystemNamespace(w.namespace))
}

function containersOf(spec: any, withInit = true): Container[] {
  return [...(withInit ? spec?.initContainers ?? [] : []), ...(spec?.containers ?? [])]
}

function keyOf(w: AuditWorkload): string {
  return `${w.kind}/${w.namespace}/${w.name}`
}

function finding(w: AuditWorkload, container?: string, detail?: string): AuditFinding {
  return { kind: w.kind, namespace: w.namespace, name: w.name, ...(container ? { container } : {}), ...(detail ? { detail } : {}) }
}

/** What a test answers: false (or null) when compliant, else what is wrong ('' when nothing more to say). */
type Verdict = string | false | null

/** A check over every container of every workload: a workload fails when one of its containers does. */
function perContainer(test: (c: Container, spec: any, w: AuditWorkload) => Verdict, withInit = true, include: (w: AuditWorkload) => boolean = () => true) {
  return (inv: ClusterInventory) => {
    const workloads = workloadsOf(inv).filter(include)
    const failing = new Map<string, AuditFinding[]>()
    for (const w of workloads) {
      for (const c of containersOf(w.spec, withInit)) {
        const result = test(c, w.spec, w)
        if (result === false || result === null) continue
        const list = failing.get(keyOf(w)) ?? []
        list.push(finding(w, c.name, result || undefined))
        failing.set(keyOf(w), list)
      }
    }
    return { total: workloads.length, failing }
  }
}

/** A check over every workload's pod spec. */
function perWorkload(test: (spec: any, w: AuditWorkload) => Verdict) {
  return (inv: ClusterInventory) => {
    const workloads = workloadsOf(inv)
    const failing = new Map<string, AuditFinding[]>()
    for (const w of workloads) {
      const result = test(w.spec, w)
      if (result === false || result === null) continue
      failing.set(keyOf(w), [finding(w, undefined, result || undefined)])
    }
    return { total: workloads.length, failing }
  }
}

/** A check over every namespace that is not the system's. */
function perNamespace(test: (ns: { name: string; labels: Record<string, string> }, inv: ClusterInventory) => Verdict) {
  return (inv: ClusterInventory) => {
    const namespaces = inv.namespaces.filter(n => !isSystemNamespace(n.name))
    const failing = new Map<string, AuditFinding[]>()
    for (const ns of namespaces) {
      const result = test(ns, inv)
      if (result === false || result === null) continue
      failing.set(ns.name, [{ kind: 'Namespace', name: ns.name, ...(result ? { detail: result } : {}) }])
    }
    return { total: namespaces.length, failing }
  }
}

function effective<T>(container: T | undefined, pod: T | undefined): T | undefined {
  return container === undefined ? pod : container
}

function imageProblem(image: string | undefined): string | false {
  if (!image) return 'no image'
  const ref = parseImageRef(image)
  if (!ref) return image
  if (ref.digest) return false
  if (!ref.tag) return `${image} (no tag)`
  return ref.tag === 'latest' ? image : false
}

function capabilitiesProblem(c: Container): string | false {
  const added: string[] = (c.securityContext?.capabilities?.add ?? []).map((x: string) => String(x).toUpperCase().replace(/^CAP_/, ''))
  const bad = added.filter(cap => DANGEROUS_CAPABILITIES.has(cap))
  return bad.length ? bad.join(', ') : false
}

function rootProblem(c: Container, spec: any): string | false {
  const nonRoot = effective(c.securityContext?.runAsNonRoot, spec?.securityContext?.runAsNonRoot)
  const user = effective(c.securityContext?.runAsUser, spec?.securityContext?.runAsUser)
  if (nonRoot === true && user !== 0) return false
  if (typeof user === 'number' && user > 0) return false
  return user === 0 ? 'runAsUser: 0' : 'runAsNonRoot not set'
}

function limitsProblem(c: Container): string | false {
  const limits = c.resources?.limits ?? {}
  const missing = ['cpu', 'memory'].filter(r => limits[r] === undefined || limits[r] === null || limits[r] === '')
  return missing.length ? missing.join(', ') : false
}

function seccompProblem(c: Container, spec: any): string | false {
  const type = effective(c.securityContext?.seccompProfile?.type, spec?.securityContext?.seccompProfile?.type)
  return type === 'RuntimeDefault' || type === 'Localhost' ? false : type ?? 'not set'
}

function secretEnvProblem(c: Container): string | false {
  const names = [
    ...(c.env ?? []).filter(e => e?.valueFrom?.secretKeyRef).map(e => String(e.name)),
    ...(c.envFrom ?? []).filter(e => e?.secretRef).map(e => `${e.secretRef.name} (envFrom)`),
  ]
  return names.length ? names.slice(0, 5).join(', ') : false
}

function tokenProblem(spec: any, w: AuditWorkload, inv: ClusterInventory): string | false {
  const account = spec?.serviceAccountName || spec?.serviceAccount || 'default'
  if (account !== 'default') return false
  const sa = inv.serviceAccounts.find(s => s.namespace === w.namespace && s.name === 'default')
  const automount = spec?.automountServiceAccountToken ?? sa?.automount ?? true
  return automount ? 'default service account token mounted' : false
}

function hostNamespacesProblem(spec: any): string | false {
  const used = ['hostNetwork', 'hostPID', 'hostIPC'].filter(k => spec?.[k] === true)
  return used.length ? used.join(', ') : false
}

function hostPathProblem(spec: any): string | false {
  const paths = (spec?.volumes ?? []).filter((v: any) => v?.hostPath).map((v: any) => String(v.hostPath.path))
  return paths.length ? paths.slice(0, 5).join(', ') : false
}

function subjectName(s: { name: string; namespace?: string }): string {
  return s.namespace ? `${s.namespace}/${s.name}` : s.name
}

/** Bindings granting cluster-admin to anything but the system. */
function clusterAdminBindings(inv: ClusterInventory) {
  const failing = new Map<string, AuditFinding[]>()
  for (const b of inv.bindings) {
    if (b.roleRef.name !== 'cluster-admin' || isSystemName(b.name)) continue
    const subjects = b.subjects.filter(s => !(s.kind === 'Group' && s.name === 'system:masters'))
    if (!subjects.length) continue
    failing.set(`${b.kind}/${b.namespace ?? ''}/${b.name}`, subjects.map(s => ({
      kind: b.kind, ...(b.namespace ? { namespace: b.namespace } : {}), name: b.name, detail: `${s.kind} ${subjectName(s)}`,
    })))
  }
  return { total: 1, failing }
}

/** Roles that grant every verb or every resource. */
function rbacWildcards(inv: ClusterInventory) {
  const failing = new Map<string, AuditFinding[]>()
  for (const r of inv.roles) {
    if (isSystemName(r.name) || (r.kind === 'ClusterRole' && BUILT_IN_ROLES.has(r.name))) continue
    const wild = r.rules.filter(rule => (rule.verbs ?? []).includes('*') || (rule.resources ?? []).includes('*'))
    if (!wild.length) continue
    const detail = wild.slice(0, 3).map(rule => `${(rule.verbs ?? []).join(',')} on ${(rule.resources ?? rule.nonResourceURLs ?? []).join(',')}`).join('; ')
    failing.set(`${r.kind}/${r.namespace ?? ''}/${r.name}`, [{ kind: r.kind, ...(r.namespace ? { namespace: r.namespace } : {}), name: r.name, detail }])
  }
  return { total: 1, failing }
}

const notBatch = (w: AuditWorkload) => w.kind !== 'Job' && w.kind !== 'CronJob'

/** NodeRestriction: one API server judged, failing when it lets a kubelet touch other nodes. */
function nodeRestriction(inv: ClusterInventory): { total: number; failing: Map<string, AuditFinding[]> } {
  const r = inv.nodeRestriction
  if (!r || r.state === 'unknown') return { total: 0, failing: new Map() }
  const failing = new Map<string, AuditFinding[]>()
  if (r.state === 'disabled') failing.set('kube-apiserver', [{ kind: 'APIServer', name: 'kube-apiserver', detail: r.source }])
  return { total: 1, failing }
}

const nodeRestrictionReason = (inv: ClusterInventory) => {
  const r = inv.nodeRestriction
  if (!r) return 'error'
  return r.state === 'unknown' ? r.reason : undefined
}

export const CHECKS: CheckDef[] = [
  { id: 'k8s_privileged_containers', category: 'workloads', severity: 'critical', maxPoints: 15, scoring: 'ratio', sources: WORKLOAD_SOURCES, run: perContainer(c => (c.securityContext?.privileged === true ? '' : false)) },
  { id: 'k8s_host_namespaces', category: 'workloads', severity: 'high', maxPoints: 10, scoring: 'ratio', sources: WORKLOAD_SOURCES, run: perWorkload(hostNamespacesProblem) },
  { id: 'k8s_host_path_volumes', category: 'workloads', severity: 'high', maxPoints: 10, scoring: 'ratio', sources: WORKLOAD_SOURCES, run: perWorkload(hostPathProblem) },
  { id: 'k8s_dangerous_capabilities', category: 'workloads', severity: 'high', maxPoints: 10, scoring: 'ratio', sources: WORKLOAD_SOURCES, run: perContainer(capabilitiesProblem) },
  { id: 'k8s_privilege_escalation', category: 'workloads', severity: 'medium', maxPoints: 5, scoring: 'ratio', sources: WORKLOAD_SOURCES, run: perContainer(c => (c.securityContext?.allowPrivilegeEscalation === false ? false : '')) },
  { id: 'k8s_run_as_root', category: 'workloads', severity: 'medium', maxPoints: 5, scoring: 'ratio', sources: WORKLOAD_SOURCES, run: perContainer(rootProblem) },
  { id: 'k8s_writable_root_filesystem', category: 'workloads', severity: 'low', maxPoints: 3, scoring: 'ratio', sources: WORKLOAD_SOURCES, run: perContainer(c => (c.securityContext?.readOnlyRootFilesystem === true ? false : '')) },
  { id: 'k8s_resource_limits', category: 'workloads', severity: 'medium', maxPoints: 5, scoring: 'ratio', sources: WORKLOAD_SOURCES, run: perContainer(limitsProblem) },
  { id: 'k8s_image_tags', category: 'workloads', severity: 'medium', maxPoints: 5, scoring: 'ratio', sources: WORKLOAD_SOURCES, run: perContainer(c => imageProblem(c.image)) },
  { id: 'k8s_seccomp_profile', category: 'workloads', severity: 'medium', maxPoints: 5, scoring: 'ratio', sources: WORKLOAD_SOURCES, run: perContainer(seccompProblem) },
  { id: 'k8s_service_account_token', category: 'workloads', severity: 'low', maxPoints: 3, scoring: 'ratio', sources: [...WORKLOAD_SOURCES, 'serviceaccounts'], run: inv => perWorkload((spec, w) => tokenProblem(spec, w, inv))(inv) },
  { id: 'k8s_default_namespace', category: 'workloads', severity: 'low', maxPoints: 3, scoring: 'ratio', sources: WORKLOAD_SOURCES, run: perWorkload((_s, w) => (w.namespace === 'default' ? '' : false)) },
  { id: 'k8s_health_probes', category: 'workloads', severity: 'low', maxPoints: 3, scoring: 'ratio', sources: WORKLOAD_SOURCES, run: perContainer(c => (c.livenessProbe || c.readinessProbe ? false : ''), false, notBatch) },
  { id: 'k8s_secrets_in_env', category: 'workloads', severity: 'low', maxPoints: 3, scoring: 'ratio', sources: WORKLOAD_SOURCES, run: perContainer(secretEnvProblem) },
  { id: 'k8s_cluster_admin_bindings', category: 'rbac', severity: 'high', maxPoints: 10, scoring: 'binary', sources: ['clusterrolebindings', 'rolebindings'], run: clusterAdminBindings },
  { id: 'k8s_rbac_wildcards', category: 'rbac', severity: 'high', maxPoints: 10, scoring: 'binary', sources: ['clusterroles', 'roles'], run: rbacWildcards },
  { id: 'k8s_network_policies', category: 'network', severity: 'high', maxPoints: 10, scoring: 'ratio', sources: ['namespaces', 'networkpolicies'], run: perNamespace((ns, inv) => (inv.networkPolicyNamespaces.includes(ns.name) ? false : '')) },
  { id: 'k8s_node_restriction', category: 'cluster', severity: 'high', maxPoints: 10, scoring: 'binary', sources: [], run: nodeRestriction, reason: nodeRestrictionReason },
  { id: 'k8s_pod_security_admission', category: 'cluster', severity: 'high', maxPoints: 10, scoring: 'ratio', sources: ['namespaces'], run: perNamespace(ns => {
    const level = ns.labels['pod-security.kubernetes.io/enforce']
    return ENFORCED_LEVELS.has(level) ? false : level ?? 'not set'
  }) },
]

export const K8S_CHECK_IDS = CHECKS.map(c => c.id)

function statusOf(def: CheckDef, affected: number, total: number): HardeningCheck['status'] {
  if (total === 0) return 'skip'
  if (affected === 0) return 'pass'
  return def.severity === 'low' ? 'warning' : 'fail'
}

function earnedOf(def: CheckDef, affected: number, total: number): number {
  // Nothing judged (skip): nothing earned, as a skipped Proxmox check; the score leaves it out.
  if (total === 0) return 0
  if (affected === 0) return def.maxPoints
  if (def.scoring === 'binary') return 0
  return Math.floor(def.maxPoints * (1 - affected / total))
}

/** Every check over the inventory. */
export function runK8sAudit(inv: ClusterInventory): K8sAuditCheck[] {
  return CHECKS.map(def => {
    const { total, failing } = def.run(inv)
    const affected = failing.size
    const findings = [...failing.values()].flat().slice(0, MAX_FINDINGS)
    const incomplete = def.sources.some(s => inv.truncated.includes(s))
    const status = statusOf(def, affected, total)
    const reason = status === 'skip' ? def.reason?.(inv) : undefined
    return {
      id: def.id,
      name: def.id,
      category: def.category,
      severity: def.severity,
      maxPoints: def.maxPoints,
      status,
      earned: earnedOf(def, affected, total),
      total,
      affected,
      findings,
      ...(incomplete ? { incomplete } : {}),
      ...(reason ? { reason } : {}),
    }
  })
}
