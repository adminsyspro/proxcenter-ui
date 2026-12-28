import type { Prisma } from "@prisma/client"

import { prisma } from "@/lib/db/prisma"

/** The clock that every ProxCenter shares, to the millisecond: for a time that one writes and another compares. */
export async function databaseNow(db: Prisma.TransactionClient = prisma): Promise<Date> {
  const [{ ms }] = await db.$queryRaw<{ ms: number }[]>`SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::float8 AS ms`
  return new Date(ms)
}
