export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS, checkPermission } from '@/lib/rbac'
import { prisma } from '@/lib/db/prisma'
import { getPrincipal } from '@/lib/auth/principal'
import { verifyReauthCredentials } from '@/lib/auth/totp-admin'
import { requireK8sClusterPermission } from '@/lib/k8s/requireK8sPermission'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { getClusterWithCredential } from '@/lib/k8s/repository'
import { credToInput } from '@/lib/k8s/orchestrator'
import { getProvisionRun, restoreEtcd } from '@/lib/k8s/provisionOrchestrator'
import { orchestratorFailure, failureBody } from '@/lib/k8s/provision/orchestratorStatus'
import { listEtcdSnapshots } from '@/lib/k8s/server/etcdOps'
import { ETCD_DISTROS, getEtcdSettings } from '@/lib/k8s/etcd/settings'
import { getTargetWithSecret } from '@/lib/backups/targets'
import { clusterFolder } from '@/lib/backups/s3'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'

type Ctx = { params: Promise<{ id: string }> }

/**
 * Puts the cluster back on one of its etcd snapshots ({ snapshot, confirm,
 * password, totpCode }): the whole cluster stops meanwhile and what changed
 * since the snapshot is lost. Needs k8s.manage on the cluster and
 * backup.restore, the cluster's name typed again, and both factors of a
 * signed-in person with two-factor authentication. A local snapshot must be
 * on the first server (where the restore runs); an S3 one is read from the
 * cluster's target, whose keys go to the orchestrator in this call only.
 */
async function handlePost(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const denied = (await requireK8sClusterPermission(PERMISSIONS.K8S_MANAGE, id)) ?? (await checkPermission(PERMISSIONS.BACKUP_RESTORE))
  if (denied) return denied
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return tenant.response
  const found = await getClusterWithCredential(tenant.tenantId, id)
  if (!found) return NextResponse.json({ error: 'Cluster not found' }, { status: 404 })
  if (found.row.source !== 'deployed' || !found.row.provisioningRunId || !ETCD_DISTROS.has(found.row.distro)) {
    return NextResponse.json({ error: 'etcd_unsupported' }, { status: 409 })
  }
  const body = (await req.json().catch(() => null)) as { snapshot?: unknown; confirm?: unknown; password?: unknown; totpCode?: unknown } | null
  const snapshotId = typeof body?.snapshot === 'string' ? body.snapshot : ''
  const auditBase = { action: 'restore' as const, category: 'k8s' as const, resourceType: 'kubernetesEtcdSnapshot', resourceId: id, resourceName: found.row.name }
  const refuse = async (error: string, status: number) => {
    await audit({ ...auditBase, status: 'failure', details: { snapshot: snapshotId, error } })
    return NextResponse.json({ error }, { status })
  }
  if (body?.confirm !== found.row.name) return refuse('confirm_mismatch', 400)

  const p = await getPrincipal()
  const userId = p.ok && p.principal?.kind === 'session' ? p.principal.userId : null
  const user = userId ? await prisma.user.findUnique({ where: { id: userId }, select: { password: true, totpEnabled: true } }) : null
  if (!userId || !user) return refuse('session_required', 403)
  if (!user.totpEnabled) return refuse('two_factor_required', 403)
  if (!(await verifyReauthCredentials(userId, user.password, body ?? {}))) return refuse('reauth_failed', 401)

  // The snapshot is named by its ETCDSnapshotFile: what the cluster recorded, never a path from the browser.
  const input = credToInput({ clusterId: id, credentialVersion: found.row.credentialVersion, cred: found.credential })
  const list = await listEtcdSnapshots(input)
  if (!list.ok) return refuse('cluster_unreachable', 502)
  const snapshot = list.value!.snapshots.find(s => s.id === snapshotId)
  if (!snapshot) return refuse('snapshot_not_found', 404)

  let s3 = null
  if (snapshot.location === 'local') {
    // The restore runs on the first server and reads its own snapshot directory.
    const run = await getProvisionRun(found.row.provisioningRunId)
    const first = run.ok ? run.value!.run.layout?.controlPlane?.[0]?.name : undefined
    if (!first || snapshot.node !== first) return refuse('snapshot_not_on_first_server', 409)
  }
  if (snapshot.location === 's3') {
    const settings = await getEtcdSettings(id)
    const target = settings?.target ? await getTargetWithSecret(tenant.tenantId, settings.target.id) : null
    if (!target) return refuse('target_not_found', 409)
    s3 = {
      endpoint: target.endpoint, bucket: target.bucket, folder: clusterFolder(target.folder, found.row.name, id), region: target.region,
      accessKey: target.accessKey, secretKey: target.secretKey, insecure: target.insecure, skipTlsVerify: target.skipTlsVerify,
    }
  }

  const started = await restoreEtcd(found.row.provisioningRunId, snapshot.name, s3)
  const failure = started.ok ? null : orchestratorFailure(started.error)
  await audit({
    ...auditBase, status: failure ? 'failure' : 'success',
    details: { snapshot: snapshot.name, node: snapshot.node, location: snapshot.location, ...(failure ? { error: failure.code } : {}) },
  })
  if (failure) return NextResponse.json(failureBody(failure), { status: failure.status })
  return NextResponse.json({ status: started.value!.status }, { status: 202 })
}

export const POST = withAudit({ category: 'k8s', resourceType: 'kubernetesEtcdSnapshot', resourceParam: 'id' }, handlePost)
