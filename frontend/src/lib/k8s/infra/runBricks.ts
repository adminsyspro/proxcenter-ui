// The bricks ticked in the deploy wizard, started once the cluster is
// registered, on the server: the browser tab may close, the install goes on
// in the orchestrator. A brick that cannot start is marked failed with its
// reason; the registration never fails because of it.
import { getClusterWithCredential } from '@/lib/k8s/repository'
import { credToInput } from '@/lib/k8s/orchestrator'
import type { BrickId } from './bricks'
import { startBrickInstall, type CsiOptions, type InstallContext, type MetallbOptions } from './install'
import { attachRunBricks, getBricks, putBrick, type BrickRow } from './repo'
import { inOrder } from './inOrder'

/** Starts one brick; null when it started, otherwise the reason it did not. */
async function startRow(ctx: InstallContext, row: BrickRow): Promise<string | null> {
  try {
    const r = row.brick === 'csi'
      ? await startBrickInstall(ctx, 'csi', row.options as unknown as CsiOptions)
      : await startBrickInstall(ctx, 'metallb', row.options as unknown as MetallbOptions)
    return r.ok ? null : r.code
  } catch (e) {
    console.error(`[k8s-bricks] ${row.brick} did not start on cluster ${ctx.clusterId}:`, e instanceof Error ? e.message : 'unknown error')
    return 'unreachable'
  }
}

export async function installRunBricks(tenantId: string, clusterId: string, runId: string, by: string): Promise<{ started: BrickId[]; failed: BrickId[] }> {
  const started: BrickId[] = []
  const failed: BrickId[] = []
  if ((await attachRunBricks(tenantId, runId, clusterId)) === 0) return { started, failed }
  const found = await getClusterWithCredential(tenantId, clusterId)
  if (!found) return { started, failed }
  const ctx: InstallContext = {
    tenantId,
    clusterId,
    clusterName: found.row.name,
    cred: found.credential,
    input: credToInput({ clusterId, credentialVersion: found.row.credentialVersion, cred: found.credential }),
    by,
  }
  // Started one after the other (the Proxmox side of each runs in turn); the orchestrator then
  // runs each install, and queues it when every slot is taken.
  const pending = (await getBricks(tenantId, clusterId)).filter(row => row.status === 'pending')
  await inOrder(pending, async row => {
    const code = await startRow(ctx, row)
    if (code === null) {
      started.push(row.brick)
      return
    }
    failed.push(row.brick)
    await putBrick(tenantId, clusterId, row.brick, { status: 'failed', options: row.options, error: code }, by)
  })
  return { started, failed }
}
