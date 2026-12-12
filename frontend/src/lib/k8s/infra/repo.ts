// Where the bricks of a cluster and its CSI identity are kept. The token is
// stored encrypted and only ever decrypted on the server.
import { prisma } from '@/lib/db/prisma'
import { decryptSecret, encryptSecret } from '@/lib/crypto/secret'
import type { BrickId } from './bricks'

export type BrickStatus = 'pending' | 'installing' | 'installed' | 'failed' | 'uninstalling'

export interface BrickRow {
  brick: BrickId
  status: BrickStatus
  options: Record<string, unknown>
  operationId?: string | null
  version?: string | null
  error?: string | null
  updatedBy: string
  updatedAt: string
}

export interface CsiIdentity {
  connectionId: string
  pveUser: string
  tokenId: string
  /** Decrypted: server side only. */
  secret?: string
  managed: boolean
  storages: string[]
  vmids: number[]
}

/** The bricks ticked in the deploy wizard, kept by run until the cluster is registered. */
export async function recordRunBricks(tenantId: string, runId: string, bricks: { brick: BrickId; options: Record<string, unknown> }[], by: string): Promise<void> {
  if (bricks.length === 0) return
  // The same deployment asked again (its idempotency key) keeps the bricks it already has.
  if ((await prisma.kubernetesInfraBrick.count({ where: { tenantId, runId } })) > 0) return
  await prisma.kubernetesInfraBrick.createMany({
    data: bricks.map(b => ({ tenantId, runId, clusterId: null, brick: b.brick, status: 'pending', options: b.options as object, updatedBy: by })),
  })
}

/** Hands a run's bricks to the cluster it registered; how many. */
export async function attachRunBricks(tenantId: string, runId: string, clusterId: string): Promise<number> {
  const { count } = await prisma.kubernetesInfraBrick.updateMany({ where: { tenantId, runId, clusterId: null }, data: { clusterId } })
  return count
}

export async function getBricks(tenantId: string, clusterId: string): Promise<BrickRow[]> {
  const rows = await prisma.kubernetesInfraBrick.findMany({ where: { tenantId, clusterId } })
  return rows.map(r => ({
    brick: r.brick as BrickId,
    status: r.status as BrickStatus,
    options: (r.options ?? {}) as Record<string, unknown>,
    operationId: r.operationId,
    version: r.version,
    error: r.error,
    updatedBy: r.updatedBy,
    updatedAt: r.updatedAt.toISOString(),
  }))
}

/** Creates or replaces a brick's row of a cluster. */
export async function putBrick(tenantId: string, clusterId: string, brick: BrickId, data: { status: BrickStatus; options: Record<string, unknown>; operationId?: string | null; version?: string | null; error?: string | null }, by: string): Promise<void> {
  const row = { status: data.status, options: data.options as object, operationId: data.operationId ?? null, version: data.version ?? null, error: data.error ?? null, updatedBy: by }
  await prisma.kubernetesInfraBrick.upsert({
    where: { clusterId_brick: { clusterId, brick } },
    update: row,
    create: { tenantId, clusterId, brick, ...row },
  })
}

export async function setBrickStatus(tenantId: string, clusterId: string, brick: BrickId, data: { status: BrickStatus; error?: string | null; version?: string | null; operationId?: string | null }): Promise<void> {
  await prisma.kubernetesInfraBrick.updateMany({ where: { tenantId, clusterId, brick }, data })
}

export async function deleteBrick(tenantId: string, clusterId: string, brick: BrickId): Promise<void> {
  await prisma.kubernetesInfraBrick.deleteMany({ where: { tenantId, clusterId, brick } })
}

export async function getCsiIdentity(tenantId: string, clusterId: string): Promise<CsiIdentity | null> {
  const r = await prisma.kubernetesCsiIdentity.findFirst({ where: { tenantId, clusterId } })
  if (!r) return null
  return {
    connectionId: r.connectionId,
    pveUser: r.pveUser,
    tokenId: r.tokenId,
    ...(r.tokenEnc ? { secret: decryptSecret(r.tokenEnc) } : {}),
    managed: r.managed,
    storages: r.storages,
    vmids: r.vmids,
  }
}

export async function saveCsiIdentity(tenantId: string, clusterId: string, id: CsiIdentity): Promise<void> {
  const data = {
    connectionId: id.connectionId,
    pveUser: id.pveUser,
    tokenId: id.tokenId,
    tokenEnc: id.secret ? encryptSecret(id.secret) : null,
    managed: id.managed,
    storages: id.storages,
    vmids: id.vmids,
  }
  await prisma.kubernetesCsiIdentity.upsert({ where: { clusterId }, update: data, create: { clusterId, tenantId, ...data } })
}

export async function deleteCsiIdentity(tenantId: string, clusterId: string): Promise<void> {
  await prisma.kubernetesCsiIdentity.deleteMany({ where: { tenantId, clusterId } })
}
