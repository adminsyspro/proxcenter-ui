export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { requireK8sViewCluster } from '@/lib/k8s/requireK8sViewCluster'
import { namespaceTarget, perNamespace } from '@/lib/k8s/projects/scopedList'
import { listEvents } from '@/lib/k8s/orchestrator'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'
import { validObjectRef } from '@/lib/k8s/objectRef'

type Ctx = { params: Promise<{ id: string }> }

/**
 * Events of the cluster, of a namespace or of one object. A project member
 * reads those of its projects' namespaces only, one namespace at a time.
 */
async function handleGet(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const gate = await requireK8sViewCluster(id, { projects: true })
  if (!gate.ok) return gate.response

  const sp = new URL(req.url).searchParams
  if (!validObjectRef(sp.get('namespace'), sp.get('name'))) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  const base = {
    clusterId: id,
    credentialVersion: gate.cluster.credentialVersion,
    cred: gate.credential,
    involvedUid: sp.get('uid') || undefined,
    involvedName: sp.get('name') || undefined,
  }
  const target = namespaceTarget(gate.scope, sp.get('namespace') || undefined)
  if (target.denied) return NextResponse.json({ error: 'forbidden' }, { status: 403 })
  if (target.all) {
    const r = await listEvents({ ...base, namespace: sp.get('namespace') || undefined })
    if (!r.ok) return NextResponse.json({ error: 'cluster unreachable' }, { status: 502 })
    return NextResponse.json(r.value, { status: 200 })
  }
  const results = await perNamespace(target.namespaces, namespace => listEvents({ ...base, namespace }))
  if (results.some(r => !r.ok)) return NextResponse.json({ error: 'cluster unreachable' }, { status: 502 })
  const items = results.flatMap(r => r.value?.items ?? []).sort((a, b) => b.lastSeen.localeCompare(a.lastSeen))
  return NextResponse.json({ items }, { status: 200 })
}

export const GET = withPublicApiGuard("k8s-cluster-events", handleGet)
