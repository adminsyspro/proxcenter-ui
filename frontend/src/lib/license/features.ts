// Neutral license-feature module: importable from BOTH client components and
// server code (no 'use client', no React). Single source of truth for feature
// ids, edition mappings and the effective-feature computation (edition
// features + option capabilities union).

export const Features = {
  DRS: 'drs',
  FIREWALL: 'firewall',
  MICROSEGMENTATION: 'microsegmentation',
  ROLLING_UPDATES: 'rolling_updates',
  AI_INSIGHTS: 'ai_insights',
  // Approved actions of the assistant (roadmap#188): it proposes, the user
  // clicks. Always paired with AI_INSIGHTS on its routes.
  AI_ACTIONS: 'ai_actions',
  PREDICTIVE_ALERTS: 'predictive_alerts',
  ALERTS: 'alerts',
  GREEN_METRICS: 'green_metrics',
  CROSS_CLUSTER_MIGRATION: 'cross_cluster_migration',
  VMWARE_MIGRATION: 'vmware_migration',
  CEPH_REPLICATION: 'ceph_replication',
  LDAP: 'ldap',
  REPORTS: 'reports',
  RBAC: 'rbac',
  TASK_CENTER: 'task_center',
  NOTIFICATIONS: 'notifications',
  // Audit log pushed to syslog / SIEM collectors (issue #184). Settings tab
  // + routes gate on it; the forwarder itself checks it before sending.
  SYSLOG_FORWARDING: 'syslog_forwarding',
  CVE_SCANNER: 'cve_scanner',
  COMPLIANCE: 'compliance',
  OIDC: 'oidc',
  CHANGE_TRACKING: 'change_tracking',
  WHITE_LABEL: 'white_label',
  MULTI_TENANCY: 'multi_tenancy',
  SFLOW_MONITORING: 'sflow_monitoring',
  // Restore drills (roadmap#35): restore a PBS backup into a temporary,
  // network-isolated VM, boot it, record the evidence and clean up. Routes
  // under /api/v1/backups/restore-drills and the Backups page gate on it.
  BACKUP_RESTORE_DRILLS: 'backup_restore_drills',
  // Availability and SLA: availability registry history beyond 24 h, SLA
  // policies, maintenance windows and reports. Community keeps the live
  // health and 24 h node and cluster availability.
  SLA_MONITORING: 'sla_monitoring',
  // Platform status: the state of the ProxCenter installation itself
  // (services, host load, database, scheduled tasks, cluster nodes). Own
  // tab in /settings, routes under /api/v1/system/status.
  PLATFORM_STATUS: 'platform_status',
  // Incident register: alerts grouped into incidents with a journal, corrective
  // actions and a post-mortem. Default tenant only. Routes under /api/v1/incidents.
  INCIDENTS: 'incidents',
  // GPU page (#672): fleet view of the GPUs of every cluster, their load, the
  // VMs that hold them and the actions on them. The GPU tab of the inventory
  // and the dashboard widget stay in Community.
  GPU_MANAGEMENT: 'gpu_management',
  // vDC showback (roadmap#286): the usage history of the vDCs priced with a
  // grid, reported per tenant and exported as FOCUS for FinOps tools. Sub-tab
  // of the vDC settings, routes under /api/v1/admin/showback.
  SHOWBACK: 'showback',
  // External KMS for the key-encrypting key (roadmap#311). Only setting a KMS
  // checks it: keys already under one always open.
  KEY_MANAGEMENT: 'key_management',
  // Option capabilities (granted by stackable add-on licenses, never by an
  // edition). NEVER add these to EDITION_FEATURES.
  // ProxCenter control-plane HA (this paid add-on): multi-node conversion of
  // the ProxCenter application/database stack itself, VIP failover and
  // cluster health of ProxCenter's own control plane. Distinct from the free
  // Proxmox guest HA (VM/CT high availability on the managed Proxmox
  // cluster), which lives under the `connections/[id]/ha/**` routes and is
  // not gated by this capability.
  HA: 'control_plane_ha',
  // Public API access, read and write, via pxc_ service-account tokens (paid add-on,
  // spec 2026-07-28). Enforcement lives in getPrincipal(), UI gate in the
  // Settings API tab FeatureGuard.
  API_ACCESS: 'api_access',
  // ProxCenter Kubernetes (paid add-on licensed per Kubernetes node, never in
  // an edition): registered clusters (inventory, explorer, node operations)
  // and their deployment onto Proxmox. Every /api/v1/k8s route gates on it
  // (requireK8sPermission), the orchestrator's Kubernetes routes too. Its
  // quantity (option_quantities.kubernetes) bounds the nodes registered.
  KUBERNETES: 'kubernetes',
  // VDI (paid add-on, roadmap#285): desktop pools of linked clones, user
  // assignment and browser access to the desktops. Own page, tab of the
  // templates, routes under /api/v1/vdi and /api/broker.
  VDI: 'vdi',
} as const

export type FeatureId = (typeof Features)[keyof typeof Features]

