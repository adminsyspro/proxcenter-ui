/**
 * The Active Directory a pool takes (roadmap#285): one lent to its tenant, any for
 * the provider, and only while the pool has no desktop. A tenant knows a domain by
 * its id and its name.
 */
import { Prisma } from '@prisma/client'

import { databaseSchema, prisma } from '@/lib/db/prisma'
import { DEFAULT_TENANT_ID } from '@/lib/tenant'

import { DomainRefusal } from './domains'

const usableBy = (tenantId: string): Prisma.VdiDomainWhereInput => (tenantId === DEFAULT_TENANT_ID ? {} : { tenants: { some: { tenantId } } })

export const domainChoices = (tenantId: string) => prisma.vdiDomain.findMany({ where: usableBy(tenantId), select: { id: true, name: true }, orderBy: { name: 'asc' } })

/** Raw SQL: Prisma has no row lock, and only names the schema in its own queries. */
const lock = (tx: Prisma.TransactionClient, table: 'vdi_domains' | 'vdi_pools', id: string, strength: 'SHARE' | 'UPDATE') =>
  tx.$queryRaw`SELECT 1 AS locked FROM ${Prisma.raw(`"${databaseSchema}"."${table}"`)} WHERE id = ${id} FOR ${Prisma.raw(strength)}`

/**
 * To be called in the transaction that writes `domainId` in a pool. The domain's row
 * is held before the loan is read: its withdrawal, which takes that row first, either
 * is over and seen here, or waits for the pool and is refused because of it.
 */
export async function holdDomain(tx: Prisma.TransactionClient, domainId: string, tenantId: string): Promise<void> {
  await lock(tx, 'vdi_domains', domainId, 'SHARE')
  if (!(await tx.vdiDomain.findFirst({ where: { id: domainId, ...usableBy(tenantId) }, select: { id: true } }))) throw new DomainRefusal('domain_not_found', 404)
}

/**
 * Same, for a pool that exists. FOR UPDATE, and nothing weaker, makes the row of a
 * new desktop wait: its foreign key needs the row of the pool.
 */
export async function holdPoolWithoutDesktop(tx: Prisma.TransactionClient, poolId: string): Promise<void> {
  await lock(tx, 'vdi_pools', poolId, 'UPDATE')
  if ((await tx.vdiDesktop.count({ where: { poolId } })) > 0) throw new DomainRefusal('pool_has_desktops', 409)
}
