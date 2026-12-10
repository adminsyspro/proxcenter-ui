// A target changed in ProxCenter reaches the clusters that send their etcd
// snapshots to it: their Secret is written again. The servers read it at
// every snapshot (`--etcd-s3-config-secret`), so no restart is needed.

import { getTargetWithSecret, targetClusters } from '@/lib/backups/targets'
import { clusterFolder } from '@/lib/backups/s3'
import { getClusterWithCredential } from '@/lib/k8s/repository'
import { credToInput } from '@/lib/k8s/orchestrator'
import { writeEtcdS3Secret } from '@/lib/k8s/server/etcdOps'

/** Writes the target again in every cluster using it; names the clusters done and those that failed. */
export async function rewriteTargetSecrets(tenantId: string, targetId: string): Promise<{ updated: string[]; failed: string[] }> {
  const out = { updated: [] as string[], failed: [] as string[] }
  const target = await getTargetWithSecret(tenantId, targetId)
  if (!target) return out
  for (const use of await targetClusters(tenantId, targetId)) {
    const found = await getClusterWithCredential(tenantId, use.clusterId)
    if (!found) continue
    const input = credToInput({ clusterId: use.clusterId, credentialVersion: found.row.credentialVersion, cred: found.credential })
    const written = await writeEtcdS3Secret(input, {
      endpoint: target.endpoint, bucket: target.bucket, folder: clusterFolder(target.folder, found.row.name, use.clusterId), region: target.region,
      insecure: target.insecure, skipTlsVerify: target.skipTlsVerify, accessKey: target.accessKey, secretKey: target.secretKey, retention: use.s3Retention,
    }).catch(() => ({ ok: false }))
    ;(written.ok ? out.updated : out.failed).push(found.row.name)
  }
  return out
}
