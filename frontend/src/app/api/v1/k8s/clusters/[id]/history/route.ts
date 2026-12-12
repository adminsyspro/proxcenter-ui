export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { PERMISSIONS, checkPermission } from '@/lib/rbac'
import { requireK8sViewCluster } from '@/lib/k8s/requireK8sViewCluster'
import { readHistory } from '@/lib/k8s/orchestrator'
import { actionEntry, mergeTimelineCapped } from '@/lib/k8s/server/timeline'
import { isValidNamespace } from '@/lib/k8s/workloadActions'
import { fetchStoredEvents, getEventSettings } from '@/lib/k8s/storedEvents'

type Ctx = { params: Promise<{ id: string }> }

/** Actions that change the cluster; reads (logs, health, kubeconfig export) stay out of the history. */
export const HISTORY_ACTIONS = ['create', 'update', 'delete', 'cordon', 'drain', 'restart', 'scale', 'rollback']
const AUDIT_ROWS = 1000
/** The periods the history covers, in milliseconds. */
export const HISTORY_PERIODS: Record<string, number> = { '1h': 3_600_000, '24h': 86_400_000, '7d': 7 * 86_400_000, '30d': 30 * 86_400_000 }
const DEFAULT_PERIOD = '24h'

export async function GET(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const gate = await requireK8sViewCluster(id)
  if (!gate.ok) return gate.response

  const sp = new URL(req.url).searchParams
  const raw = sp.get('namespace')
  if (raw && !isValidNamespace(raw)) return NextResponse.json({ error: 'invalid namespace' }, { status: 400 })
  const namespace = raw || undefined
  const period = sp.get('period') ?? DEFAULT_PERIOD
  if (!HISTORY_PERIODS[period]) return NextResponse.json({ error: 'invalid period' }, { status: 400 })
  const until = new Date()
  const since = new Date(until.getTime() - HISTORY_PERIODS[period])

  // Live events cover the last minutes the collector has not stored yet; the store covers the rest.
  const [cluster, stored, retention, rows, canReadAudit] = await Promise.all([
    readHistory({ clusterId: id, credentialVersion: gate.cluster.credentialVersion, cred: gate.credential, namespace }),
    fetchStoredEvents(id, since.toISOString(), until.toISOString(), namespace),
    getEventSettings(),
    prisma.auditLog.findMany({
      where: {
        tenantId: gate.tenantId,
        category: 'k8s',
        action: { in: HISTORY_ACTIONS },
        timestamp: { gte: since },
        OR: [{ resourceId: id }, { resourceId: { startsWith: `${id}/` } }],
      },
      orderBy: { timestamp: 'desc' },
      take: AUDIT_ROWS,
      select: { timestamp: true, action: true, status: true, resourceType: true, resourceId: true, resourceName: true, userEmail: true, details: true },
    }),
    checkPermission(PERMISSIONS.ADMIN_AUDIT).then(denied => denied === null),
  ])
  // A cluster that does not answer still has its stored history: only with neither is there nothing to show.
  if (!cluster.ok && !stored.ok) {
    const status = cluster.error === 'forbidden' ? 403 : 502
    return NextResponse.json({ error: cluster.error }, { status })
  }
  // Who did what is audit data: shown only to callers who may read the audit log.
  const actions = rows.map(r => actionEntry({ ...r, userEmail: canReadAudit ? r.userEmail : null }))
  const live = cluster.ok ? cluster.value!.entries : []
  const merged = mergeTimelineCapped([...live, ...stored.entries, ...actions], namespace, since.toISOString().replace(/\.\d{3}Z$/, 'Z'))
  return NextResponse.json({
    entries: merged.entries,
    partial: cluster.ok ? cluster.value!.partial : false,
    liveUnavailable: !cluster.ok,
    storedUnavailable: !stored.ok,
    truncated: merged.truncated || stored.truncated || rows.length >= AUDIT_ROWS,
    retentionDays: retention.value?.retentionDays ?? null,
    since: since.toISOString(),
    until: until.toISOString(),
  }, { status: 200 })
}
