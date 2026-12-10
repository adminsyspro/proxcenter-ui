export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireK8sTenantPermission } from '@/lib/k8s/requireK8sPermission'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { deleteTarget, isUniqueViolation, parseTargetInput, targetUsers, updateTarget } from '@/lib/backups/targets'
import { rewriteTargetSecrets } from '@/lib/k8s/etcd/targetSecrets'
import { getPrincipal } from '@/lib/auth/principal'
import { withAudit } from '@/lib/audit/withAudit'

type Ctx = { params: Promise<{ targetId: string }> }

/**
 * Changes a target; an empty secret key keeps the stored one. Every cluster
 * using it gets it at once (its S3 Secret written again); the answer names
 * those it could not reach, to apply their settings again later.
 */
async function handlePatch(req: Request, ctx: Ctx) {
  const denied = await requireK8sTenantPermission(PERMISSIONS.K8S_MANAGE)
  if (denied) return denied
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return tenant.response
  const { targetId } = await ctx.params
  const parsed = parseTargetInput(await req.json().catch(() => null), { requireSecret: false })
  if (!parsed.ok) return NextResponse.json({ error: 'invalid_target', field: parsed.error }, { status: 400 })
  try {
    const target = await updateTarget(tenant.tenantId, targetId, parsed.value!)
    if (!target) return NextResponse.json({ error: 'not_found' }, { status: 404 })
    const p = await getPrincipal()
    const clusters = await rewriteTargetSecrets(tenant.tenantId, targetId, p.ok ? (p.principal?.userId ?? null) : null)
    return NextResponse.json({ target, clusters })
  } catch (e) {
    if (isUniqueViolation(e)) return NextResponse.json({ error: 'name_taken' }, { status: 409 })
    throw e
  }
}

/** Deletes a target no cluster uses. Nothing is deleted in the bucket. */
async function handleDelete(_req: Request, ctx: Ctx) {
  const denied = await requireK8sTenantPermission(PERMISSIONS.K8S_MANAGE)
  if (denied) return denied
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return tenant.response
  const { targetId } = await ctx.params
  const users = await targetUsers(tenant.tenantId, targetId)
  if (users.length > 0) return NextResponse.json({ error: 'in_use', clusters: users }, { status: 409 })
  if (!(await deleteTarget(tenant.tenantId, targetId))) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  return NextResponse.json({ deleted: true })
}

export const PATCH = withAudit({ category: 'k8s', resourceType: 'backupTarget', resourceParam: 'targetId' }, handlePatch)
export const DELETE = withAudit({ category: 'k8s', resourceType: 'backupTarget', resourceParam: 'targetId' }, handleDelete)
