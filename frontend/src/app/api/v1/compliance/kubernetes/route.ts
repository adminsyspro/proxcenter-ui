// GET /api/v1/compliance/kubernetes: the tenant's clusters the audit can read.
import { NextResponse } from 'next/server'
import { requireK8sCompliance } from '@/lib/k8s/audit/routeAccess'
import { listClusters } from '@/lib/k8s/repository'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET() {
  const access = await requireK8sCompliance()
  if (!access.ok) return access.response
  const clusters = await listClusters(access.tenantId)
  return NextResponse.json({ clusters: clusters.map((c: any) => ({ id: c.id, name: c.name, version: c.version ?? null, distro: c.distro ?? null })) })
}
