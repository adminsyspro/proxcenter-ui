export const dynamic = 'force-dynamic'
import { NextResponse } from 'next/server'

import { getSetting, setSetting } from '@/lib/db/settings'
import { checkPermission, PERMISSIONS } from '@/lib/rbac'
import { DEFAULT_TENANT_ID, getCurrentTenantId } from '@/lib/tenant'
import { alertsApi, parseOrchestratorError } from '@/lib/orchestrator/client'
import { demoResponse } from '@/lib/demo/demo-api'
import { DEFAULT_COVERAGE_SETTINGS, normalizeExcludeTag, normalizeGraceHours } from '@/lib/backups/coverage'
import { withAudit } from '@/lib/audit/withAudit'

export const runtime = 'nodejs'

const DEFAULT_THRESHOLDS = {
  cpu_warning: 80,
  cpu_critical: 90,
  memory_warning: 80,
  memory_critical: 90,
  storage_warning: 80,
  storage_critical: 90,
  snapshot_max_age_days: 7,
  // RE2 regex, evaluated by the orchestrator, naming the VMs and snapshots the
  // stale-snapshot check leaves alone, e.g. `(?i)replica` for Veeam replicas
  // and their VeeamRP restore points (discussion #875). Empty excludes nothing.
  snapshot_exclude_pattern: '',
  // Hysteresis before an alert is declared resolved (#551): how far below the
  // warning threshold the metric must fall, and for how many consecutive
  // collections. Without it, a value oscillating around the threshold emits a
  // firing and a recovery notification every minute.
  recovery_margin: 5,
  recovery_confirmations: 3,
  // Ceph OSD commit/apply latency in milliseconds (#721). 0 disables the whole
  // OSD latency check, mirroring the snapshot_max_age_days convention.
  osd_latency_warning: 0,
  osd_latency_critical: 250,
  // Per-host Ceph noout left behind (ui#1164). Hours a flag set on a CRUSH
  // host may stay before it is reported, and minutes a flag may exist while
  // no node of the cluster is in maintenance (set by hand, or a maintenance
  // left without removing it). 0 disables each check on its own.
  ceph_noout_max_hours: 8,
  ceph_noout_orphan_minutes: 30,
  // Ceph stretch cluster degraded, recovering or without its tie-breaker
  // (ui#1679). 0/1 switch, float64 on the Go side. Says nothing on a cluster
  // that is not in stretch mode.
  ceph_stretch_alerts: 1,
  // Guest disk latency in milliseconds, derived from QEMU block statistics
  // (#881). 0 disables the check like the OSD one; the window is how long a
  // disk or storage must stay above a threshold before it alerts.
  disk_latency_warning: 0,
  disk_latency_critical: 100,
  disk_latency_window_minutes: 5,
  // The peak check (#881 follow-up) compares the worst collection interval of
  // the same window, the spikes an average smooths out. 0 disables it on its
  // own, whatever the average check does.
  disk_latency_peak_warning: 0,
  disk_latency_peak_critical: 500,
  // Days of per-disk latency history kept for the charts, and the collection
  // switch itself (1 = on): one PVE call per running VM per collection.
  disk_latency_retention_days: 7,
  // Days of Ceph cockpit history kept (Enterprise), an int on the Go side.
  ceph_metrics_retention_days: 30,
  disk_latency_collection: 1,
  // Days of metrics collections kept (#1129): what the dashboard top consumers
  // and charts can look back on. The orchestrator prunes older rows.
  metrics_retention_days: 14,
  // Seconds between two metrics collections of the orchestrator (#881), the
  // cadence every resource alert and recovery confirmation counts in. The
  // config.yaml value is only the starting point; 30 s to 10 min.
  metrics_interval_seconds: 60,
  // Tolerance above a replication job's own RPO target before its last
  // successful sync is considered late, as a percentage of that target (#721).
  // 0 disables the replication alerts.
  replication_rpo_grace_percent: 25,
  // Alert when a replication job errors out (#721). 0 disables, 1 enables.
  // Independent from the RPO grace above: an operator can want to hear about a
  // job that failed outright without hearing about one that merely drifted.
  replication_failure_alerts: 1,
  // Backup coverage (roadmap#48): hours a new guest may stay out of every
  // backup job before it is reported, and the PVE tag that opts a guest out.
  // Read by the coverage list today, pushed with the rest so the orchestrator
  // can raise the matching alert with the same settings.
  backup_coverage_grace_hours: DEFAULT_COVERAGE_SETTINGS.graceHours,
  backup_coverage_exclude_tag: DEFAULT_COVERAGE_SETTINGS.excludeTag,
  // 1 = the orchestrator raises one alert per uncovered guest and resolves it
  // once covered. Off by default: a fleet without jobs would alert on every guest.
  backup_coverage_alerts: 0,
  // sFlow telemetry (roadmap#52): 1 = one alert per configured node the
  // collector stops hearing from, resolved when its datagrams return. On by
  // default: it only concerns nodes the operator configured sFlow on.
  sflow_telemetry_alerts: 1,
  // Seconds a reporting agent may stay silent before it is missing; 0 derives
  // it from the agent's counter polling interval (4 polls, at least 2 min).
  sflow_telemetry_timeout_seconds: 0,
  // Seconds a freshly configured agent, or every agent after a collector
  // restart, may stay silent before it is missing.
  sflow_telemetry_grace_seconds: 300,
}

