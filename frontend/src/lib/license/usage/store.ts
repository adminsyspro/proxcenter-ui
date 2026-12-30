/**
 * The highest levels of what the licences count, per day and since the last
 * reset. The connected VDI users are written by the transactions that open and
 * end the sessions: a level nobody looked at is kept all the same. The nodes
 * are read every hour (sampler.ts).
 */
import { Prisma } from "@prisma/client"

import { databaseSchema, prisma } from "@/lib/db/prisma"

import { dayOf, daysBefore, HISTORY_DAYS, type UsageDay, type UsageKind } from "./levels"

const table = (name: string) => Prisma.raw(`"${databaseSchema}"."${name}"`)

/** Keep `count` as the highest level of the day, and since the last reset, where it is one. The clock is the database's, which every ProxCenter shares. */
export async function recordUsage(kind: UsageKind, scope: string, count: number, db: Prisma.TransactionClient = prisma): Promise<void> {
  await db.$executeRaw`
    INSERT INTO ${table("license_usage_days")} AS kept (kind, scope, day, peak)
    VALUES (${kind}, ${scope}, (clock_timestamp() AT TIME ZONE 'UTC')::date, ${count})
    ON CONFLICT (kind, scope, day) DO UPDATE SET peak = EXCLUDED.peak WHERE kept.peak < EXCLUDED.peak`
  await db.$executeRaw`
    INSERT INTO ${table("license_usage_peaks")} AS kept (kind, scope, peak, reached_at)
    VALUES (${kind}, ${scope}, ${count}, clock_timestamp())
    ON CONFLICT (kind, scope) DO UPDATE SET peak = EXCLUDED.peak, reached_at = EXCLUDED.reached_at WHERE kept.peak < EXCLUDED.peak`
}

/** Keep `licensed` as the quantity of the day, where it is the largest of it. */
export async function recordLicensed(kind: UsageKind, scope: string, licensed: number): Promise<void> {
  await prisma.$executeRaw`
    INSERT INTO ${table("license_usage_days")} AS kept (kind, scope, day, peak, licensed)
    VALUES (${kind}, ${scope}, (clock_timestamp() AT TIME ZONE 'UTC')::date, 0, ${licensed})
    ON CONFLICT (kind, scope, day) DO UPDATE SET licensed = EXCLUDED.licensed WHERE kept.licensed IS NULL OR kept.licensed < EXCLUDED.licensed`
}

/** The people with an open session, whatever their number of desktops and applications, every tenant together. `ending`: a session that this transaction ends, still counted. */
export async function connectedPeople(db: Prisma.TransactionClient = prisma, ending: string | null = null): Promise<number> {
  const [{ n }] = await db.$queryRaw<{ n: number }[]>`
    SELECT COUNT(DISTINCT vdi_user_id)::int AS n FROM ${table("vdi_sessions")} WHERE ended_at IS NULL OR id = ${ending}`
  return n
}

/** Last of all the locks of a transaction: whoever waits for it then sees what the others wrote. */
const holdPeople = (tx: Prisma.TransactionClient) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('proxcenter.license_usage.vdi'))`

const countPeople = async (tx: Prisma.TransactionClient, ending: string | null) => {
  await holdPeople(tx)
  await recordUsage("vdi", "", await connectedPeople(tx, ending), tx)
}

/** After a count that failed, the sessions of this process go on without one for this long: waits must not add up behind one another. */
const PAUSE_MS = 30_000
let pausedUntil = 0
export const _pause = { end: () => { pausedUntil = 0 } }

/**
 * Count the connected people in the transaction that opened a session, or that
 * ends `ending`, as its last step: of two openings at once, the second counts
 * both. An end counts too, before it frees the place: the first event of a new
 * day then always says how many the day before left connected. No session waits
 * long for its count, nor fails with it: what is missed, the hourly reading
 * finds.
 */
export async function recordPeople(tx: Prisma.TransactionClient, ending: string | null = null): Promise<void> {
  if (Date.now() < pausedUntil) return
  await tx.$executeRaw`SAVEPOINT license_usage`
  try {
    await tx.$executeRaw`SET LOCAL lock_timeout = '500ms'`
    await countPeople(tx, ending)
  } catch (e) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT license_usage`
    pausedUntil = Date.now() + PAUSE_MS
    console.warn("[license-usage] connected people not counted:", e instanceof Error ? e.message : "unknown error")
  }
}

export const recordPeopleNow = () => prisma.$transaction(tx => countPeople(tx, null))

export type UsageHistory = {
  now: number
  /** The highest since the last reset. */
  highest: { peak: number; at: string }
  /** The last year, oldest first, today included; a day nobody measured is absent. */
  days: UsageDay[]
}

/** What is kept of `kind`, with `now` as counted a moment ago. */
export async function readUsage(kind: UsageKind, scope: string, now: number, at = new Date()): Promise<UsageHistory> {
  const [rows, kept] = await Promise.all([
    prisma.licenseUsageDay.findMany({ where: { kind, scope, day: { gte: new Date(dayOf(daysBefore(at, HISTORY_DAYS - 1))) } }, orderBy: { day: "asc" }, select: { day: true, peak: true, licensed: true } }),
    prisma.licenseUsagePeak.findUnique({ where: { kind_scope: { kind, scope } } }),
  ])
  const today = dayOf(at)
  const days: UsageDay[] = rows.map(r => ({ day: dayOf(r.day), peak: r.peak, licensed: r.licensed })).filter(d => d.day <= today)
  const last = days.at(-1)
  if (last?.day === today) last.peak = Math.max(last.peak, now)
  else days.push({ day: today, peak: now, licensed: null })
  return {
    now, days,
    highest: kept && kept.peak >= now ? { peak: kept.peak, at: kept.reachedAt.toISOString() } : { peak: now, at: at.toISOString() },
  }
}

/** Start the highest level again from what is counted now. `count`: how many, for the nodes; the people are counted here. */
export async function resetHighest(kind: UsageKind, scope: string, count: number): Promise<{ before: number | null; now: number }> {
  return prisma.$transaction(async tx => {
    if (kind === "vdi") await holdPeople(tx)
    const now = kind === "vdi" ? await connectedPeople(tx) : count
    const where = { kind_scope: { kind, scope } }
    const before = await tx.licenseUsagePeak.findUnique({ where, select: { peak: true } })
    const [{ at }] = await tx.$queryRaw<{ at: Date }[]>`SELECT clock_timestamp() AS at`
    const again = { peak: now, reachedAt: at, resetAt: at }
    await tx.licenseUsagePeak.upsert({ where, create: { kind, scope, ...again }, update: again })
    return { before: before?.peak ?? null, now }
  })
}

export async function purgeUsage(at = new Date()): Promise<number> {
  return (await prisma.licenseUsageDay.deleteMany({ where: { day: { lt: new Date(dayOf(daysBefore(at, HISTORY_DAYS))) } } })).count
}
