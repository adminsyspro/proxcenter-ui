export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS, checkPermission } from '@/lib/rbac'
import { requireK8sClusterPermission, requireK8sTenantPermission } from '@/lib/k8s/requireK8sPermission'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { getClusterWithCredential } from '@/lib/k8s/repository'
import { credToInput } from '@/lib/k8s/orchestrator'
import { getPrincipal } from '@/lib/auth/principal'
import { applyEtcdSettings, getProvisionRun } from '@/lib/k8s/provisionOrchestrator'
import { orchestratorFailure, failureBody } from '@/lib/k8s/provision/orchestratorStatus'
import { deleteEtcdS3Secret, listEtcdSnapshots, writeEtcdS3Secret } from '@/lib/k8s/server/etcdOps'
import { DEFAULT_ETCD_SETTINGS, ETCD_DISTROS, ETCD_SCHEDULES, getEtcdSettings, saveEtcdSettings, validCron, validRetention } from '@/lib/k8s/etcd/settings'
import { getTargetWithSecret } from '@/lib/backups/targets'
import { listEtcdS3Snapshots, type S3SnapshotList } from '@/lib/k8s/etcd/s3Snapshots'
import { rebuildDenied, rebuildNodes } from '@/lib/k8s/etcd/rebuild'
import { clusterFolder } from '@/lib/backups/s3'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'

type Ctx = { params: Promise<{ id: string }> }

const NO_STORE = { 'Cache-Control': 'no-store' }

/** Why the cluster's etcd is not driven by ProxCenter, or null when it is. */
function unsupported(row: { source: string; distro: string; provisioningRunId: string | null }): 'imported' | 'distro' | null {
  if (row.source !== 'deployed' || !row.provisioningRunId) return 'imported'
  return ETCD_DISTROS.has(row.distro) ? null : 'distro'
}

/**
 * The etcd snapshots of a cluster: whether ProxCenter drives them, the
 * settings last applied, the operation under way (settings or restore) and
 * the snapshots every server recorded. For whoever sees the whole cluster
 * and the backups.
 */
async function handleGet(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const denied = (await requireK8sClusterPermission(PERMISSIONS.K8S_VIEW, id)) ?? (await checkPermission(PERMISSIONS.BACKUP_VIEW))
  if (denied) return denied
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return tenant.response
  const found = await getClusterWithCredential(tenant.tenantId, id)
  if (!found) return NextResponse.json({ error: 'Cluster not found' }, { status: 404 })
  const [canManage, canRestore, canDelete] = await Promise.all([
    requireK8sClusterPermission(PERMISSIONS.K8S_MANAGE, id).then(d => d === null),
    checkPermission(PERMISSIONS.BACKUP_RESTORE).then(d => d === null),
    checkPermission(PERMISSIONS.BACKUP_DELETE).then(d => d === null),
  ])
  const reason = unsupported(found.row)
  // The registered name: what a restore asks to type again, known even when the cluster does not answer.
  const base = { name: found.row.name, distro: found.row.distro, defaults: DEFAULT_ETCD_SETTINGS, schedules: ETCD_SCHEDULES, canManage, canRestore: canManage && canRestore, canDelete: canManage && canDelete }
  if (reason) return NextResponse.json({ ...base, supported: false, reason }, { headers: NO_STORE })

  const input = credToInput({ clusterId: id, credentialVersion: found.row.credentialVersion, cred: found.credential })
  const [settings, run, list] = await Promise.all([
    getEtcdSettings(id),
    getProvisionRun(found.row.provisioningRunId as string),
    listEtcdSnapshots(input),
  ])
  const r = run.ok ? run.value!.run : null
  const nodes = rebuildNodes(r?.layout)
  // The cluster does not answer: its S3 copies are read from the bucket itself, the only ones left to restore.
  const fromS3 = !list.ok && settings?.target
    ? await listEtcdS3Snapshots(tenant.tenantId, { id, name: found.row.name }, settings.target.id, nodes.map(n => n.name))
    : null
  const canRebuild = base.canRestore && !!settings?.target && (await rebuildAllowed(tenant.tenantId, r, nodes.length))
  return NextResponse.json({
    ...base, supported: true, settings, operation: etcdOperation(r, canManage), busy: r ? r.status !== 'completed' : false,
    // A local snapshot is restored from the first server's own directory: only its snapshots can be.
    firstServer: r?.layout?.controlPlane?.[0]?.name ?? null,
    snapshots: list.ok ? list.value!.snapshots : null, snapshotsError: list.ok ? null : list.errorCode,
    ...s3View(fromS3),
    rebuild: { allowed: canRebuild, nodes },
  }, { headers: NO_STORE })
}

type RunOf = { status: string; phase?: string; progress?: number; error?: string; layout?: { changeable?: boolean; connectionId?: string } } | null