type Thresholds = typeof DEFAULT_THRESHOLDS

function coerceThresholds(raw: any): Thresholds {
  const t: Record<string, number | string> = { ...DEFAULT_THRESHOLDS }
  if (!raw || typeof raw !== 'object') return t as Thresholds
  for (const key of Object.keys(DEFAULT_THRESHOLDS) as (keyof Thresholds)[]) {
    const v = raw[key]
    if (typeof DEFAULT_THRESHOLDS[key] === 'string') {
      if (typeof v === 'string') t[key] = v.trim()
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      t[key] = v
    }
  }
  // The coverage settings are an int and a PVE tag: a fraction or a value PVE
  // would refuse as a tag falls back to a usable setting instead.
  t.backup_coverage_grace_hours = normalizeGraceHours(t.backup_coverage_grace_hours)
  t.backup_coverage_exclude_tag = normalizeExcludeTag(t.backup_coverage_exclude_tag) ?? DEFAULT_COVERAGE_SETTINGS.excludeTag
  // Whole seconds for the Go side (int fields), never negative.
  t.sflow_telemetry_timeout_seconds = Math.max(0, Math.trunc(t.sflow_telemetry_timeout_seconds as number))
  t.sflow_telemetry_grace_seconds = Math.max(0, Math.trunc(t.sflow_telemetry_grace_seconds as number))
  // Whole hours and minutes for the Go side too, never negative (ui#1164).
  t.ceph_noout_max_hours = Math.max(0, Math.trunc(t.ceph_noout_max_hours as number))
  t.ceph_noout_orphan_minutes = Math.max(0, Math.trunc(t.ceph_noout_orphan_minutes as number))
  // Days of metrics history the orchestrator keeps (#1129), the bounds of the
  // settings field: a request outside them would purge the whole history.
  t.metrics_retention_days = Math.min(365, Math.max(1, Math.trunc(t.metrics_retention_days as number)))
  // Same bounds for the Ceph cockpit history (Enterprise).
  t.ceph_metrics_retention_days = Math.min(365, Math.max(1, Math.trunc(t.ceph_metrics_retention_days as number)))
  return t as Thresholds
}

/**
 * GET /api/v1/settings/alerts/thresholds
 * Reads thresholds from local SQLite. Works in Community (no orchestrator needed).
 */
export async function GET(req: Request) {
  const demo = demoResponse(req)
  if (demo) return demo

  try {
    const denied = await checkPermission(PERMISSIONS.ADMIN_SETTINGS)
    if (denied) return denied

    const tenantId = await getCurrentTenantId()
    const stored = await getSetting<any>('alert_thresholds', tenantId)
    return NextResponse.json(coerceThresholds(stored))
  } catch (error: any) {
    console.error('[settings/alerts/thresholds] GET error:', error)
    return NextResponse.json(
      { error: error?.message || 'Failed to fetch thresholds' },
      { status: 500 }
    )
  }
}

/**
 * PUT /api/v1/settings/alerts/thresholds
 * Writes thresholds to local SQLite. Also best-effort pushes to orchestrator
 * when ORCHESTRATOR_URL is configured (Enterprise), so orchestrator-driven
 * real-time monitoring stays in sync.
 */
async function handlePut(req: Request) {
  const demo = demoResponse(req)
  if (demo) return demo

  try {
    const denied = await checkPermission(PERMISSIONS.ADMIN_SETTINGS)
    if (denied) return denied

    const body = await req.json()
    const thresholds = coerceThresholds(body)
    const tenantId = await getCurrentTenantId()

    // The orchestrator is shared by every tenant and its config sync reads the
    // provider's thresholds: only the provider tenant may push them, or a
    // tenant admin could reset the cadence or purge everyone's metrics history.
    if (process.env.ORCHESTRATOR_URL && tenantId === DEFAULT_TENANT_ID) {
      try {
        await alertsApi.updateThresholds(thresholds)
      } catch (e) {
        // Only the orchestrator can judge the RE2 exclude pattern: a JS RegExp
        // rejects `(?i)` and accepts the lookaheads RE2 refuses. Its 400 is the
        // answer the user needs, and nothing is stored on this side either.
        const orchError = parseOrchestratorError(e)
        if (orchError?.status === 400) {
          return NextResponse.json({ error: orchError.message }, { status: 400 })
        }
        console.warn('[settings/alerts/thresholds] orchestrator sync failed:', e)
      }
    }

    await setSetting('alert_thresholds', tenantId, thresholds)

    return NextResponse.json(thresholds)
  } catch (error: any) {
    console.error('[settings/alerts/thresholds] PUT error:', error)
    return NextResponse.json(
      { error: error?.message || 'Failed to update thresholds' },
      { status: 500 }
    )
  }
}

export const PUT = withAudit({ category: 'settings', resourceType: 'threshold' }, handlePut)
