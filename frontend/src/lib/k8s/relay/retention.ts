/**
 * Hourly purge of the kubectl relay's journal and of its dead tokens.
 *
 * k8s_relay_calls keeps one row per kubectl call, written by the
 * orchestrator; each cluster says how many days it keeps them
 * (relay_log_retention_days, 90 by default). A token past its end or taken
 * back is kept 30 days, so the administrators can still read whose it was,
 * then goes.
 *
 * Same shape as the audit retention sweeper: batches of ids with a cap per
 * pass (a journal that grew must not hold the process), the ORM rather than
 * raw SQL (schema routing of the pg adapter), one replica purging under a
 * database lease, an in-flight guard, unref'd timers, and an error path that
 * never throws.
 */
import { randomUUID } from 'node:crypto'
import os from 'node:os'

import { prisma } from '@/lib/db/prisma'
import { releaseLease, tryAcquireLease } from '@/lib/scheduler/lease'

export const RELAY_RETENTION_LEASE = 'k8s-relay-retention'
export const RELAY_RETENTION_INTERVAL_MS = 60 * 60 * 1000
const INITIAL_DELAY_MS = 90_000
const LEASE_TTL_MS = 3 * RELAY_RETENTION_INTERVAL_MS
export const RELAY_RETENTION_BATCH = 1000
export const RELAY_RETENTION_MAX_BATCHES = 50
export const DEAD_TOKEN_KEEP_DAYS = 30
const DAY_MS = 24 * 60 * 60 * 1000

export interface RelayRetentionReport { calls: number; tokens: number; complete: boolean }

/** One pass: the calls past each cluster's retention, then the tokens dead for 30 days. */
export async function purgeRelayJournal(now: Date = new Date()): Promise<RelayRetentionReport> {
  const clusters = await prisma.kubernetesCluster.findMany({ select: { id: true, relayLogRetentionDays: true } })
  let calls = 0
  let batches = 0
  for (const c of clusters) {
    const cutoff = new Date(now.getTime() - Math.max(1, c.relayLogRetentionDays) * DAY_MS)
    for (;;) {
      if (batches >= RELAY_RETENTION_MAX_BATCHES) return { calls, tokens: 0, complete: false }
      const rows = await prisma.kubernetesRelayCall.findMany({ where: { clusterId: c.id, createdAt: { lt: cutoff } }, select: { id: true }, take: RELAY_RETENTION_BATCH })
      if (rows.length === 0) break
      batches++
      const { count } = await prisma.kubernetesRelayCall.deleteMany({ where: { id: { in: rows.map(r => r.id) } } })
      calls += count
      if (rows.length < RELAY_RETENTION_BATCH) break
    }
  }
  const dead = new Date(now.getTime() - DEAD_TOKEN_KEEP_DAYS * DAY_MS)
  const { count: tokens } = await prisma.kubernetesRelayToken.deleteMany({
    where: { OR: [{ expiresAt: { lt: dead } }, { revokedAt: { lt: dead } }] },
  })
  return { calls, tokens, complete: true }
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
  const pass = options.pass ?? (() => purgeRelayJournal())
  let stopped = false
  let inFlight = false

  const sweep = () => {
    if (stopped || inFlight) return
    inFlight = true
    acquire()
      .then(async (leader) => {
        if (!leader) return
        const r = await pass()
        if (r.calls > 0 || r.tokens > 0) console.log(`[k8s-relay] retention: ${r.calls} call(s) and ${r.tokens} dead token(s) removed${r.complete ? '' : ', more at the next pass'}`)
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
