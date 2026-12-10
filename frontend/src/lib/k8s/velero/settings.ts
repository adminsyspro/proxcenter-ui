// How ProxCenter installed Velero in a cluster: the storage it writes to and
// the Helm operation that installed it, as kept in the database.

import { prisma } from '@/lib/db/prisma'
import { toView, type BackupTargetView } from '@/lib/backups/targets'

export type VeleroInstallStatus = 'installing' | 'installed' | 'failed'

export interface VeleroSettingsView {
  status: VeleroInstallStatus
  operationId: string | null
  error: string | null
  target: BackupTargetView
  updatedAt: string
}

export async function getVeleroSettings(clusterId: string): Promise<VeleroSettingsView | null> {
  const row = await prisma.kubernetesVeleroSettings.findUnique({ where: { clusterId }, include: { target: true } })
  if (!row) return null
  return {
    status: row.status as VeleroInstallStatus, operationId: row.operationId ?? null, error: row.error ?? null,
    target: toView(row.target as any), updatedAt: row.updatedAt.toISOString(),
  }
}

export async function saveVeleroSettings(
  tenantId: string, clusterId: string,
  s: { targetId: string; status: VeleroInstallStatus; operationId: string | null; error: string | null },
  updatedBy: string | null,
): Promise<void> {
  const data = { tenantId, targetId: s.targetId, status: s.status, operationId: s.operationId, error: s.error, updatedBy }
  await prisma.kubernetesVeleroSettings.upsert({ where: { clusterId }, create: { clusterId, ...data }, update: data })
}

/** Forgets Velero in a cluster (uninstalled outside ProxCenter): its storage is free again. */
export async function deleteVeleroSettings(clusterId: string): Promise<void> {
  await prisma.kubernetesVeleroSettings.deleteMany({ where: { clusterId } })
}
