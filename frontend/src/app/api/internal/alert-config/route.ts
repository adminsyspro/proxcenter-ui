export const dynamic = 'force-dynamic'
import { NextResponse } from 'next/server'

import { constantTimeStringEqual } from '@/lib/crypto/constantTime'
import { prisma } from '@/lib/db/prisma'
import { getSetting } from '@/lib/db/settings'
import { DEFAULT_TENANT_ID } from '@/lib/tenant'

export const runtime = 'nodejs'

const DEFAULT_THRESHOLDS = {
  cpu_warning: 80,
  cpu_critical: 90,
  memory_warning: 80,
  memory_critical: 90,
  storage_warning: 80,
  storage_critical: 90,
  snapshot_max_age_days: 7,
  // Stale-snapshot exclude regex (discussion #875), a string the Go side compiles.
  snapshot_exclude_pattern: '',
  // Recovery hysteresis (#551) — see the settings route for the rationale.
  recovery_margin: 5,
  recovery_confirmations: 3,
  // Ceph OSD latency and replication RPO grace (#721), see the settings route.
  // All three are float64 on the Go side, so they must NOT be truncated below.
  osd_latency_warning: 0,
  osd_latency_critical: 250,
  // Per-host Ceph noout (ui#1164), see the settings route. Whole hours and
  // minutes on the Go side, hence their place in INT_THRESHOLD_KEYS.
  ceph_noout_max_hours: 8,
  ceph_noout_orphan_minutes: 30,
  // Ceph stretch cluster (ui#1679), see the settings route. 0/1 switch.
  ceph_stretch_alerts: 1,
  replication_rpo_grace_percent: 25,
  replication_failure_alerts: 1,
  // Guest disk latency (#881), see the settings route. The window is a whole
  // number of minutes on the Go side, hence its place in INT_THRESHOLD_KEYS.
  disk_latency_warning: 0,
  disk_latency_critical: 100,
  disk_latency_window_minutes: 5,
  // Peak check, float64 on the Go side like the average thresholds.
  disk_latency_peak_warning: 0,
  disk_latency_peak_critical: 500,
  disk_latency_retention_days: 7,
  ceph_metrics_retention_days: 30,
  disk_latency_collection: 1,
  // Metrics collection cadence in seconds (#881), an int on the Go side too.
  metrics_interval_seconds: 60,
  // Days of metrics collections kept (#1129), an int on the Go side.
  metrics_retention_days: 14,
  // Backup coverage (roadmap#48), see the settings route. Hours are an int.
  backup_coverage_grace_hours: 24,
  backup_coverage_exclude_tag: 'no-backup',
  // 0/1 switch, float64 on the Go side like replication_failure_alerts.
  backup_coverage_alerts: 0,
  // sFlow telemetry (roadmap#52), see the settings route. The two delays are
  // ints on the Go side, hence their place in INT_THRESHOLD_KEYS.
  sflow_telemetry_alerts: 1,
  sflow_telemetry_timeout_seconds: 0,
  sflow_telemetry_grace_seconds: 300,
}

type Thresholds = typeof DEFAULT_THRESHOLDS

// Fields the Go orchestrator decodes as int (see backend AlertThresholds).
// A fractional value here makes the configsync JSON decode fail and the worker
// rejects the entire payload, leaving thresholds and silences silently stale.
const INT_THRESHOLD_KEYS: ReadonlySet<keyof Thresholds> = new Set([
  'snapshot_max_age_days',
  'recovery_confirmations',
  'disk_latency_window_minutes',
  'disk_latency_retention_days',
  'ceph_metrics_retention_days',
  'metrics_interval_seconds',
  'metrics_retention_days',
  'backup_coverage_grace_hours',
  'sflow_telemetry_timeout_seconds',
  'sflow_telemetry_grace_seconds',
  'ceph_noout_max_hours',
  'ceph_noout_orphan_minutes',
])

function coerceThresholds(raw: unknown): Thresholds {
  const t: Record<string, number | string> = { ...DEFAULT_THRESHOLDS }
  if (!raw || typeof raw !== 'object') return t as Thresholds
  const obj = raw as Record<string, unknown>
  for (const key of Object.keys(DEFAULT_THRESHOLDS) as (keyof Thresholds)[]) {
    const v = obj[key]
    if (typeof DEFAULT_THRESHOLDS[key] === 'string') {
      if (typeof v === 'string') t[key] = v.trim()
      continue
    }
    if (typeof v !== 'number' || !Number.isFinite(v)) continue
    t[key] = INT_THRESHOLD_KEYS.has(key) ? Math.trunc(v) : v
  }
  return t as Thresholds
}

/**
 * GET /api/v1/internal/alert-config
 *
 * Consolidated config endpoint consumed by the Go orchestrator's configsync
 * worker (issue #359). It pulls the current alert thresholds and the active
 * silence set every 30s so the orchestrator no longer relies on the frontend
 * pushing changes synchronously (the old PUT best-effort push was racy and
 * silently dropped writes on a cold orchestrator).
 *
 * Auth: shared X-API-Key matching process.env.ORCHESTRATOR_API_KEY. A missing
 * or empty env var always denies — we never want a misconfigured deployment
 * to expose this endpoint without a key.
 *
 * Tenant scope: optional X-Tenant-ID header (default: provider tenant
 * `default`). Phase B keeps the orchestrator single-tenant, but the header
 * is wired through now to avoid a breaking change later.
 *
 * Body excludes expired silences (server-side OR filter) — the orchestrator
 * does not need to re-evaluate `silenced_until` on the wire and a stale row
 * was previously the only way to "unsilence by inaction".
 *
 * Cache-Control is `no-store` because thresholds and silences must propagate
 * within the 30s poll cycle; an upstream proxy caching this response would
 * pin alerting to a frozen state.
 */
export async function GET(req: Request) {
  const expectedKey = process.env.ORCHESTRATOR_API_KEY
  const providedKey = req.headers.get('X-API-Key')

  if (!expectedKey || !providedKey || !constantTimeStringEqual(providedKey, expectedKey)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }

  const tenantId = req.headers.get('X-Tenant-ID') || DEFAULT_TENANT_ID

  try {
    const storedThresholds = await getSetting<unknown>('alert_thresholds', tenantId)
    const thresholds = coerceThresholds(storedThresholds)

    const now = new Date()
    const silenceRows = await prisma.alertSilence.findMany({
      where: {
        tenantId,
        OR: [
          { silencedUntil: null },
          { silencedUntil: { gt: now } },
        ],
      },
      select: { fingerprint: true, silencedUntil: true },
    })

    const silences = silenceRows.map(s => ({
      fingerprint: s.fingerprint,
      silenced_until: s.silencedUntil ? s.silencedUntil.toISOString() : null,
    }))

    return NextResponse.json(
      {
        thresholds,
        silences,
        generated_at: now.toISOString(),
      },
      { headers: { 'Cache-Control': 'no-store' } },
    )
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : 'internal error'
    console.error('[internal/alert-config] GET error:', msg)
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}
