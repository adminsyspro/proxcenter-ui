// GET /api/v1/k8s/clusters/[id]/infra/volumes (k8s.view)
// The volumes the Proxmox CSI driver made, for the cluster deletion window:
// they survive the node VMs and can be deleted with the cluster.
export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireHelmCluster } from '@/lib/k8s/helm/routeAccess'
import { detectInfra } from '@/lib/k8s/infra/detect'
import { getBricks } from '@/lib/k8s/infra/repo'

type Ctx = { params: Promise<{ id: string }> }

export async function GET(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_VIEW)
  if (!access.ok) return access.response
  try {
    const d = await detectInfra(access.input, await getBricks(access.tenantId, id))
    return NextResponse.json({ volumes: d.csiVolumes })
  } catch {
    return NextResponse.json({ error: 'unreachable' }, { status: 502 })
  }
}