/** The etcd operation the run is on or last ran (settings, snapshot, restore, rebuild), or null; its error for managers only. */
function etcdOperation(r: RunOf, canManage: boolean) {
  const phase = r?.phase ?? ''
  if (!r || !phase.startsWith('etcd-')) return null
  const running = r.status === 'scaling'
  return { phase, running, progress: r.progress ?? 0, error: canManage && !running ? (r.error || null) : null }
}

/** A rebuild replaces the cluster's VMs: its join tokens must have been kept, and the caller may create and delete VMs there. */
async function rebuildAllowed(tenantId: string, r: RunOf, nodes: number): Promise<boolean> {
  if (!r?.layout?.changeable || nodes === 0) return false
  return (await rebuildDenied(tenantId, r.layout.connectionId)) === null
}

/** The S3 copies read from the bucket, or why they could not be. */
function s3View(fromS3: S3SnapshotList | null) {
  if (!fromS3) return { s3Snapshots: null, s3Error: null }
  return 'snapshots' in fromS3 ? { s3Snapshots: fromS3.snapshots, s3Error: null } : { s3Snapshots: null, s3Error: fromS3.code }
}

export const GET = handleGet

/**
 * Applies the snapshot settings: schedule, how many are kept on each server
 * and on S3, and the S3 target (null: on the servers only). The target goes
 * to the cluster as a Secret the servers read at each snapshot, then the
 * orchestrator writes the settings on each server and restarts them one by
 * one (phase etcd-settings).
 */
async function handlePut(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const denied = await requireK8sClusterPermission(PERMISSIONS.K8S_MANAGE, id)
  if (denied) return denied
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return tenant.response
  const found = await getClusterWithCredential(tenant.tenantId, id)
  if (!found) return NextResponse.json({ error: 'Cluster not found' }, { status: 404 })
  if (unsupported(found.row)) return NextResponse.json({ error: 'etcd_unsupported' }, { status: 409 })

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
  const scheduleCron = typeof body?.scheduleCron === 'string' ? body.scheduleCron.trim().split(/\s+/).join(' ') : ''
  const { retention, s3Retention } = body ?? {}
  const targetId = typeof body?.targetId === 'string' && body.targetId ? body.targetId : null
  // The storages are the organization's: putting one's keys into a cluster
  // takes whoever manages Kubernetes in the organization, as listing them does.
  if (targetId) {
    const notTenantWide = await requireK8sTenantPermission(PERMISSIONS.K8S_MANAGE)
    if (notTenantWide) return notTenantWide
  }
  if (!validCron(scheduleCron) || !validRetention(retention) || !validRetention(s3Retention)) {
    return NextResponse.json({ error: 'invalid_settings' }, { status: 400 })
  }
  const target = targetId ? await getTargetWithSecret(tenant.tenantId, targetId) : null
  if (targetId && !target) return NextResponse.json({ error: 'target_not_found' }, { status: 404 })

  const input = credToInput({ clusterId: id, credentialVersion: found.row.credentialVersion, cred: found.credential })
  if (target) {
    const written = await writeEtcdS3Secret(input, {
      endpoint: target.endpoint, bucket: target.bucket, folder: clusterFolder(target.folder, found.row.name, id), region: target.region,
      insecure: target.insecure, skipTlsVerify: target.skipTlsVerify, accessKey: target.accessKey, secretKey: target.secretKey, retention: s3Retention as number,
    })
    if (written.conflict) return NextResponse.json({ error: 'secret_conflict' }, { status: 409 })
    if (!written.ok) return NextResponse.json({ error: 'cluster_unreachable', code: written.errorCode }, { status: 502 })
  } else {
    await deleteEtcdS3Secret(input)
  }

  const settings = { scheduleCron, retention: retention as number, s3Retention: s3Retention as number, targetId }
  const started = await applyEtcdSettings(found.row.provisioningRunId as string, { scheduleCron, retention: retention as number, s3: !!target })
  const failure = started.ok ? null : orchestratorFailure(started.error)
  const p = await getPrincipal()
  if (!failure) await saveEtcdSettings(tenant.tenantId, id, settings, p.ok ? (p.principal?.userId ?? null) : null)
  await audit({
    action: 'update', category: 'k8s', resourceType: 'kubernetesEtcdSettings', resourceId: id, resourceName: found.row.name,
    status: failure ? 'failure' : 'success', details: { ...settings, target: target?.name ?? null, ...(failure ? { error: failure.code } : {}) },
  })
  if (failure) return NextResponse.json(failureBody(failure), { status: failure.status })
  return NextResponse.json({ status: started.value!.status }, { status: 202 })
}

export const PUT = withAudit({ category: 'k8s', resourceType: 'kubernetesEtcdSettings', resourceParam: 'id' }, handlePut)
