export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireRegistry } from '@/lib/k8s/registries/routeAccess'
import { parseRegistryInput } from '@/lib/k8s/registries/validate'
import { updateRegistry, deleteRegistry, recordCheck, connOf, isUniqueViolation } from '@/lib/k8s/registries/repository'
import { checkRegistry } from '@/lib/k8s/registries/check'
import { withAudit } from '@/lib/audit/withAudit'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

type Ctx = { params: Promise<{ id: string }> }

/** An empty secret keeps the stored one; `clearSecret: true` removes it. */
async function handlePatch(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const access = await requireRegistry(id, PERMISSIONS.K8S_MANAGE)
  if (!access.ok) return access.response
  const parsed = parseRegistryInput(await req.json().catch(() => null), { update: true, hadSecret: !!access.row.secretEnc })
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 })
  try {
    await updateRegistry(access.tenantId, id, parsed.value)
  } catch (e) {
    if (isUniqueViolation(e)) return NextResponse.json({ error: 'name_taken' }, { status: 409 })
    throw e
  }
  // What was not sent is what is stored: the secret, and the CA when kept.
  const stored = connOf(access.row)
  const v = parsed.value
  const check = await checkRegistry({
    kind: v.kind,
    apiUrl: v.apiUrl,
    registryHost: v.registryHost,
    namespace: v.namespace,
    username: v.username,
    secret: v.secret === undefined ? stored.secret : v.secret,
    caDataPem: v.caDataPem === undefined ? stored.caDataPem : v.caDataPem,
    insecureSkipTlsVerify: v.insecureSkipTlsVerify,
  })
  const registry = await recordCheck(access.tenantId, id, check.ok, check.error)
  return NextResponse.json({ registry })
}

async function handleDelete(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const access = await requireRegistry(id, PERMISSIONS.K8S_MANAGE)
  if (!access.ok) return access.response
  await deleteRegistry(access.tenantId, id)
  return NextResponse.json({ ok: true })
}

export const PATCH = withAudit({ category: 'k8s', resourceType: 'containerRegistry', resourceParam: 'id' }, withPublicApiGuard("k8s-registry-update", handlePatch))
export const DELETE = withAudit({ category: 'k8s', resourceType: 'containerRegistry', resourceParam: 'id' }, withPublicApiGuard("k8s-registry-delete", handleDelete))
