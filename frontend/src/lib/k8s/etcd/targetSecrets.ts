// A target changed in ProxCenter reaches the clusters that use it. For their
// etcd snapshots, their Secret is written again: the servers read it at
// every snapshot (`--etcd-s3-config-secret`), so no restart is needed. For
// Velero, its Secret too, then its storage location through the chart.

import { getTargetWithSecret, targetClusters, targetVeleroClusters } from '@/lib/backups/targets'
import { clusterFolder } from '@/lib/backups/s3'
import { getClusterWithCredential } from '@/lib/k8s/repository'
import { credToInput } from '@/lib/k8s/orchestrator'
import { writeEtcdS3Secret } from '@/lib/k8s/server/etcdOps'
import { detectVelero, writeVeleroSecret } from '@/lib/k8s/velero/ops'
import { startHelmInstall } from '@/lib/k8s/helm/actions'
import { deleteVeleroSettings, saveVeleroSettings } from '@/lib/k8s/velero/settings'
import { VELERO_BRICK, veleroCredentialsFile, veleroPrefix, veleroValues } from '@/lib/k8s/velero/values'

/** Writes the target again in every cluster using it; names the clusters done and those that failed. */
export async function rewriteTargetSecrets(tenantId: string, targetId: string, by: string | null = null): Promise<{ updated: string[]; failed: string[] }> {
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
  for (const use of await targetVeleroClusters(tenantId, targetId)) {
    const found = await getClusterWithCredential(tenantId, use.clusterId)
    if (!found) continue
    const input = credToInput({ clusterId: use.clusterId, credentialVersion: found.row.credentialVersion, cred: found.credential })
    const outcome = await rewriteVelero(tenantId, use.clusterId, found, input, target, by).catch(() => 'failed' as const)
    if (outcome === 'gone') continue
    const list = outcome === 'updated' ? out.updated : out.failed
    if (!list.includes(found.row.name)) list.push(found.row.name)
  }
  return out
}

type Found = NonNullable<Awaited<ReturnType<typeof getClusterWithCredential>>>
type Target = NonNullable<Awaited<ReturnType<typeof getTargetWithSecret>>>

/**
 * Velero's Secret, then its storage location (endpoint, bucket, region) by
 * upgrading its release. A Velero uninstalled meanwhile (the Helm page) is
 * forgotten, never installed again behind the user's back.
 */
async function rewriteVelero(tenantId: string, clusterId: string, found: Found, input: ReturnType<typeof credToInput>, target: Target, by: string | null): Promise<'updated' | 'failed' | 'gone'> {
  const detected = await detectVelero(input)
  if (!detected.ok) return 'failed'
  if (detected.value!.present === 'absent') {
    await deleteVeleroSettings(clusterId)
    return 'gone'
  }
  if (detected.value!.present === 'foreign') return 'failed'
  const written = await writeVeleroSecret(input, veleroCredentialsFile(target.accessKey, target.secretKey))
  if (!written.ok) return 'failed'
  const started = await startHelmInstall(clusterId, found.credential, VELERO_BRICK, veleroValues(target, veleroPrefix(target.folder, found.row.name, clusterId)), [])
  if (!started.ok) return 'failed'
  await saveVeleroSettings(tenantId, clusterId, { targetId: target.id, status: 'installing', operationId: started.value.id, error: null }, by)
  return 'updated'
}
