// POST /api/v1/compliance/report-jobs  { frameworkId, connectionId }
// Starts a framework report in the background and answers at once (202). The
// browser follows it on /api/v1/compliance/report-jobs/[jobId] and downloads
// the PDF from .../download once it is ready (lib/compliance/report/reportJobs).
import { NextResponse } from 'next/server'

import { getPrincipal, rejectionToResponse } from '@/lib/auth/principal'
import { getHardeningData } from '@/lib/compliance/collectionCache'
import { buildFrameworkReportPdf } from '@/lib/compliance/report/buildFrameworkReport'
import { listRiskAcceptances } from '@/lib/compliance/riskAcceptance'
import {
  E_TOO_MANY_REPORT_JOBS,
  MAX_REPORT_JOBS_PER_OWNER,
  publicReportJob,
  reportJobOwnerKey,
  startReportJob,
} from '@/lib/compliance/report/reportJobs'
import { resolveReportRequest } from '@/lib/compliance/report/reportRequest'
import { resolveReportBranding } from '@/lib/reporting/reportBranding'
import { runWithBackgroundTenant } from '@/lib/tenant/background'
import { safeLog } from '@/lib/log/sanitize'
import { withAudit } from '@/lib/audit/withAudit'
import { findFramework } from '@/lib/compliance/frameworks'
import { requireAuditedCluster } from '@/lib/k8s/audit/routeAccess'
import { auditCluster, listClusterAcceptances } from '@/lib/k8s/audit/service'
import { buildK8sFrameworkReportPdf } from '@/lib/k8s/audit/report'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** The caller the job belongs to: a session user or an API token. */
async function callerKey(): Promise<{ key: string } | { response: Response }> {
  const principal = await getPrincipal()
  if (principal.ok === false) return { response: rejectionToResponse(principal.rejection) }
  const key = principal.principal ? reportJobOwnerKey(principal.principal) : null
  if (!key) return { response: NextResponse.json({ error: 'Not authenticated' }, { status: 401 }) }
  return { key }
}

/** A Kubernetes cluster's report: its audit set against the framework, the CIS Kubernetes Benchmark included. */
async function startClusterReport(frameworkId: string | null, clusterId: string): Promise<Response> {
  const access = await requireAuditedCluster(clusterId)
  if (!access.ok) return access.response
  if (!frameworkId || !findFramework(frameworkId)) return NextResponse.json({ error: 'unknown framework' }, { status: 400 })
  const owner = await callerKey()
  if ('response' in owner) return owner.response
  // Read inside the request: both need its tenant, which the job no longer has.
  const branding = await resolveReportBranding()
  const { tenantId, cluster, input } = access
  const job = startReportJob({
    tenantId,
    ownerKey: owner.key,
    frameworkId,
    targetKind: 'cluster',
    connectionId: cluster.id,
    connectionName: cluster.name,
    run: () => runWithBackgroundTenant(tenantId, async () => {
      const entry = await auditCluster(tenantId, input)
      if ('errorCode' in entry) return { ok: false as const, error: `cluster unreadable: ${entry.errorCode}` }
      const acceptances = await listClusterAcceptances(tenantId, cluster.id)
      return buildK8sFrameworkReportPdf({ frameworkId, clusterName: cluster.name, entry, acceptances, branding })
    }),
  })
  return NextResponse.json({ data: publicReportJob(job) }, { status: 202 })
}

async function handlePost(req: Request) {
  try {
    const body = await req.json().catch(() => ({}))
    const frameworkId = typeof body?.frameworkId === 'string' ? body.frameworkId : null
    const connectionId = typeof body?.connectionId === 'string' ? body.connectionId : null
    const clusterId = typeof body?.clusterId === 'string' ? body.clusterId : null
    if (clusterId) return await startClusterReport(frameworkId, clusterId)

    // Every guard of the synchronous report, before anything is started.
    const request = await resolveReportRequest(frameworkId, connectionId)
    if ('response' in request) return request.response

    const owner = await callerKey()
    if ('response' in owner) return owner.response
    const ownerKey = owner.key

    // Read inside the request: both need its tenant, which the job no longer has.
    const branding = await resolveReportBranding()
    const { tenantId } = request

    const job = startReportJob({
      tenantId,
      ownerKey,
      frameworkId: request.frameworkId,
      connectionId: request.connectionId,
      connectionName: request.conn.name ?? request.connectionId,
      run: () => runWithBackgroundTenant(tenantId, async () => {
        const { data } = await getHardeningData({
          tenantId,
          connectionId: request.connectionId,
          conn: request.conn,
          sshEnabled: request.sshEnabled,
        })

        return buildFrameworkReportPdf({
          frameworkId: request.frameworkId,
          connectionId: request.connectionId,
          connectionName: request.conn.name,
          data,
          acceptances: await listRiskAcceptances(tenantId, request.connectionId),
          branding,
        })
      }),
    })

    return NextResponse.json({ data: publicReportJob(job) }, { status: 202 })
  } catch (e: any) {
    if (e?.message === E_TOO_MANY_REPORT_JOBS) {
      return NextResponse.json(
        { error: `At most ${MAX_REPORT_JOBS_PER_OWNER} reports can be generated at the same time.`, code: E_TOO_MANY_REPORT_JOBS },
        { status: 429 },
      )
    }
    console.error('[compliance/report-jobs] Error:', safeLog(e?.message))

    return NextResponse.json({ error: e?.message || 'Internal server error' }, { status: 500 })
  }
}

// Audited: who exported which compliance report of which connection.
export const POST = withAudit({ category: 'security', action: 'create', resourceType: 'compliance_report' }, handlePost)
