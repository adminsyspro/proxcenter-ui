export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireK8sSharedPermission, requireK8sTenantPermission } from '@/lib/k8s/requireK8sPermission'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { getPrincipal } from '@/lib/auth/principal'
import { parseRegistryInput } from '@/lib/k8s/registries/validate'
import { listRegistries, createRegistry, recordCheck, isUniqueViolation } from '@/lib/k8s/registries/repository'
import { checkRegistry } from '@/lib/k8s/registries/check'
import { withAudit } from '@/lib/audit/withAudit'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

async function handleGet() {
  const denied = await requireK8sSharedPermission(PERMISSIONS.K8S_VIEW)
  if (denied) return denied
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return tenant.response
  return NextResponse.json({ registries: await listRegistries(tenant.tenantId) })
}

/** Saves the registry, then checks it: a registry down for now is still saved, its check says so. */
async function handlePost(req: Request) {
  const denied = await requireK8sTenantPermission(PERMISSIONS.K8S_MANAGE)
  if (denied) return denied
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return tenant.response
  const parsed = parseRegistryInput(await req.json().catch(() => null))
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 })
  const who = await getPrincipal()
  const createdBy = who.principal?.userId ?? who.principal?.creatorUserId ?? null
  let created
  try {
    created = await createRegistry(tenant.tenantId, parsed.value, createdBy)
  } catch (e) {
    if (isUniqueViolation(e)) return NextResponse.json({ error: 'name_taken' }, { status: 409 })
    throw e
  }
  const check = await checkRegistry({ ...parsed.value, secret: parsed.value.secret ?? null })
  const registry = await recordCheck(tenant.tenantId, created.id, check.ok, check.error)
  return NextResponse.json({ registry }, { status: 201 })
}

export const GET = withPublicApiGuard("k8s-registries-list", handleGet)
export const POST = withAudit({ category: 'k8s', resourceType: 'containerRegistry', resourceNameBodyField: 'name' }, withPublicApiGuard("k8s-registry-create", handlePost))
