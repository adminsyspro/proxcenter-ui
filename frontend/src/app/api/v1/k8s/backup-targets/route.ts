export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireK8sTenantPermission } from '@/lib/k8s/requireK8sPermission'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { getPrincipal } from '@/lib/auth/principal'
import { createTarget, isUniqueViolation, listTargets, parseTargetInput } from '@/lib/backups/targets'
import { withAudit } from '@/lib/audit/withAudit'

/**
 * The S3 targets the tenant keeps its Kubernetes backups in, without their
 * secret keys. For whoever manages Kubernetes: a target holds where every
 * cluster's backups go.
 */
async function handleGet() {
  const denied = await requireK8sTenantPermission(PERMISSIONS.K8S_MANAGE)
  if (denied) return denied
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return tenant.response
  return NextResponse.json({ targets: await listTargets(tenant.tenantId) }, { headers: { 'Cache-Control': 'no-store' } })
}

export const GET = handleGet

/** Declares a target. Its keys are checked with POST ./test first, by the dialog. */
async function handlePost(req: Request) {
  const denied = await requireK8sTenantPermission(PERMISSIONS.K8S_MANAGE)
  if (denied) return denied
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return tenant.response
  const parsed = parseTargetInput(await req.json().catch(() => null), { requireSecret: true })
  if (!parsed.ok) return NextResponse.json({ error: 'invalid_target', field: parsed.error }, { status: 400 })
  const who = await getPrincipal()
  const createdBy = who.ok ? (who.principal?.userId ?? null) : null
  try {
    return NextResponse.json({ target: await createTarget(tenant.tenantId, parsed.value!, createdBy) }, { status: 201 })
  } catch (e) {
    if (isUniqueViolation(e)) return NextResponse.json({ error: 'name_taken' }, { status: 409 })
    throw e
  }
}

export const POST = withAudit({ category: 'k8s', resourceType: 'backupTarget', resourceNameBodyField: 'name' }, handlePost)
