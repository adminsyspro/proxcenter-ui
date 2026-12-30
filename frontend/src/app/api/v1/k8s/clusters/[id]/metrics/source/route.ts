// /api/v1/k8s/clusters/[id]/metrics/source
// Where the cluster's metrics are read: automatic (the cluster's Prometheus
// found by its labels), a Service of the cluster, or an external Prometheus
// with its token. GET (k8s.view) shows it without the token and lists the
// cluster's Prometheus Services; PUT saves, DELETE goes back to automatic
// (k8s.manage); ./test tries what is typed. The token never comes back.
export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { CoreV1Api } from '@kubernetes/client-node'
import { PERMISSIONS, getRBACContext } from '@/lib/rbac'
import { requireHelmCluster } from '@/lib/k8s/helm/routeAccess'
import { buildKubeClient } from '@/lib/k8s/server/client'
import { prometheusTarget, withDeadline } from '@/lib/k8s/server/integrations'
import { deleteMetricsSource, getMetricsSource, saveMetricsSource, toView, validMetricsSourceInput } from '@/lib/k8s/metrics/sourceRepo'
import { clearSourceCache } from '@/lib/k8s/metrics/client'
import { withAudit } from '@/lib/audit/withAudit'

type Ctx = { params: Promise<{ id: string }> }

const AUDIT = { category: 'k8s', resourceType: 'kubernetesMetricsSource', resourceParam: 'id' } as const

/** The cluster's Services that look like a Prometheus: its labels' port, or 9090. */
async function candidates(input: Parameters<typeof buildKubeClient>[0]): Promise<{ namespace: string; name: string; port: number }[]> {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return []
  try {
    const list: any = await withDeadline(built.makeApiClient(CoreV1Api).listServiceForAllNamespaces({ limit: 500 }))
    const out: { namespace: string; name: string; port: number }[] = []
    for (const svc of list?.items ?? []) {
      // prometheusTarget picks 9090, else a port named http/web; a web port only counts on a Service named after Prometheus.
      const t = prometheusTarget(svc)
      if (t && typeof t.port === 'number' && (t.port === 9090 || /prometheus/i.test(t.service))) {
        out.push({ namespace: t.namespace, name: t.service, port: t.port })
      }
    }
    return out
  } catch {
    return []
  }
}

async function handleGet(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_VIEW)
  if (!access.ok) return access.response
  const [row, found] = await Promise.all([getMetricsSource(access.tenantId, id), candidates(access.input)])
  return NextResponse.json({ source: toView(row), candidates: found })
}

async function handlePut(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const parsed = validMetricsSourceInput(await req.json().catch(() => null))
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 })
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_MANAGE)
  if (!access.ok) return access.response
  const principal = (await getRBACContext())?.principal
  const updatedBy = principal?.userEmail || (principal?.tokenId ? `API token ${principal.tokenId}` : 'unknown')
  const source = await saveMetricsSource(access.tenantId, id, parsed.value, updatedBy)
  clearSourceCache(id)
  return NextResponse.json({ source })
}

async function handleDelete(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_MANAGE)
  if (!access.ok) return access.response
  await deleteMetricsSource(access.tenantId, id)
  clearSourceCache(id)
  return NextResponse.json({ source: toView(null) })
}

export const GET = handleGet
export const PUT = withAudit({ ...AUDIT, action: 'update' }, handlePut)
export const DELETE = withAudit({ ...AUDIT, action: 'delete' }, handleDelete)
