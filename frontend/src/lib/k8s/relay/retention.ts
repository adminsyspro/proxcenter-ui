/**
 * Hourly purge of the kubectl relay's ended sessions.
 *
 * A token past its end or taken back is an ended session of the sessions
 * view; each cluster says how many days it keeps them (relay_retention_days,
 * 90 by default), then they go.
 *
 * Same shape as the audit retention sweeper: the ORM rather than raw SQL
 * (schema routing of the pg adapter), one replica purging under a database
 * lease, an in-flight guard, unref'd timers, and an error path that never
 * throws.
 */
import { randomUUID } from 'node:crypto'
import os from 'node:os'

import { prisma } from '@/lib/db/prisma'
import { releaseLease, tryAcquireLease } from '@/lib/scheduler/lease'

export const RELAY_RETENTION_LEASE = 'k8s-relay-retention'
export const RELAY_RETENTION_INTERVAL_MS = 60 * 60 * 1000
const INITIAL_DELAY_MS = 90_000
const LEASE_TTL_MS = 3 * RELAY_RETENTION_INTERVAL_MS
const DAY_MS = 24 * 60 * 60 * 1000

export interface RelayRetentionReport { sessions: number }

/** One pass: the sessions of each cluster that ended longer ago than it keeps them. */
export async function purgeRelaySessions(now: Date = new Date()): Promise<RelayRetentionReport> {
  const clusters = await prisma.kubernetesCluster.findMany({ select: { id: true, relayRetentionDays: true } })
  let sessions = 0
  for (const c of clusters) {
    const cutoff = new Date(now.getTime() - Math.max(1, c.relayRetentionDays) * DAY_MS)
    const { count } = await prisma.kubernetesRelayToken.deleteMany({
      where: { clusterId: c.id, OR: [{ expiresAt: { lt: cutoff } }, { revokedAt: { lt: cutoff } }] },
    })
    sessions += count
  }
  return { sessions }
}

export interface RelayRetentionOptions {
  intervalMs?: number
  initialDelayMs?: number
  holder?: string
  pass?: () => Promise<RelayRetentionReport>
  acquireLease?: () => Promise<boolean>
}

/** @returns A stop() function, safe to call multiple times. */
export function startRelayRetentionSweeper(options: RelayRetentionOptions = {}): () => void {
  const holder = options.holder ?? `${process.env.PROXCENTER_INSTANCE_ID || os.hostname()}#${process.pid}#${randomUUID().slice(0, 8)}`
  const acquire = options.acquireLease ?? (() => tryAcquireLease(RELAY_RETENTION_LEASE, holder, LEASE_TTL_MS))
  const pass = options.pass ?? (() => purgeRelaySessions())
  let stopped = false
  let inFlight = false

  const sweep = () => {
    if (stopped || inFlight) return
    inFlight = true
    acquire()
      .then(async (leader) => {
        if (!leader) return
        const r = await pass()
        if (r.sessions > 0) console.log(`[k8s-relay] retention: ${r.sessions} ended session(s) removed`)
      })
      .catch((err) => { console.error('[k8s-relay] retention pass failed (non-fatal):', err instanceof Error ? err.message : 'unknown error') })
      .finally(() => { inFlight = false })
  }

  const first = setTimeout(sweep, options.initialDelayMs ?? INITIAL_DELAY_MS)
  const timer = setInterval(sweep, options.intervalMs ?? RELAY_RETENTION_INTERVAL_MS)
  for (const t of [first, timer]) if (typeof (t as any).unref === 'function') (t as any).unref()

  return function stop() {
    if (stopped) return
    stopped = true
    clearTimeout(first)
    clearInterval(timer)
    if (!options.acquireLease) void releaseLease(RELAY_RETENTION_LEASE, holder).catch(() => {})
  }
}