// Moved verbatim from LicenseContext.tsx (lines 34-85). The option capabilities
// (Features.HA, API_ACCESS, KUBERNETES) are in neither.
export const EDITION_FEATURES: Record<string, readonly FeatureId[]> = {
  enterprise: [
    'drs',
    'firewall',
    'microsegmentation',
    'rolling_updates',
    'ai_insights',
    'ai_actions',
    'predictive_alerts',
    'alerts',
    'green_metrics',
    'cross_cluster_migration',
    'vmware_migration',
    'ceph_replication',
    'ldap',
    'reports',
    'rbac',
    'task_center',
    'notifications',
    'syslog_forwarding',
    'cve_scanner',
    'compliance',
    'oidc',
    'change_tracking',
    'white_label',
    'multi_tenancy',
    'sflow_monitoring',
    'backup_restore_drills',
    'sla_monitoring',
    'platform_status',
    'incidents',
    'gpu_management',
    'showback',
    'key_management',
  ],
  enterprise_plus: [
    'drs',
    'firewall',
    'microsegmentation',
    'rolling_updates',
    'ai_insights',
    'ai_actions',
    'predictive_alerts',
    'alerts',
    'green_metrics',
    'cross_cluster_migration',
    'vmware_migration',
    'ceph_replication',
    'ldap',
    'reports',
    'rbac',
    'task_center',
    'notifications',
    'syslog_forwarding',
    'cve_scanner',
    'compliance',
    'oidc',
    'change_tracking',
    'white_label',
    'multi_tenancy',
    'sflow_monitoring',
    'backup_restore_drills',
    'sla_monitoring',
    'platform_status',
    'incidents',
    'gpu_management',
    'showback',
    'key_management',
  ],
}

export interface LicenseStatusLike {
  licensed?: boolean
  expired?: boolean
  edition?: string
  options?: string[]
  /** Orchestrator field: capability -> licensed quantity (missing = 0). */
  option_quantities?: Record<string, number>
  /** Same, as getServerLicense names it. */
  optionQuantities?: Record<string, number>
  /** Orchestrator field: the option keys held, ended ones included. */
  option_terms?: Record<string, unknown> | null
  /** Same, as getServerLicense names it. */
  optionTerms?: Record<string, unknown>
}

export function isEnterpriseEdition(edition?: string): boolean {
  return edition === 'enterprise' || edition === 'enterprise_plus'
}

/**
 * Effective feature check shared by client (LicenseContext) and server
 * (requireFeature, inventory poller). Fail-closed: null/undefined status,
 * unlicensed or expired always deny. Option capabilities are only honored on
 * an Enterprise-tier edition (defense in depth: the backend already enforces
 * the same rule when computing the union). The VDI is held as long as a key
 * of it is, ended or not: its users then go on, and only its pools stop
 * growing (lib/license/usage/levels).
 */
export function effectiveHasFeature(
  status: LicenseStatusLike | null | undefined,
  id: string,
): boolean {
  if (!status) return false
  if (id === Features.VDI && (status.option_terms ?? status.optionTerms)?.[id]) return true
  if (status.licensed !== true || status.expired === true) return false
  const editionFeatures = EDITION_FEATURES[status.edition || '']
  if (editionFeatures?.includes(id as FeatureId)) return true
  return isEnterpriseEdition(status.edition) && (status.options ?? []).includes(id)
}

/**
 * The quantity an option grants (K8S: nodes), summed by the orchestrator over
 * the valid option keys. Missing, malformed or negative = 0, never unlimited.
 */
export function optionQuantity(status: LicenseStatusLike | null | undefined, id: string): number {
  const q = status?.option_quantities ?? status?.optionQuantities
  const n = q?.[id]
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

/** Kubernetes nodes the license allows: the option quantity, 0 when the option is not granted. */
export function k8sNodeQuota(status: LicenseStatusLike | null | undefined): number {
  return effectiveHasFeature(status, Features.KUBERNETES) ? optionQuantity(status, Features.KUBERNETES) : 0
}

export interface OptionInfo {
  name: string
  description: string
  docsUrl: string
}

// Static registry of known option capabilities. Shipping a future paid option
// = one entry here + gating its UI (FeatureGuard), routes (requireFeature)
// and engine. Unknown ids coming from the backend are displayed raw.
export const OPTION_REGISTRY: Record<string, OptionInfo> = {
  control_plane_ha: {
    name: 'ProxCenter HA',
    description: 'High availability for the ProxCenter control plane itself: multi-node conversion, virtual IP failover and cluster health.',
    docsUrl: 'https://proxcenter.io/pricing',
  },
  kubernetes: {
    name: 'ProxCenter Kubernetes',
    description: 'Kubernetes clusters on Proxmox, licensed per Kubernetes node: import or deploy clusters, then explore and operate them from ProxCenter.',
    docsUrl: 'https://proxcenter.io/pricing',
  },
  api_access: {
    name: 'ProxCenter API Access',
    description: 'Public API, read and write: scoped service-account tokens for monitoring (Prometheus, Zabbix, PRTG) and automation (CI, scripts, Terraform, Ansible) across every connected cluster.',
    docsUrl: 'https://proxcenter.io/pricing',
  },
  vdi: {
    name: 'ProxCenter VDI',
    description: 'Virtual desktops and published applications on Proxmox: pools of desktops from a template, users of your directories, access from a browser.',
    docsUrl: 'https://proxcenter.io/pricing',
  },
}

export function optionDisplayName(id: string): string {
  return OPTION_REGISTRY[id]?.name ?? id
}
