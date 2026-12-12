// The S3 targets of a tenant, as stored: the secret key encrypted, never
// sent back to a browser (the view says only whether one is set).

import { prisma } from '@/lib/db/prisma'
import { decryptSecret, encryptSecret } from '@/lib/crypto/secret'
import { targetFieldError, type S3FieldError, type S3Target } from './s3'
import { trimChar } from '@/lib/trimChars'

export interface BackupTargetView {
  id: string
  name: string
  endpoint: string
  bucket: string
  region: string
  folder: string
  insecure: boolean
  skipTlsVerify: boolean
  accessKey: string
  createdAt: string
  updatedAt: string
}

export interface BackupTargetInput extends Omit<S3Target, 'secretKey'> {
  name: string
  /** Empty on an update: the stored key is kept. */
  secretKey: string
}

type Row = {
  id: string; tenantId: string; name: string; endpoint: string; bucket: string; region: string; folder: string
  insecure: boolean; skipTlsVerify: boolean; accessKey: string; secretKeyEnc: string; createdAt: Date; updatedAt: Date
}

export const toView = (r: Row): BackupTargetView => ({
  id: r.id, name: r.name, endpoint: r.endpoint, bucket: r.bucket, region: r.region, folder: r.folder, insecure: r.insecure,
  skipTlsVerify: r.skipTlsVerify, accessKey: r.accessKey, createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(),
})

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')

/** A target out of a request body, or the first field it gets wrong. */
/** Flat on purpose: tsconfig runs without strict, where a union on `ok` does not narrow. */
export function parseTargetInput(raw: unknown, opts: { requireSecret: boolean }): { ok: boolean; value?: BackupTargetInput; error?: S3FieldError | 'invalid_body' } {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'invalid_body' }
  const b = raw as Record<string, unknown>
  const value: BackupTargetInput = {
    name: str(b.name), endpoint: str(b.endpoint), bucket: str(b.bucket), region: str(b.region), folder: trimChar(str(b.folder), '/'),
    insecure: b.insecure === true, skipTlsVerify: b.skipTlsVerify === true, accessKey: str(b.accessKey), secretKey: typeof b.secretKey === 'string' ? b.secretKey : '',
  }
  const error = targetFieldError(value, opts)
  return error ? { ok: false, error } : { ok: true, value }
}

/** A target as listed: with the clusters whose etcd snapshots or application backups go to it. */
export interface BackupTargetListItem extends BackupTargetView {
  clusters: string[]
}

export async function listTargets(tenantId: string): Promise<BackupTargetListItem[]> {
  const rows = await prisma.backupTarget.findMany({
    where: { tenantId }, orderBy: { name: 'asc' },
    include: {
      etcdSettings: { select: { cluster: { select: { name: true } } } },
      veleroSettings: { select: { cluster: { select: { name: true } } } },
    },
  })
  type Users = { cluster: { name: string } }[]
  return (rows as (Row & { etcdSettings: Users; veleroSettings: Users })[]).map(r => ({
    ...toView(r), clusters: [...new Set([...r.etcdSettings, ...r.veleroSettings].map(x => x.cluster.name))].sort((a, b) => a.localeCompare(b)),
  }))
}

/** A target with its secret key in clear, for a call to S3 or a node: never for a browser. */
export async function getTargetWithSecret(tenantId: string, id: string): Promise<(BackupTargetView & { secretKey: string }) | null> {
  const row = (await prisma.backupTarget.findFirst({ where: { id, tenantId } })) as Row | null
  if (!row) return null
  return { ...toView(row), secretKey: decryptSecret(row.secretKeyEnc) }
}

export async function createTarget(tenantId: string, input: BackupTargetInput, createdBy: string | null): Promise<BackupTargetView> {
  const { secretKey, ...rest } = input
  const row = await prisma.backupTarget.create({ data: { tenantId, ...rest, secretKeyEnc: encryptSecret(secretKey), createdBy } })
  return toView(row as Row)
}

export async function updateTarget(tenantId: string, id: string, input: BackupTargetInput): Promise<BackupTargetView | null> {
  const { secretKey, ...rest } = input
  const data = secretKey ? { ...rest, secretKeyEnc: encryptSecret(secretKey) } : rest
  const res = await prisma.backupTarget.updateMany({ where: { id, tenantId }, data })
  if (res.count === 0) return null
  const row = await prisma.backupTarget.findFirst({ where: { id, tenantId } })
  return row ? toView(row as Row) : null
}

/** The clusters whose etcd snapshots or application backups go to a target. */
export async function targetUsers(tenantId: string, id: string): Promise<string[]> {
  const where = { tenantId, targetId: id }
  const select = { cluster: { select: { name: true } } }
  const [etcd, velero] = await Promise.all([
    prisma.kubernetesEtcdSettings.findMany({ where, select }),
    prisma.kubernetesVeleroSettings.findMany({ where, select }),
  ])
  return [...new Set([...etcd, ...velero].map(r => r.cluster.name))]
}

/** The clusters whose etcd snapshots go to a target, with what their S3 Secret needs besides the target. */
export async function targetClusters(tenantId: string, id: string): Promise<{ clusterId: string; s3Retention: number }[]> {
  return prisma.kubernetesEtcdSettings.findMany({ where: { tenantId, targetId: id }, select: { clusterId: true, s3Retention: true } })
}

/** The clusters whose Velero writes to a target. */
export async function targetVeleroClusters(tenantId: string, id: string): Promise<{ clusterId: string }[]> {
  return prisma.kubernetesVeleroSettings.findMany({ where: { tenantId, targetId: id }, select: { clusterId: true } })
}

export async function deleteTarget(tenantId: string, id: string): Promise<boolean> {
  const res = await prisma.backupTarget.deleteMany({ where: { id, tenantId } })
  return res.count > 0
}

export function isUniqueViolation(e: unknown): boolean {
  return (e as { code?: string })?.code === 'P2002'
}
