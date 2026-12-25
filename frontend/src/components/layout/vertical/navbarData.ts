// What the navbar derives from the data it polls: the rows, counters and
// colours of the notification bell, the HA badge, the user initials. Kept out
// of the component so the rules can be unit tested.

import { connectionClonedNotification, leaseNotificationMessage } from '@/components/settings/licenseNotifications'
import type { BellSeverity } from '@/lib/alerts/bellAlertStyle'
import type { ReportBellItem } from '@/lib/compliance/report/reportBellItems'
import type { LicenseStatus } from '@/lib/license/summary'
import type { Alert, AlertSummary, DRSRecommendation } from '@/lib/orchestrator/client'

export type Translate = (key: string, values?: Record<string, string | number>) => string

interface BellRow {
  id: string
  message: string
  severity: BellSeverity
}

export interface AlertRow extends BellRow {
  kind: 'alert'
  type: string
  source: string
  lastSeenAt: string
  firstSeenAt: string
  occurrences: number
}

export interface LicenseRow extends BellRow {
  kind: 'license'
  source: string
}

export interface NodeLimitRow extends BellRow {
  kind: 'nodeLimit'
}

export interface UpdateRow extends BellRow {
  kind: 'update'
  releaseUrl?: string | null
}

export interface DrsRow extends BellRow {
  kind: 'drs'
  recommendation: DRSRecommendation
}

export interface ReportRow {
  kind: 'report'
  id: string
  severity: BellSeverity
  report: ReportBellItem
}

export type BellNotification = AlertRow | LicenseRow | NodeLimitRow | UpdateRow | DrsRow | ReportRow

/** An orchestrator alert as the proxy returns it: named after its resource when it has a name. */
export type NamedAlert = Alert & { resource_name?: string }

/** GET /api/v1/version/check, the fields read here. */
export interface VersionInfo {
  updateAvailable: boolean
  latestVersion: string | null
  releaseUrl: string | null
}

export function getInitials(name?: string | null, email?: string | null): string {
  const trimmed = name?.trim()

  if (trimmed) {
    const parts = trimmed.split(/\s+/)

    if (parts.length >= 2) {
      return (parts[0][0] + parts[1][0]).toUpperCase()
    }

    return trimmed.substring(0, 2).toUpperCase()
  }

  if (email) {
    return email.substring(0, 2).toUpperCase()
  }

  return 'U'
}

/** Elapsed time since a date, localized. */
export const createTimeAgo = (t: Translate) => (date?: string | null): string => {
  if (!date) return ''
  const now = new Date()
  const past = new Date(date)
  const diff = Math.floor((now.getTime() - past.getTime()) / 1000)

  if (diff < 60) return t('time.justNow')
  if (diff < 3600) return t('time.minutesAgo', { count: Math.floor(diff / 60) })
  if (diff < 86400) return t('time.hoursAgo', { count: Math.floor(diff / 3600) })

  return t('time.daysAgo', { count: Math.floor(diff / 86400) })
}

const ALERT_SEVERITY: Record<string, BellSeverity> = { critical: 'crit', warning: 'warn' }

export function alertRows(alerts: NamedAlert[]): AlertRow[] {
  return alerts.map(a => ({
    kind: 'alert' as const,
    id: a.id,
    message: a.message,
    severity: ALERT_SEVERITY[a.severity] ?? 'info',
    type: a.type,
    source: a.resource_name ? `${a.resource_name} (${a.resource})` : (a.resource || a.connection_id),
    lastSeenAt: a.last_seen_at,
    firstSeenAt: a.first_seen_at,
    occurrences: a.occurrences || 1
  }))
}

/** Critical and warning counts: from the summary when it is there, else from the listed alerts. */
export function alertCounts(summary: Partial<AlertSummary> | undefined, alerts: Alert[]): { crit: number; warn: number } {
  if (summary) return { crit: summary.critical || 0, warn: summary.warning || 0 }

  return {
    crit: alerts.filter(a => a.severity === 'critical').length,
    warn: alerts.filter(a => a.severity === 'warning').length
  }
}

/**
 * The licence and node limit rows, in the order the bell lists them. The
 * caller only asks for a provider administrator: these describe the
 * installation as a whole, not anything a tenant owns.
 */
