// What ProxCenter installs Velero with: the values of the embedded chart
// (orchestrator brick "velero", Velero 1.18) and the credentials file of the
// AWS plugin. The keys never enter the values: they go into a Secret the
// frontend writes in the cluster, the chart only names it.

import { clusterFolder, type S3Target } from '@/lib/backups/s3'

export const VELERO_NAMESPACE = 'velero'
export const VELERO_RELEASE = 'velero'
/** The Secret holding the S3 keys (key `cloud`), written by ProxCenter. */
export const VELERO_SECRET = 'pxc-velero-s3'
export const VELERO_SECRET_KEY = 'cloud'
/** The orchestrator's name of the embedded chart. */
export const VELERO_BRICK = 'velero'
/** The AWS plugin for Velero 1.18 (v1.14.x, per its compatibility table). */
export const VELERO_PLUGIN_IMAGE = 'velero/velero-plugin-for-aws:v1.14.5'

/** Where Velero writes, in a cluster's own folder of the storage: <folder>/<name>-<id end>/velero. */
export function veleroPrefix(targetFolder: string, clusterName: string, clusterId: string): string {
  return `${clusterFolder(targetFolder, clusterName, clusterId)}/velero`
}

/** The credentials file the AWS plugin reads, as the Secret holds it. */
export function veleroCredentialsFile(accessKey: string, secretKey: string): string {
  return `[default]\naws_access_key_id=${accessKey}\naws_secret_access_key=${secretKey}\n`
}

type Location = Pick<S3Target, 'endpoint' | 'bucket' | 'region' | 'insecure' | 'skipTlsVerify'>

/**
 * The chart values: one default location on the storage (path style, as
 * any S3-compatible store needs), no volume snapshots (the Proxmox CSI
 * driver has none), every volume backed up by file through Kopia and the
 * node agent.
 */
export function veleroValues(target: Location, prefix: string): Record<string, unknown> {
  const config: Record<string, string> = {
    region: target.region || 'us-east-1',
    s3ForcePathStyle: 'true',
    s3Url: `${target.insecure ? 'http' : 'https'}://${target.endpoint}`,
    ...(!target.insecure && target.skipTlsVerify ? { insecureSkipTLSVerify: 'true' } : {}),
  }
  return {
    initContainers: [{
      name: 'velero-plugin-for-aws', image: VELERO_PLUGIN_IMAGE, imagePullPolicy: 'IfNotPresent',
      volumeMounts: [{ mountPath: '/target', name: 'plugins' }],
    }],
    configuration: {
      backupStorageLocation: [{
        name: 'default', provider: 'aws', bucket: target.bucket, prefix, default: true,
        credential: { name: VELERO_SECRET, key: VELERO_SECRET_KEY }, config,
      }],
      volumeSnapshotLocation: [],
      uploaderType: 'kopia',
      defaultVolumesToFsBackup: true,
    },
    credentials: { useSecret: true, existingSecret: VELERO_SECRET },
    snapshotsEnabled: false,
    deployNodeAgent: true,
  }
}
