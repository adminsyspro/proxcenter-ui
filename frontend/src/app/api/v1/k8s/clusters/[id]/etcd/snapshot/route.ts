export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS, checkPermission } from '@/lib/rbac'
import { requireK8sClusterPermission } from '@/lib/k8s/requireK8sPermission'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { getClusterWithCredential } from '@/lib/k8s/repository'
import { etcdDeleteSnapshot, etcdSnapshot } from '@/lib/k8s/provisionOrchestrator'
import { credToInput } from '@/lib/k8s/orchestrator'
import { deleteEtcdSnapshot, listEtcdSnapshots } from '@/lib/k8s/server/etcdOps'
import { orchestratorFailure, failureBody } from '@/lib/k8s/provision/orchestratorStatus'
import { ETCD_DISTROS, getEtcdSettings } from '@/lib/k8s/etcd/settings'
import { getTargetWithSecret } from '@/lib/backups/targets'
import { clusterFolder, deleteS3Object } from '@/lib/backups/s3'
import { s3TargetGuard } from '@/lib/k8s/etcd/s3Snapshots'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'

type Ctx = { params: Promise<{ id: string }> }

/** What a snapshot asked from ProxCenter is called; the distribution adds the node and the time. */
export const MANUAL_SNAPSHOT_NAME = 'pxc-manual'

/**
 * Starts an etcd snapshot on the first server ({ s3 }), followed through the
 * etcd GET (phase etcd-snapshot): its upload to S3 outlasts a request. The
 * file always stays on the server; with s3 it is copied to the S3 target of
 * the cluster settings too, and the cluster must have one.
 */
async function handlePost(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const denied = await requireK8sClusterPermission(PERMISSIONS.K8S_MANAGE, id)
  if (denied) return denied
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return tenant.response
  const found = await getClusterWithCredential(tenant.tenantId, id)
  if (!found) return NextResponse.json({ error: 'Cluster not found' }, { status: 404 })
  if (found.row.source !== 'deployed' || !found.row.provisioningRunId || !ETCD_DISTROS.has(found.row.distro)) {
    return NextResponse.json({ error: 'etcd_unsupported' }, { status: 409 })
  }
  const body = await req.json().catch(() => null)
  const s3 = body?.s3 === true
  const target = s3 ? (await getEtcdSettings(id))?.target ?? null : null
  if (s3 && !target) return NextResponse.json({ error: 'no_target' }, { status: 409 })
  const r = await etcdSnapshot(found.row.provisioningRunId, MANUAL_SNAPSHOT_NAME, s3)
  const failure = r.ok ? null : orchestratorFailure(r.error)
  await audit({
    action: 'create', category: 'k8s', resourceType: 'kubernetesEtcdSnapshot', resourceId: id, resourceName: found.row.name,
    status: failure ? 'failure' : 'success', details: { name: MANUAL_SNAPSHOT_NAME, s3: target?.name ?? null, ...(failure ? { error: failure.code } : {}) },
  })
  if (failure) return NextResponse.json(failureBody(failure), { status: failure.status })
  return NextResponse.json({ started: true }, { status: 202 })
}

export const POST = withAudit({ category: 'k8s', resourceType: 'kubernetesEtcdSnapshot', resourceParam: 'id' }, handlePost)

/**
 * Deletes one copy of a snapshot (?id= its ETCDSnapshotFile, as listed). A
 * file on a server is deleted there by the distribution's own command (its
 * S3 copy stays); an object on S3 by ProxCenter with the cluster's target
 * (the file on the server stays). Then the record goes. Needs k8s.manage on
 * the cluster and backup.delete; only a snapshot the cluster lists can be named.
 */
async function handleDelete(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const denied = (await requireK8sClusterPermission(PERMISSIONS.K8S_MANAGE, id)) ?? (await checkPermission(PERMISSIONS.BACKUP_DELETE))
  if (denied) return denied
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return tenant.response
  const found = await getClusterWithCredential(tenant.tenantId, id)
  if (!found) return NextResponse.json({ error: 'Cluster not found' }, { status: 404 })
  if (found.row.source !== 'deployed' || !found.row.provisioningRunId || !ETCD_DISTROS.has(found.row.distro)) {
    return NextResponse.json({ error: 'etcd_unsupported' }, { status: 409 })
  }
  const snapshotId = new URL(req.url).searchParams.get('id') ?? ''
  const input = credToInput({ clusterId: id, credentialVersion: found.row.credentialVersion, cred: found.credential })
  const list = await listEtcdSnapshots(input)
  if (!list.ok) return NextResponse.json({ error: 'cluster_unreachable' }, { status: 502 })
  const snapshot = list.value!.snapshots.find(s => s.id === snapshotId)
  if (!snapshot) return NextResponse.json({ error: 'snapshot_not_found' }, { status: 404 })
  let failed: string | null = null
  if (snapshot.location === 'local') {
    const local = await etcdDeleteSnapshot(found.row.provisioningRunId, snapshot.node, snapshot.name)
    if (!local.ok) failed = orchestratorFailure(local.error).code
  } else if (snapshot.ready) {
    // A copy whose upload failed holds nothing on S3: only its record goes.
    const settings = await getEtcdSettings(id)
    const target = settings?.target ? await getTargetWithSecret(tenant.tenantId, settings.target.id) : null
    if (!target) return NextResponse.json({ error: 'target_not_found' }, { status: 409 })
    const { guard, blocked } = await s3TargetGuard(target.endpoint)
    const removed = blocked
      ? { ok: false, code: 'blocked' }
      : await deleteS3Object(target, `${clusterFolder(target.folder, found.row.name, id)}/${snapshot.name}`, new Date(), guard)
    if (!removed.ok) failed = `s3_${(removed as { code?: string }).code ?? "error"}`
  }
  // The distribution drops the record of a file it deleted; an S3 record is ours to drop.
  const r = failed ? { ok: false, errorCode: failed } : await deleteEtcdSnapshot(input, snapshot.id).then(x => (x.ok || x.errorCode === 'not_found' ? { ok: true, errorCode: undefined } : x))
  await audit({
    action: 'delete', category: 'k8s', resourceType: 'kubernetesEtcdSnapshot', resourceId: id, resourceName: found.row.name,
    status: r.ok ? 'success' : 'failure', details: { snapshot: snapshot.name, node: snapshot.node, location: snapshot.location, ...(r.ok ? {} : { error: r.errorCode }) },
  })
  if (!r.ok) return NextResponse.json({ error: 'delete_failed', code: r.errorCode }, { status: 502 })
  return NextResponse.json({ deleted: true })
}

export const DELETE = withAudit({ category: 'k8s', resourceType: 'kubernetesEtcdSnapshot', resourceParam: 'id' }, handleDelete)