export function licenseRows(licenseStatus: LicenseStatus | null, t: Translate) {
  // License expiration
  const daysRemaining = licenseStatus?.days_remaining ?? 0
  const expiration: LicenseRow | null = licenseStatus?.licensed &&
    licenseStatus.expiration_warn &&
    daysRemaining > 0 ? {
      kind: 'license',
      id: 'license-expiration',
      message: t('license.expirationWarning', { days: daysRemaining }),
      severity: daysRemaining <= 7 ? 'crit' : 'warn',
      source: 'License'
    } : null

  const nodeLimit: NodeLimitRow | null = licenseStatus?.node_status?.exceeded ? {
    kind: 'nodeLimit',
    id: 'node-limit-exceeded',
    message: t('license.nodeLimitExceeded', {
      current: licenseStatus.node_status.current_nodes ?? 0,
      max: licenseStatus.node_status.max_nodes ?? 0
    }),
    severity: 'crit'
  } : null

  // License bound to another install: the tab explains, the bell makes sure
  // the amputated UI is never mistaken for Community.
  const binding: LicenseRow | null = licenseStatus?.binding_error ? {
    kind: 'license',
    id: 'license-binding-mismatch',
    message: t('license.bindingMismatch'),
    severity: 'crit',
    source: 'License'
  } : null

  // Portal connection: failing check-ins warn, a lease that ends soon, a
  // moved license or an ended lease are critical, and a blocked (cloned)
  // connection is its own critical item (M6).
  // An air-gapped instance has no portal connection to warn about.
  const conn = licenseStatus?.connection
  const portalReachable = Boolean(!licenseStatus?.offline && conn?.available)
  const failures = conn?.consecutive_failures || 0
  const connection: LicenseRow | null = portalReachable && conn?.status === 'disconnected' && failures >= 3 ? {
    kind: 'license',
    id: 'license-connection-failing',
    message: t('license.connectionFailing', { count: failures }),
    severity: 'warn',
    source: 'License'
  } : null

  const clonedMessage = portalReachable ? connectionClonedNotification(conn) : null
  const cloned: LicenseRow | null = clonedMessage ? {
    kind: 'license',
    id: 'license-connection-cloned',
    message: t(clonedMessage.key),
    severity: 'crit',
    source: 'License'
  } : null

  const leaseMessage = leaseNotificationMessage(licenseStatus, conn, portalReachable)
  const lease: LicenseRow | null = leaseMessage ? {
    kind: 'license',
    id: 'license-lease',
    message: t(leaseMessage.key, leaseMessage.values),
    severity: 'crit',
    source: 'License'
  } : null

  return { expiration, nodeLimit, binding, connection, cloned, lease }
}

export function updateRow(updateInfo: VersionInfo | null, t: Translate): UpdateRow | null {
  if (!updateInfo?.updateAvailable) return null

  return {
    kind: 'update',
    id: 'version-update',
    message: t('about.newVersionAvailable', { version: updateInfo.latestVersion ?? '' }),
    severity: 'info',
    releaseUrl: updateInfo.releaseUrl
  }
}

/** The pending recommendations, best score first, at most `maxPerCluster` for each cluster. */
export function limitPendingRecommendations(recommendations: DRSRecommendation[], maxPerCluster: number): DRSRecommendation[] {
  const pending = recommendations.filter(r => r.status === 'pending').sort((a, b) => (b.score || 0) - (a.score || 0))
  const byCluster = new Map<string, DRSRecommendation[]>()

  for (const rec of pending) {
    const arr = byCluster.get(rec.connection_id) ?? []

    if (arr.length < maxPerCluster) arr.push(rec)
    byCluster.set(rec.connection_id, arr)
  }

  return Array.from(byCluster.values()).flat()
}

const DRS_SEVERITY: Record<string, BellSeverity> = { critical: 'crit', high: 'warn' }

export function drsRows(recommendations: DRSRecommendation[], t: Translate): DrsRow[] {
  return recommendations.map(r => ({
    kind: 'drs' as const,
    id: `drs-${r.id}`,
    message: t('drs.recommendationNotif', {
      vm: r.vm_name,
      source: r.source_node,
      target: r.target_node
    }),
    severity: DRS_SEVERITY[r.priority] ?? 'info',
    recommendation: r
  }))
}

export function reportRows(items: ReportBellItem[]): ReportRow[] {
  return items.map(item => ({
    kind: 'report' as const,
    id: `bell-${item.taskId}`,
    severity: item.status === 'done' ? 'info' : 'warn',
    report: item
  }))
}

export interface HaBadge {
  color: string
  label: string
  level: 'healthy' | 'degraded' | 'critical'
}

/** The HA badge: members running and not in maintenance, out of the cluster size. */
export function haBadge(
  members: Array<{ name: string; state?: string }>,
  nodes: Array<{ name: string; maintenance: boolean }>,
  t: Translate
): HaBadge {
  const maintenanceNodes = new Set(nodes.filter(n => n.maintenance).map(n => n.name))
  const available = members.filter(m => m.state === 'running' && !maintenanceNodes.has(m.name)).length
  const total = members.length || 3

  if (available >= total) return { color: '#4caf50', label: t('ha.healthy', { running: available, total }), level: 'healthy' }
  if (available >= 2) return { color: '#ff9800', label: t('ha.degraded', { running: available, total }), level: 'degraded' }

  return { color: '#f44336', label: t('ha.critical', { running: available, total }), level: 'critical' }
}
