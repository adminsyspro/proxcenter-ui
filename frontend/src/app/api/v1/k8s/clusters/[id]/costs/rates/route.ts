// /api/v1/k8s/clusters/[id]/costs/rates
// The cluster's prices set in ProxCenter, applied to the quantities OpenCost
// measures: read (with the capacity of the Proxmox hosts running the cluster,
// from the inventory cache, to prefill the from-a-server calculation), save,
// and reset to OpenCost's own prices. Nothing is written into the cluster.
export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS, getRBACContext } from '@/lib/rbac'
import { prisma } from '@/lib/db/prisma'
import { requireHelmCluster } from '@/lib/k8s/helm/routeAccess'
import { getTenantInventoriesFromCache } from '@/lib/cache/inventoryCache'
import { hostCapacity, parseRatesInput } from '@/lib/k8s/costs/rates'
import { deleteClusterRates, getClusterRates, saveClusterRates } from '@/lib/k8s/costs/ratesRepo'
import { withAudit } from '@/lib/audit/withAudit'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

type Ctx = { params: Promise<{ id: string }> }

async function handleGet(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_VIEW)
  if (!access.ok) return access.response
  const [rates, members] = await Promise.all([
    getClusterRates(access.tenantId, id),
    prisma.kubernetesClusterNode.findMany({ where: { clusterId: id }, select: { connectionId: true, vmid: true } }),
  ])
  const inventories = getTenantInventoriesFromCache(access.tenantId).flatMap(inv => inv.clusters ?? [])
  return NextResponse.json({ rates, capacity: hostCapacity(members, inventories) })
}

async function handlePut(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const parsed = parseRatesInput(await req.json().catch(() => null))
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 })
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_MANAGE)
  if (!access.ok) return access.response
  // The name kept with the prices: the signed-in user, or the API token.
  const principal = (await getRBACContext())?.principal
  const updatedBy = principal?.userEmail || (principal?.tokenId ? `API token ${principal.tokenId}` : 'unknown')
  const saved = await saveClusterRates(access.tenantId, id, parsed.rates, parsed.basis, updatedBy)
  return NextResponse.json({ rates: saved })
}

async function handleDelete(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_MANAGE)
  if (!access.ok) return access.response
  const removed = await deleteClusterRates(access.tenantId, id)
  if (!removed) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  return NextResponse.json({ success: true })
}

const AUDIT = { category: 'k8s', resourceType: 'kubernetesCostRates', resourceParam: 'id' } as const

export const GET = withPublicApiGuard("k8s-cost-rates", handleGet)
export const PUT = withAudit({ ...AUDIT, action: 'update' }, withPublicApiGuard("k8s-cost-rates-save", handlePut))
export const DELETE = withAudit({ ...AUDIT, action: 'delete' }, withPublicApiGuard("k8s-cost-rates-reset", handleDelete))
