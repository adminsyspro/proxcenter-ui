export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireHelmCluster, readFailure } from '@/lib/k8s/helm/routeAccess'
import { listResources } from '@/lib/k8s/server/resources'
import { resolveNodeVms } from '@/lib/k8s/server/nodeVms'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

type Ctx = { params: Promise<{ id: string }> }

/** The Proxmox VM behind each node of the cluster, for the overview's history graphs. */
async function handleGet(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_VIEW)
  if (!access.ok) return access.response
  const nodes = await listResources(access.input, 'node')
  if (!nodes.ok || !nodes.value) return readFailure(nodes.errorCode)
  return NextResponse.json(await resolveNodeVms(access.tenantId, id, nodes.value.items.map(n => n.name)))
}

export const GET = withPublicApiGuard("k8s-node-vms", handleGet)
