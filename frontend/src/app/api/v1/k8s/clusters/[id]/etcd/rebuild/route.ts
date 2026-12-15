export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS, checkPermission } from '@/lib/rbac'
import { prisma } from '@/lib/db/prisma'
import { getPrincipal } from '@/lib/auth/principal'
import { verifyReauthCredentials } from '@/lib/auth/totp-admin'
import { requireK8sClusterPermission } from '@/lib/k8s/requireK8sPermission'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { getClusterWithCredential } from '@/lib/k8s/repository'
import { getProvisionRun, rebuildEtcd } from '@/lib/k8s/provisionOrchestrator'
import { orchestratorFailure, failureBody } from '@/lib/k8s/provision/orchestratorStatus'
import { ETCD_DISTROS, getEtcdSettings } from '@/lib/k8s/etcd/settings'
import { listEtcdS3Snapshots } from '@/lib/k8s/etcd/s3Snapshots'
import { rebuildDenied, rebuildNodes } from '@/lib/k8s/etcd/rebuild'
import { getTargetWithSecret } from '@/lib/backups/targets'
import { clusterFolder } from '@/lib/backups/s3'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'

type Ctx = { params: Promise<{ id: string }> }

/**
 * Puts a cluster back on new nodes from one of its S3 snapshots ({ snapshot,
 * confirm, password, totpCode }): every VM of the cluster is destroyed and
 * created again from its template, then the snapshot is restored onto them.
 * Works whether the cluster answers or not. Needs k8s.manage on the cluster,
 * backup.restore, the right to create and delete VMs on its Proxmox
 * connection, the cluster's name typed again and both factors of a signed-in
 * person with two-factor authentication. The snapshot is named by the S3
 * listing of the cluster's own folder, never by a path from the browser; the
 * target's keys go to the orchestrator in this call only.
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
  const snapshotName = typeof body?.snapshot === 'string' ? body.snapshot : ''
  const auditBase = { action: 'restore' as const, category: 'k8s' as const, resourceType: 'kubernetesEtcdSnapshot', resourceId: id, resourceName: found.row.name }
  const refuse = async (error: string, status: number) => {
    await audit({ ...auditBase, status: 'failure', details: { snapshot: snapshotName, mode: 'new-nodes', error } })
    return NextResponse.json({ error }, { status })
  }
  if (body?.confirm !== found.row.name) return refuse('confirm_mismatch', 400)

  const p = await getPrincipal()
  const userId = p.ok && p.principal?.kind === 'session' ? p.principal.userId : null
  const user = userId ? await prisma.user.findUnique({ where: { id: userId }, select: { password: true, totpEnabled: true } }) : null
  if (!userId || !user) return refuse('session_required', 403)
  if (!user.totpEnabled) return refuse('two_factor_required', 403)
  if (!(await verifyReauthCredentials(userId, user.password, body ?? {}))) return refuse('reauth_failed', 401)

  const run = await getProvisionRun(found.row.provisioningRunId)
  const layout = run.ok ? run.value!.run.layout : undefined
  const nodes = rebuildNodes(layout)
  if (!layout || nodes.length === 0) return refuse('cluster_layout_unavailable', 409)
  if (!layout.changeable) return refuse('workers_not_changeable', 409)
  const connectionDenied = await rebuildDenied(tenant.tenantId, layout.connectionId)
  if (connectionDenied) return refuse('connection_rights_required', 403)

  const settings = await getEtcdSettings(id)
  const target = settings?.target ? await getTargetWithSecret(tenant.tenantId, settings.target.id) : null
  if (!settings || !target) return refuse('target_not_found', 409)
  const listed = await listEtcdS3Snapshots(tenant.tenantId, { id, name: found.row.name }, target.id, nodes.map(n => n.name))
  if (!listed.ok) return refuse('s3_unreachable', 502)
  const snapshot = listed.snapshots.find(s => s.name === snapshotName)
  if (!snapshot) return refuse('snapshot_not_found', 404)

  const s3 = {
    endpoint: target.endpoint, bucket: target.bucket, folder: clusterFolder(target.folder, found.row.name, id), region: target.region,
    accessKey: target.accessKey, secretKey: target.secretKey, insecure: target.insecure, skipTlsVerify: target.skipTlsVerify,
  }
  const started = await rebuildEtcd(found.row.provisioningRunId, snapshot.name, s3, { scheduleCron: settings.scheduleCron, retention: settings.retention, s3: true })
  const failure = started.ok ? null : orchestratorFailure(started.error)
  await audit({
    ...auditBase, status: failure ? 'failure' : 'success',
    details: { snapshot: snapshot.name, mode: 'new-nodes', vms: nodes.map(n => n.vmid), ...(failure ? { error: failure.code } : {}) },
  })
  if (failure) return NextResponse.json(failureBody(failure), { status: failure.status })
  return NextResponse.json({ status: started.value!.status }, { status: 202 })
}

export const POST = withAudit({ category: 'k8s', resourceType: 'kubernetesEtcdSnapshot', resourceParam: 'id' }, handlePost)
