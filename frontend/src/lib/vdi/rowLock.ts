/** Raw SQL: Prisma has no row lock, and only names the schema in its own queries. */
import { Prisma } from '@prisma/client'

import { databaseSchema } from '@/lib/db/prisma'

/** Until the end of the transaction. */
export const lockRow = (tx: Prisma.TransactionClient, table: 'vdi_domains' | 'vdi_pools' | 'vdi_desktops' | 'vdi_pool_updates', id: string, strength: 'SHARE' | 'UPDATE') =>
  tx.$queryRaw`SELECT 1 AS locked FROM ${Prisma.raw(`"${databaseSchema}"."${table}"`)} WHERE id = ${id} FOR ${Prisma.raw(strength)}`
