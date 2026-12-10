export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS, checkPermission } from '@/lib/rbac'
import { requireHelmCluster, readFailure } from '@/lib/k8s/helm/routeAccess'
import { listResources } from '@/lib/k8s/server/resources'
import { resolveNodeBackups } from '@/lib/k8s/server/nodeBackups'
import { CSI_DRIVER } from '@/lib/k8s/infra/bricks'

type Ctx = { params: Promise<{ id: string }> }

/**
 * Whether the Proxmox VMs behind the cluster's nodes are backed up, and how
 * many persistent volumes are Proxmox disks those backups leave out (the CSI
 * driver attaches them with backup=0). For whoever sees the whole cluster and
 * the backups.
 */
async function handleGet(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_VIEW)
  if (!access.ok) return access.response
  const denied = await checkPermission(PERMISSIONS.BACKUP_VIEW)
  if (denied) return denied
  const [nodes, pvs] = await Promise.all([listResources(access.input, 'node'), listResources(access.input, 'pv')])
  if (!nodes.ok || !nodes.value) return readFailure(nodes.errorCode)
  const report = await resolveNodeBackups(access.tenantId, id, nodes.value.items.map(n => n.name))
  // An unreadable volume list hides the note rather than failing the card.
  const csiVolumes = pvs.ok && pvs.value ? pvs.value.items.filter(pv => pv.summary.driver === CSI_DRIVER).length : 0
  return NextResponse.json({ ...report, csiVolumes }, { headers: { 'Cache-Control': 'no-store' } })
}

export const GET = handleGet
