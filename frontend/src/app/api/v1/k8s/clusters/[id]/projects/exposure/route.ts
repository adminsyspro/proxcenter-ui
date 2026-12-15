export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireK8sClusterPermission } from '@/lib/k8s/requireK8sPermission'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { getMemberExposure, parseMemberExposure, setMemberExposure } from '@/lib/k8s/projects/exposure'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'

type Ctx = { params: Promise<{ id: string }> }

/**
 * Which Service exposures (NodePort, LoadBalancer) the members of the
 * cluster's projects may ask for when they deploy through ProxCenter.
 * k8s.manage on the whole cluster: a project member never changes it.
 */
async function handlePatch(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const denied = await requireK8sClusterPermission(PERMISSIONS.K8S_MANAGE, id)
  if (denied) return denied
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return tenant.response
  const value = parseMemberExposure(await req.json().catch(() => null))
  if (!value) return NextResponse.json({ error: 'invalid_request' }, { status: 400 })
  const before = await getMemberExposure(tenant.tenantId, id)
  const saved = await setMemberExposure(tenant.tenantId, id, value)
  if (!saved) return NextResponse.json({ error: 'Cluster not found' }, { status: 404 })
  await audit({
    action: 'update', category: 'k8s', resourceType: 'kubernetesCluster', resourceId: id, status: 'success',
    details: { memberExposure: value, before },
  })
  return NextResponse.json({ memberExposure: value })
}

export const PATCH = withAudit({ category: 'k8s', resourceType: 'kubernetesCluster', resourceParam: 'id' }, handlePatch)
