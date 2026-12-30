// A cluster's ProxCenter prices, one row per cluster of the tenant, dropped with the cluster.
import { prisma } from '@/lib/db/prisma'
import { Prisma } from '@prisma/client'
import { isCurrency, type Rates, type SavedRates, type ServerBasis } from './rates'

function toSaved(row: { currency: string; cpuHourly: number; ramGibHourly: number; storageGibHourly: number; basis: unknown; updatedBy: string; updatedAt: Date }): SavedRates | null {
  if (!isCurrency(row.currency)) return null
  const saved: SavedRates = { currency: row.currency, cpu: row.cpuHourly, ram: row.ramGibHourly, storage: row.storageGibHourly, updatedBy: row.updatedBy, updatedAt: row.updatedAt.toISOString() }
  if (row.basis && typeof row.basis === 'object') saved.basis = row.basis as ServerBasis
  return saved
}

export async function getClusterRates(tenantId: string, clusterId: string): Promise<SavedRates | null> {
  const row = await prisma.kubernetesCostRates.findFirst({ where: { tenantId, clusterId } })
  return row ? toSaved(row) : null
}

export async function saveClusterRates(tenantId: string, clusterId: string, rates: Rates, basis: ServerBasis | undefined, updatedBy: string): Promise<SavedRates> {
  const data = {
    currency: rates.currency,
    cpuHourly: rates.cpu,
    ramGibHourly: rates.ram,
    storageGibHourly: rates.storage,
    // Prisma writes SQL NULL into a Json? column only from DbNull, never from JS null.
    basis: basis ? (basis as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
    updatedBy,
  }
  const row = await prisma.kubernetesCostRates.upsert({ where: { clusterId }, update: data, create: { clusterId, tenantId, ...data } })
  return toSaved(row)!
}

export async function deleteClusterRates(tenantId: string, clusterId: string): Promise<boolean> {
  const { count } = await prisma.kubernetesCostRates.deleteMany({ where: { tenantId, clusterId } })
  return count > 0
}
