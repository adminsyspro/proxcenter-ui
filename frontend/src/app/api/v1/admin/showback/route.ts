// GET /api/v1/admin/showback?month=YYYY-MM | date=YYYY-MM-DD
//
// vDC showback (roadmap#286): what each vDC costs over the period, grouped by
// tenant, per resource, priced with the current grid. Provider tenant,
// licence showback, reports.view. Reads the usage history, never Proxmox.
import { NextResponse } from 'next/server'

import type { Principal } from '@/lib/auth/principal'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'
import { requireShowbackRead, visibleConnectionIds } from '@/lib/vdc/showback/guard'
import { loadShowback, parseShowbackPeriod } from '@/lib/vdc/showback/load'
import { buildShowbackReport } from '@/lib/vdc/showback/report'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

async function handleGet(req: Request, ctx: { principal?: Principal }) {
  const denied = await requireShowbackRead(ctx?.principal)
  if (denied) return denied
  const period = parseShowbackPeriod(new URL(req.url).searchParams)
  if ('error' in period) return NextResponse.json({ error: period.error }, { status: 400 })
  const { valuation, settings } = await loadShowback(period, 'day', await visibleConnectionIds(ctx?.principal))
  const report = buildShowbackReport(valuation.charges, { ...period, currency: settings.currency, unpriced: valuation.unpriced })
  return NextResponse.json({ data: { period: period.label, ...report } })
}

export const GET = withPublicApiGuard("admin-showback-report", handleGet)
