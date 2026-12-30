export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { getProvisionRun, rebuildEtcd } from '@/lib/k8s/provisionOrchestrator'
import { orchestratorFailure, failureBody } from '@/lib/k8s/provision/orchestratorStatus'
import { getEtcdSettings } from '@/lib/k8s/etcd/settings'
import { listEtcdS3Snapshots } from '@/lib/k8s/etcd/s3Snapshots'
import { rebuildDenied, rebuildNodes } from '@/lib/k8s/etcd/rebuild'
import { etcdRestoreGate, etcdS3Of } from '@/lib/k8s/etcd/restoreGate'
import { getTargetWithSecret } from '@/lib/backups/targets'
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
  const gate = await etcdRestoreGate(req, id, { mode: 'new-nodes' })
  if ('response' in gate) return gate.response
  const { found, refuse, auditBase, tenantId, snapshot: snapshotName } = gate

  const run = await getProvisionRun(found.row.provisioningRunId)
  const layout = run.ok ? run.value!.run.layout : undefined
  const nodes = rebuildNodes(layout)
  if (!layout || nodes.length === 0) return refuse('cluster_layout_unavailable', 409)
  if (!layout.changeable) return refuse('workers_not_changeable', 409)
  const connectionDenied = await rebuildDenied(tenantId, layout.connectionId)
  if (connectionDenied) return refuse('connection_rights_required', 403)

  const settings = await getEtcdSettings(id)
  const target = settings?.target ? await getTargetWithSecret(tenantId, settings.target.id) : null
  if (!settings || !target) return refuse('target_not_found', 409)
  const listed = await listEtcdS3Snapshots(tenantId, { id, name: found.row.name }, target.id, nodes.map(n => n.name))
  if (!listed.ok) return refuse('s3_unreachable', 502)
  const snapshot = listed.snapshots.find(s => s.name === snapshotName)
  if (!snapshot) return refuse('snapshot_not_found', 404)

  const s3 = etcdS3Of(target, { id, name: found.row.name })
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
