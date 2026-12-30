// Server side of the showback routes (roadmap#286): the period asked for, the
// usage samples that cover it and their valuation with the current prices.
// Reads the database only, never Proxmox: the samples are already there.
import { prisma } from '@/lib/db/prisma'
import { loadVdcUsageHistorySettings } from '@/lib/vdc/usageHistory/settings'

import { loadShowbackSettings, type ShowbackSettings } from './settings'
import { SAMPLE_MARGIN_MS, createValuator, type ShowbackGranularity, type ShowbackSample, type ShowbackValuation } from './valuation'

export type ShowbackPeriod = { from: Date; to: Date; label: string }

/**
 * `month=YYYY-MM` or `date=YYYY-MM-DD` (one UTC day, what a FinOps tool
 * ingests daily); the current month when neither is given.
 */
export function parseShowbackPeriod(params: URLSearchParams, now = new Date()): ShowbackPeriod | { error: string } {
  const date = params.get('date')
  const month = params.get('month')
  if (date !== null && month !== null) return { error: 'Give month or date, not both' }
  if (date !== null) {
    const m = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.exec(date)
    const from = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : null
    if (!from || from.toISOString().slice(0, 10) !== date) return { error: 'date must be YYYY-MM-DD' }
    return { from, to: new Date(from.getTime() + 86_400_000), label: date }
  }
  const label = month ?? now.toISOString().slice(0, 7)
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(label)
  if (!m) return { error: 'month must be YYYY-MM' }
  return {
    from: new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1)),
    to: new Date(Date.UTC(Number(m[1]), Number(m[2]), 1)),
    label,
  }
}

export function parseGranularity(raw: string | null): ShowbackGranularity | null {
  if (raw === null || raw === '' || raw === 'day') return 'day'
  return raw === 'hour' ? 'hour' : null
}

const PAGE = 20_000

const SAMPLE_FIELDS = {
  id: true, vdcId: true, vdcName: true, tenantId: true, tenantName: true, connectionId: true, pvePoolName: true,
  sampledAt: true, usedVcpus: true, usedRamMb: true, usedStorageMb: true, usedVms: true, usedStorageByStorage: true, intervalMinutes: true,
} as const

/**
 * `connectionIds` narrows the history to a token's perimeter; null reads it
 * all. The samples are read by pages in vDC order and valued one vDC at a
 * time: a month of a large fleet is millions of rows, never held at once.
 */
export async function loadShowback(
  period: ShowbackPeriod,
  granularity: ShowbackGranularity,
  connectionIds: string[] | null = null,
  pageSize = PAGE,
): Promise<{ valuation: ShowbackValuation; settings: ShowbackSettings }> {
  const [settings, history] = await Promise.all([loadShowbackSettings(), loadVdcUsageHistorySettings()])
  const valuator = createValuator(settings, { from: period.from, to: period.to, intervalMinutes: history.intervalMinutes, granularity })
  // The sample just before the period may still hold at its start; the first
  // one after it tells whether the last of the period holds until its end.
  const where = {
    sampledAt: { gte: new Date(period.from.getTime() - SAMPLE_MARGIN_MS), lt: new Date(period.to.getTime() + SAMPLE_MARGIN_MS) },
    ...(connectionIds ? { connectionId: { in: connectionIds } } : {}),
  }
  let pending: ShowbackSample[] = []
  let cursor: string | undefined
  for (;;) {
    const rows = await prisma.vdcUsageSample.findMany({
      where,
      select: SAMPLE_FIELDS,
      orderBy: [{ vdcId: 'asc' }, { sampledAt: 'asc' }, { id: 'asc' }],
      take: pageSize,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    })
    for (const row of rows) {
      if (pending.length > 0 && pending[0].vdcId !== row.vdcId) {
        valuator.add(pending)
        pending = []
      }
      pending.push(row)
    }
    if (rows.length < pageSize) break
    cursor = rows[rows.length - 1].id
  }
  valuator.add(pending)
  return { valuation: valuator.result(), settings }
}
