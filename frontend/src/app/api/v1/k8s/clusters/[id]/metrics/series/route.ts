// GET /api/v1/k8s/clusters/[id]/metrics/series?kind=&namespace=&name=&period=
// The CPU and memory of a pod or a workload over 1h, 6h, 24h or 7d, read in
// the cluster's Prometheus (k8s.view). A metrics problem (no Prometheus, no
// cAdvisor, unreachable...) is answered 200 with its code: the tab explains it.
export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { requireK8sViewCluster } from '@/lib/k8s/requireK8sViewCluster'
import { namespaceInScope } from '@/lib/k8s/namespaceScope'
import { credToInput } from '@/lib/k8s/orchestrator'
import { getMetricsSource } from '@/lib/k8s/metrics/sourceRepo'
import { podSeries, workloadSeries } from '@/lib/k8s/metrics/series'
import { checkName, isPeriod, type WorkloadKind } from '@/lib/k8s/metrics/promql'

type Ctx = { params: Promise<{ id: string }> }

const WORKLOADS: WorkloadKind[] = ['deployment', 'statefulset', 'daemonset', 'job', 'cronjob']

function validName(v: string, label: boolean): boolean {
  try {
    checkName(v, label)
    return true
  } catch {
    return false
  }
}

export async function GET(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const sp = new URL(req.url).searchParams
  const kind = sp.get('kind') ?? ''
  const namespace = sp.get('namespace') ?? ''
  const name = sp.get('name') ?? ''
  const period = sp.get('period')
  if (kind !== 'pod' && !(WORKLOADS as string[]).includes(kind)) return NextResponse.json({ error: 'invalid_kind' }, { status: 400 })
  if (!isPeriod(period)) return NextResponse.json({ error: 'invalid_period' }, { status: 400 })
  if (!validName(namespace, true) || !validName(name, false)) return NextResponse.json({ error: 'invalid_name' }, { status: 400 })
  const gate = await requireK8sViewCluster(id, { projects: true })
  if (!gate.ok) return gate.response
  if (!namespaceInScope(gate.scope, namespace)) return NextResponse.json({ error: 'forbidden' }, { status: 403 })
  const input = credToInput({ clusterId: id, credentialVersion: gate.cluster.credentialVersion, cred: gate.credential })
  const row = await getMetricsSource(gate.tenantId, id)
  const value = kind === 'pod'
    ? await podSeries(input, row, namespace, name, period)
    : await workloadSeries(input, row, kind as WorkloadKind, namespace, name, period)
  // A Prometheus shared by several clusters, read without matchers, may mix their series.
  const shared = row?.mode === 'external' && !row.matchers
  return NextResponse.json(shared ? { ...value, sharedSource: true } : value)
}
