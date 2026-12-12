export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireK8sTenantPermission } from '@/lib/k8s/requireK8sPermission'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { getTargetWithSecret, parseTargetInput } from '@/lib/backups/targets'
import { checkS3Target } from '@/lib/backups/s3'

/**
 * Checks that the keys of a target open its bucket, before it is saved: one
 * read-only ListObjectsV2. With `id` and no secret key, the stored key of
 * that target is used (an edit that keeps it).
 */
async function handlePost(req: Request) {
  const denied = await requireK8sTenantPermission(PERMISSIONS.K8S_MANAGE)
  if (denied) return denied
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return tenant.response
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
  const id = typeof body?.id === 'string' ? body.id : null
  const parsed = parseTargetInput(body, { requireSecret: !id })
  if (!parsed.ok) return NextResponse.json({ error: 'invalid_target', field: parsed.error }, { status: 400 })
  let secretKey = parsed.value!.secretKey
  if (!secretKey && id) {
    const stored = await getTargetWithSecret(tenant.tenantId, id)
    if (!stored) return NextResponse.json({ error: 'not_found' }, { status: 404 })
    secretKey = stored.secretKey
  }
  return NextResponse.json(await checkS3Target({ ...parsed.value!, secretKey }))
}

export const POST = handlePost
