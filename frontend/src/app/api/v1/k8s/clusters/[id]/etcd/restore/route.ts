export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { credToInput } from '@/lib/k8s/orchestrator'
import { getProvisionRun, restoreEtcd } from '@/lib/k8s/provisionOrchestrator'
import { orchestratorFailure, failureBody } from '@/lib/k8s/provision/orchestratorStatus'
import { listEtcdSnapshots } from '@/lib/k8s/server/etcdOps'
import { getEtcdSettings } from '@/lib/k8s/etcd/settings'
import { etcdRestoreGate, etcdS3Of } from '@/lib/k8s/etcd/restoreGate'
import { getTargetWithSecret } from '@/lib/backups/targets'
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
  const gate = await etcdRestoreGate(req, id)
  if ('response' in gate) return gate.response
  const { found, refuse, auditBase, snapshot: snapshotId } = gate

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
    const target = settings?.target ? await getTargetWithSecret(gate.tenantId, settings.target.id) : null
    if (!target) return refuse('target_not_found', 409)
    s3 = etcdS3Of(target, { id, name: found.row.name })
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
