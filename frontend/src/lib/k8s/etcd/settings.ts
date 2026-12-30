// The etcd snapshot settings of a cluster ProxCenter deployed: the
// schedules offered, the bounds, and what is kept in the database.

import { prisma } from '@/lib/db/prisma'
import type { BackupTargetView } from '@/lib/backups/targets'
import { toView } from '@/lib/backups/targets'

/** Distributions whose embedded etcd ProxCenter drives (the orchestrator's etcdSpecs). */
export const ETCD_DISTROS = new Set(['k3s', 'rke2'])

/** The schedules offered in the dialog; any five-field cron the orchestrator accepts is stored as is. */
export const ETCD_SCHEDULES = ['0 */6 * * *', '0 */12 * * *', '0 0 * * *'] as const
export const DEFAULT_ETCD_SETTINGS = { scheduleCron: '0 */12 * * *', retention: 5, s3Retention: 10 }
export const RETENTION_MIN = 1
export const RETENTION_MAX = 100

const CRON_FIELD = /^[0-9*/,-]{1,20}$/

/** The same rule as the orchestrator's: five cron fields, nothing a shell could read. */
export function validCron(v: unknown): v is string {
  if (typeof v !== 'string') return false
  const f = v.trim().split(/\s+/)
  return f.length === 5 && f.every(x => CRON_FIELD.test(x))
}

export const validRetention = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= RETENTION_MIN && (v as number) <= RETENTION_MAX

export interface EtcdSettingsView {
  scheduleCron: string
  retention: number
  s3Retention: number
  target: BackupTargetView | null
  updatedAt: string
}

export async function getEtcdSettings(clusterId: string): Promise<EtcdSettingsView | null> {
  const row = await prisma.kubernetesEtcdSettings.findUnique({ where: { clusterId }, include: { target: true } })
  if (!row) return null
  return {
    scheduleCron: row.scheduleCron, retention: row.retention, s3Retention: row.s3Retention,
    target: row.target ? toView(row.target as any) : null, updatedAt: row.updatedAt.toISOString(),
  }
}

export async function saveEtcdSettings(tenantId: string, clusterId: string, s: { scheduleCron: string; retention: number; s3Retention: number; targetId: string | null }, updatedBy: string | null) {
  const data = { tenantId, scheduleCron: s.scheduleCron, retention: s.retention, s3Retention: s.s3Retention, targetId: s.targetId, updatedBy }
  await prisma.kubernetesEtcdSettings.upsert({ where: { clusterId }, create: { clusterId, ...data }, update: data })
}
