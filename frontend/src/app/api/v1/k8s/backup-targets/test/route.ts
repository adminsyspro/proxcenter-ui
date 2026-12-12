export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { withAudit } from '@/lib/audit/withAudit'
import { requireK8sTenantPermission } from '@/lib/k8s/requireK8sPermission'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { requireProviderTenant } from '@/lib/tenant'
import { getTargetWithSecret, parseTargetInput } from '@/lib/backups/targets'
import { checkS3Target, type S3Guard } from '@/lib/backups/s3'
import { isSingleLabelHost, providerInfraBlock } from '@/lib/k8s/server/providerInfra'

/**
 * Checks that the keys of a target open its bucket, before it is saved: one
 * read-only ListObjectsV2. With `id` and no secret key, the stored key of
 * that target is used, only for the endpoint and TLS settings it was saved
 * with: another endpoint would receive requests signed with it.
 *
 * A tenant's check never reaches the provider's own infrastructure (its
 * Docker services, its Proxmox and PBS hosts), and nobody reads the upstream
 * HTTP status: the check answers whether the bucket opens, it is no probe.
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
  const input = parsed.value!
  let secretKey = input.secretKey
  if (!secretKey && id) {
    const stored = await getTargetWithSecret(tenant.tenantId, id)
    if (!stored) return NextResponse.json({ error: 'not_found' }, { status: 404 })
    if (stored.endpoint !== input.endpoint || stored.insecure !== input.insecure || stored.skipTlsVerify !== input.skipTlsVerify) {
      return NextResponse.json({ error: 'invalid_target', field: 'secretKey' }, { status: 400 })
    }
    secretKey = stored.secretKey
  }
  const provider = (await requireProviderTenant()) === null
  if (!provider && isSingleLabelHost(input.endpoint)) return NextResponse.json({ ok: false, code: 'blocked' })
  const guard: S3Guard = provider ? {} : { blockAlso: await providerInfraBlock() }
  const result = await checkS3Target({ ...input, secretKey }, new Date(), guard)
  return NextResponse.json('code' in result ? { ok: false, code: result.code } : { ok: true })
}

export const POST = withAudit({ category: 'k8s', resourceType: 'kubernetesBackupTarget', action: 'read' }, handlePost)
