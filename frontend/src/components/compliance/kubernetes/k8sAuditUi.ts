import type { CheckStatus } from '@/lib/compliance/hardening'

export interface AuditFinding { kind: string; namespace?: string; name: string; container?: string; detail?: string }

export interface AuditCheck {
  id: string
  category: 'workloads' | 'rbac' | 'network' | 'cluster'
  severity: 'critical' | 'high' | 'medium' | 'low'
  status: CheckStatus
  rawStatus?: 'fail' | 'warning'
  earned: number
  maxPoints: number
  total: number
  affected: number
  findings: AuditFinding[]
  incomplete?: boolean
  /** Why a skipped check could not be judged. */
  reason?: string
  acceptance?: { justification: string; acceptedBy: string; acceptedAt: string; expiresAt: string | null }
}

export interface CheckRefs {
  cis?: string
  nsa?: string
  controls: { frameworkId: string; framework: string; ids: string[] }[]
}

export interface AuditView {
  cluster: { id: string; name: string }
  checks: AuditCheck[]
  refs: Record<string, CheckRefs>
  summary: { score: number; passed: number; failed: number; warnings: number; accepted: number; skipped: number; critical: number; total: number }
  frameworks: { id: string; name: string; satisfied: number; partial: number; failed: number; assessed: number }[]
  truncated: string[]
  collectedAt: string
  /** Checks a Kyverno rule in Enforce guards: check id to rule id. */
  enforcedBy?: Record<string, string>
}

export const CATEGORIES = ['workloads', 'rbac', 'network', 'cluster'] as const

export const CATEGORY_ICON: Record<AuditCheck['category'], string> = {
  workloads: 'ri-stack-line',
  rbac: 'ri-shield-user-line',
  network: 'ri-git-merge-line',
  cluster: 'ri-government-line',
}

export const STATUS_ICON: Record<CheckStatus, string> = {
  fail: 'ri-close-circle-fill',
  warning: 'ri-error-warning-fill',
  accepted: 'ri-shield-check-line',
  pass: 'ri-checkbox-circle-fill',
  skip: 'ri-indeterminate-circle-line',
}

export const STATUS_COLOR: Record<CheckStatus, 'error' | 'warning' | 'info' | 'success' | 'default'> = {
  fail: 'error', warning: 'warning', accepted: 'info', pass: 'success', skip: 'default',
}

export const SEVERITY_COLOR: Record<AuditCheck['severity'], 'error' | 'warning' | 'info' | 'default'> = {
  critical: 'error', high: 'error', medium: 'warning', low: 'info',
}

const STATUS_ORDER: Record<CheckStatus, number> = { fail: 0, warning: 1, accepted: 2, pass: 3, skip: 4 }
const SEVERITY_ORDER: Record<AuditCheck['severity'], number> = { critical: 0, high: 1, medium: 2, low: 3 }

/** Failures first, the gravest first. */
export function sortChecks(checks: AuditCheck[]): AuditCheck[] {
  return [...checks].sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
}

/** RBAC checks are all or nothing: they count what fails, the others judge a share of the resources. */
export function isPerResource(check: AuditCheck): boolean {
  return check.category !== 'rbac'
}

export function scoreColor(score: number): 'success' | 'warning' | 'error' {
  if (score >= 80) return 'success'
  return score >= 50 ? 'warning' : 'error'
}

export const CIS_KUBERNETES_URL = 'https://www.cisecurity.org/benchmark/kubernetes'
export const NSA_CISA_URL = 'https://media.defense.gov/2022/Aug/29/2003066362/-1/-1/0/CTR_KUBERNETES_HARDENING_GUIDANCE_1.2_20220829.PDF'

/** What to apply, as YAML: the field that fixes the check. Code, not translated. */
export const REMEDIATION_YAML: Record<string, string> = {
  k8s_privileged_containers: 'securityContext:\n  privileged: false',
  k8s_host_namespaces: 'spec:\n  hostNetwork: false\n  hostPID: false\n  hostIPC: false',
  k8s_host_path_volumes: 'volumes:\n  - name: data\n    persistentVolumeClaim:\n      claimName: data',
  k8s_dangerous_capabilities: 'securityContext:\n  capabilities:\n    drop: ["ALL"]\n    add: ["NET_BIND_SERVICE"]',
  k8s_privilege_escalation: 'securityContext:\n  allowPrivilegeEscalation: false',
  k8s_run_as_root: 'securityContext:\n  runAsNonRoot: true\n  runAsUser: 10001',
  k8s_writable_root_filesystem: 'securityContext:\n  readOnlyRootFilesystem: true',
  k8s_resource_limits: 'resources:\n  requests: { cpu: 100m, memory: 128Mi }\n  limits: { cpu: 500m, memory: 256Mi }',
  k8s_image_tags: 'image: registry.example.com/app:1.4.2\n# or pinned by digest: app@sha256:...',
  k8s_seccomp_profile: 'securityContext:\n  seccompProfile:\n    type: RuntimeDefault',
  k8s_service_account_token: 'spec:\n  automountServiceAccountToken: false',
  k8s_default_namespace: 'metadata:\n  namespace: my-app',
  k8s_health_probes: 'readinessProbe:\n  httpGet: { path: /ready, port: 8080 }\nlivenessProbe:\n  httpGet: { path: /healthz, port: 8080 }',
  k8s_secrets_in_env: 'volumes:\n  - name: creds\n    secret: { secretName: app-creds }\nvolumeMounts:\n  - { name: creds, mountPath: /etc/creds, readOnly: true }',
  k8s_cluster_admin_bindings: 'kind: RoleBinding\nroleRef: { kind: ClusterRole, name: edit }\n# in the namespace it needs, not cluster-admin',
  k8s_rbac_wildcards: 'rules:\n  - apiGroups: ["apps"]\n    resources: ["deployments"]\n    verbs: ["get", "list", "watch"]',
  k8s_network_policies: 'kind: NetworkPolicy\nmetadata: { name: default-deny }\nspec:\n  podSelector: {}\n  policyTypes: [Ingress, Egress]',
  k8s_pod_security_admission: 'kubectl label namespace my-app \\\n  pod-security.kubernetes.io/enforce=baseline',
}
