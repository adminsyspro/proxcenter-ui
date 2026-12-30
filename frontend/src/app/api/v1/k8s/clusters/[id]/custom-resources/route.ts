export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { requireK8sViewCluster } from '@/lib/k8s/requireK8sViewCluster'
import { credToInput } from '@/lib/k8s/orchestrator'
import { countCustomObjects, listCrds } from '@/lib/k8s/server/customResources'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

type Ctx = { params: Promise<{ id: string }> }

/**
 * The custom resource definitions of a cluster, as the explorer reads them:
 * group, version, kind, plural, scope, the columns each declares and how many
 * objects it has (in \`namespace\` for namespaced kinds; null when unread). Their
 * objects are read through the resources route with kind "cr:<group>/<version>/<plural>".
 */
async function handleGet(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const gate = await requireK8sViewCluster(id)
  if (!gate.ok) return gate.response
  const input = credToInput({ clusterId: id, credentialVersion: gate.cluster.credentialVersion, cred: gate.credential })
  const r = await listCrds(input)
  if (!r.ok || !r.value) {
    const status = r.errorCode === 'forbidden' ? 403 : 502
    return NextResponse.json({ error: r.errorCode ?? 'unreachable' }, { status })
  }
  const namespace = new URL(req.url).searchParams.get('namespace') || undefined
  const counts = await countCustomObjects(input, r.value.crds, namespace)
  return NextResponse.json({ ...r.value, crds: r.value.crds.map(c => ({ ...c, count: counts[c.name] ?? null })) })
}

export const GET = withPublicApiGuard("k8s-cluster-custom-resources", handleGet)
