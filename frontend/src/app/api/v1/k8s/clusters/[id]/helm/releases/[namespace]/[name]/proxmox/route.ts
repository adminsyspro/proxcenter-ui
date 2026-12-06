export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireHelmCluster, releaseTarget } from '@/lib/k8s/helm/routeAccess'
import { readReleaseProxmox } from '@/lib/k8s/helm/releaseProxmox'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

type Ctx = { params: Promise<{ id: string; namespace: string; name: string }> }

/** The Proxmox disks behind the release's volumes and the addresses of its LoadBalancer Services. */
async function handleGet(_req: Request, ctx: Ctx) {
  const { id, namespace, name } = await ctx.params
  const target = releaseTarget(namespace, name)
  if (!target.ok) return target.response
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_VIEW)
  if (!access.ok) return access.response
  try {
    return NextResponse.json(await readReleaseProxmox(access.input, access.tenantId, id, namespace, name))
  } catch {
    return NextResponse.json({ error: 'unreachable' }, { status: 502 })
  }
}

export const GET = withPublicApiGuard("k8s-helm-release-proxmox", handleGet)
