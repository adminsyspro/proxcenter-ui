// GET /api/v1/k8s/clusters/[id]/metrics/top : the ten pods using the most CPU
// and memory now, read in the cluster's Prometheus (k8s.view).
export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { requireK8sViewCluster } from '@/lib/k8s/requireK8sViewCluster'
import { credToInput } from '@/lib/k8s/orchestrator'
import { getMetricsSource } from '@/lib/k8s/metrics/sourceRepo'
import { topPods } from '@/lib/k8s/metrics/series'

type Ctx = { params: Promise<{ id: string }> }

export async function GET(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const gate = await requireK8sViewCluster(id)
  if (!gate.ok) return gate.response
  const input = credToInput({ clusterId: id, credentialVersion: gate.cluster.credentialVersion, cred: gate.credential })
  return NextResponse.json(await topPods(input, await getMetricsSource(gate.tenantId, id)))
}
