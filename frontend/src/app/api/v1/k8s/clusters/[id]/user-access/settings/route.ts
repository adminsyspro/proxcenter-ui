export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { prisma } from '@/lib/db/prisma'
import { requireK8sClusterPermission } from '@/lib/k8s/requireK8sPermission'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { validTtlHours } from '@/lib/k8s/userAccess/plan'
import { clusterClosed } from '@/lib/k8s/userAccess/hooks'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'

type Ctx = { params: Promise<{ id: string }> }

/**
 * Turns the personal kubectl accesses of a cluster on or off, and sets how
 * long a token lives (1 to 24 hours). Off by default: an administrator of the
 * cluster decides. Turning them off takes every access out of the cluster; a
 * new lifetime applies to the tokens asked afterwards.
 */
async function handlePatch(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const denied = await requireK8sClusterPermission(PERMISSIONS.K8S_MANAGE, id)
  if (denied) return denied
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return tenant.response
  const body = (await req.json().catch(() => null)) as { enabled?: unknown; ttlHours?: unknown } | null
  const data: { userAccessEnabled?: boolean; userAccessTtlHours?: number } = {}
  if (body?.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') return NextResponse.json({ error: 'invalid_settings' }, { status: 400 })
    data.userAccessEnabled = body.enabled
  }
  if (body?.ttlHours !== undefined) {
    if (!validTtlHours(body.ttlHours)) return NextResponse.json({ error: 'invalid_ttl' }, { status: 400 })
    data.userAccessTtlHours = body.ttlHours
  }
  if (Object.keys(data).length === 0) return NextResponse.json({ error: 'invalid_settings' }, { status: 400 })
  const before = await prisma.kubernetesCluster.findFirst({ where: { id, tenantId: tenant.tenantId }, select: { name: true, userAccessEnabled: true, userAccessTtlHours: true } })
  if (!before) return NextResponse.json({ error: 'Cluster not found' }, { status: 404 })
  await prisma.kubernetesCluster.updateMany({ where: { id, tenantId: tenant.tenantId }, data })
  const revoked = data.userAccessEnabled === false && before.userAccessEnabled ? await clusterClosed(id, 'personal accesses turned off') : null
  await audit({
    action: 'update', category: 'k8s', resourceType: 'kubernetesUserAccessSettings', resourceId: id, resourceName: before.name, status: 'success',
    details: {
      from: { enabled: before.userAccessEnabled, ttlHours: before.userAccessTtlHours },
      to: { enabled: data.userAccessEnabled ?? before.userAccessEnabled, ttlHours: data.userAccessTtlHours ?? before.userAccessTtlHours },
      ...(revoked ? { revoked: revoked.checked, revokePending: revoked.failed } : {}),
    },
  })
  return NextResponse.json({
    enabled: data.userAccessEnabled ?? before.userAccessEnabled,
    ttlHours: data.userAccessTtlHours ?? before.userAccessTtlHours,
    ...(revoked ? { revoked: revoked.checked, revokePending: revoked.failed } : {}),
  })
}

export const PATCH = withAudit({ category: 'k8s', resourceType: 'kubernetesUserAccessSettings', resourceParam: 'id' }, handlePatch)
