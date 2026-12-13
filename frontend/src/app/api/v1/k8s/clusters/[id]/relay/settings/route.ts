export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { prisma } from '@/lib/db/prisma'
import { requireK8sClusterPermission } from '@/lib/k8s/requireK8sPermission'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { validTtlHours } from '@/lib/k8s/userAccess/plan'
import { disableRelay, enableRelay, validRetentionDays } from '@/lib/k8s/relay/settings'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'

type Ctx = { params: Promise<{ id: string }> }

const ENABLE_STATUS = { not_found: 404, impersonate_forbidden: 409, unreachable: 502 } as const

/**
 * Turns the kubectl relay of a cluster on or off, sets how long a token
 * lives (1 to 24 hours) and how long the journal of its calls is kept (1 to
 * 365 days). Off by default: an administrator of the cluster decides.
 * Turning it on checks ProxCenter may impersonate in the cluster; turning it
 * off takes every token back and ends their open calls. A new lifetime
 * applies to the tokens handed out afterwards.
 */
async function handlePatch(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const denied = await requireK8sClusterPermission(PERMISSIONS.K8S_MANAGE, id)
  if (denied) return denied
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return tenant.response
  const body = (await req.json().catch(() => null)) as { enabled?: unknown; ttlHours?: unknown; retentionDays?: unknown } | null
  const data: { relayTtlHours?: number; relayLogRetentionDays?: number } = {}
  if (body?.enabled !== undefined && typeof body.enabled !== 'boolean') return NextResponse.json({ error: 'invalid_settings' }, { status: 400 })
  if (body?.ttlHours !== undefined) {
    if (!validTtlHours(body.ttlHours)) return NextResponse.json({ error: 'invalid_ttl' }, { status: 400 })
    data.relayTtlHours = body.ttlHours
  }
  if (body?.retentionDays !== undefined) {
    if (!validRetentionDays(body.retentionDays)) return NextResponse.json({ error: 'invalid_retention' }, { status: 400 })
    data.relayLogRetentionDays = body.retentionDays
  }
  const enabled = body?.enabled as boolean | undefined
  if (enabled === undefined && Object.keys(data).length === 0) return NextResponse.json({ error: 'invalid_settings' }, { status: 400 })

  const before = await prisma.kubernetesCluster.findFirst({
    where: { id, tenantId: tenant.tenantId },
    select: { name: true, relayEnabled: true, relayTtlHours: true, relayLogRetentionDays: true },
  })
  if (!before) return NextResponse.json({ error: 'Cluster not found' }, { status: 404 })
  const auditBase = { action: 'update' as const, category: 'k8s' as const, resourceType: 'kubernetesRelaySettings', resourceId: id, resourceName: before.name }

  if (enabled === true && !before.relayEnabled) {
    const r = await enableRelay(tenant.tenantId, id)
    if ('error' in r) {
      await audit({ ...auditBase, status: 'failure', errorMessage: r.error, details: { to: { enabled: true } } })
      return NextResponse.json({ error: r.error }, { status: ENABLE_STATUS[r.error] })
    }
  }
  const off = enabled === false && before.relayEnabled ? await disableRelay(tenant.tenantId, id) : null
  if (Object.keys(data).length > 0) await prisma.kubernetesCluster.updateMany({ where: { id, tenantId: tenant.tenantId }, data })

  const after = {
    enabled: enabled ?? before.relayEnabled,
    ttlHours: data.relayTtlHours ?? before.relayTtlHours,
    retentionDays: data.relayLogRetentionDays ?? before.relayLogRetentionDays,
  }
  await audit({
    ...auditBase, status: 'success',
    details: {
      from: { enabled: before.relayEnabled, ttlHours: before.relayTtlHours, retentionDays: before.relayLogRetentionDays },
      to: after,
      ...(off ? { revoked: off.revoked, bindingsRemoved: off.bindingsRemoved } : {}),
    },
  })
  return NextResponse.json({ ...after, ...(off ? { revoked: off.revoked, bindingsRemoved: off.bindingsRemoved } : {}) })
}

export const PATCH = withAudit({ category: 'k8s', resourceType: 'kubernetesRelaySettings', resourceParam: 'id' }, handlePatch)
