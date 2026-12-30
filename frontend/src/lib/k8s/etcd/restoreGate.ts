import { NextResponse } from 'next/server'
import { PERMISSIONS, checkPermission } from '@/lib/rbac'
import { prisma } from '@/lib/db/prisma'
import { getPrincipal } from '@/lib/auth/principal'
import { verifyReauthCredentials } from '@/lib/auth/totp-admin'
import { requireK8sClusterPermission } from '@/lib/k8s/requireK8sPermission'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { getClusterWithCredential } from '@/lib/k8s/repository'
import { ETCD_DISTROS } from '@/lib/k8s/etcd/settings'
import { clusterFolder } from '@/lib/backups/s3'
import { audit } from '@/lib/audit'

type Found = NonNullable<Awaited<ReturnType<typeof getClusterWithCredential>>>

/** A restore the caller may go on with: the cluster, the snapshot asked for, and how to refuse from here on. */
export interface EtcdRestoreGranted {
  id: string
  tenantId: string
  found: Found
  /** The snapshot the body names, untrusted until matched against a listing. */
  snapshot: string
  auditBase: { action: 'restore'; category: 'k8s'; resourceType: string; resourceId: string; resourceName: string }
  /** Audits the refusal (with extra details) and answers it. */
  refuse: (error: string, status: number) => Promise<Response>
}

/**
 * What every etcd restore checks before it looks at a snapshot ({ snapshot,
 * confirm, password, totpCode }): k8s.manage on the cluster and
 * backup.restore, a deployed k3s or RKE2 cluster of the caller's tenant, its
 * name typed again, and both factors of a signed-in person with two-factor
 * authentication. Refusals after the cluster is known are audited with
 * details. Callers test `'response' in gate`, which the non-strict build narrows.
 */
export async function etcdRestoreGate(req: Request, id: string, details: Record<string, unknown> = {}): Promise<{ response: Response } | EtcdRestoreGranted> {
  const denied = (await requireK8sClusterPermission(PERMISSIONS.K8S_MANAGE, id)) ?? (await checkPermission(PERMISSIONS.BACKUP_RESTORE))
  if (denied) return { response: denied }
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return { response: tenant.response }
  const found = await getClusterWithCredential(tenant.tenantId, id)
  if (!found) return { response: NextResponse.json({ error: 'Cluster not found' }, { status: 404 }) }
  if (found.row.source !== 'deployed' || !found.row.provisioningRunId || !ETCD_DISTROS.has(found.row.distro)) {
    return { response: NextResponse.json({ error: 'etcd_unsupported' }, { status: 409 }) }
  }
  const body = (await req.json().catch(() => null)) as { snapshot?: unknown; confirm?: unknown; password?: unknown; totpCode?: unknown } | null
  const snapshot = typeof body?.snapshot === 'string' ? body.snapshot : ''
  const auditBase = { action: 'restore' as const, category: 'k8s' as const, resourceType: 'kubernetesEtcdSnapshot', resourceId: id, resourceName: found.row.name }
  const refuse = async (error: string, status: number) => {
    await audit({ ...auditBase, status: 'failure', details: { snapshot, ...details, error } })
    return NextResponse.json({ error }, { status })
  }
  if (body?.confirm !== found.row.name) return { response: await refuse('confirm_mismatch', 400) }
  const reauth = await reauthenticate(body ?? {})
  if (reauth) return { response: await refuse(reauth.error, reauth.status) }
  return { id, tenantId: tenant.tenantId, found, snapshot, auditBase, refuse }
}

/** Why the signed-in person could not confirm with both factors, or null. */
async function reauthenticate(body: { password?: unknown; totpCode?: unknown }): Promise<{ error: string; status: number } | null> {
  const p = await getPrincipal()
  const userId = p.ok && p.principal?.kind === 'session' ? p.principal.userId : null
  const user = userId ? await prisma.user.findUnique({ where: { id: userId }, select: { password: true, totpEnabled: true } }) : null
  if (!userId || !user) return { error: 'session_required', status: 403 }
  if (!user.totpEnabled) return { error: 'two_factor_required', status: 403 }
  if (!(await verifyReauthCredentials(userId, user.password, body))) return { error: 'reauth_failed', status: 401 }
  return null
}

/** A backup target as the orchestrator takes it for an etcd snapshot: the cluster's own folder, the keys in this call only. */
export function etcdS3Of(
  target: { endpoint: string; bucket: string; folder: string; region: string; accessKey: string; secretKey: string; insecure: boolean; skipTlsVerify: boolean },
  cluster: { id: string; name: string },
) {
  return {
    endpoint: target.endpoint, bucket: target.bucket, folder: clusterFolder(target.folder, cluster.name, cluster.id), region: target.region,
    accessKey: target.accessKey, secretKey: target.secretKey, insecure: target.insecure, skipTlsVerify: target.skipTlsVerify,
  }
}
