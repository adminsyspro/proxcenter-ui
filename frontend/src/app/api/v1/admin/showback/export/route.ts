// GET /api/v1/admin/showback/export?month=YYYY-MM | date=YYYY-MM-DD
//     &format=focus|csv&granularity=day|hour (hour: with date only)
//
// The priced vDC usage of the period as a file (roadmap#286): FOCUS 1.4 for a
// FinOps tool (default), or a simple CSV for a spreadsheet. One line per vDC,
// resource and day (or hour). Same access as the report.
import { NextResponse } from 'next/server'

import type { Principal } from '@/lib/auth/principal'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'
import { focusCsv, simpleCsv } from '@/lib/vdc/showback/export'
import { requireShowbackRead, visibleConnectionIds } from '@/lib/vdc/showback/guard'
import { loadShowback, parseGranularity, parseShowbackPeriod } from '@/lib/vdc/showback/load'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

async function handleGet(req: Request, ctx: { principal?: Principal }) {
  const denied = await requireShowbackRead(ctx?.principal)
  if (denied) return denied
  const params = new URL(req.url).searchParams
  const period = parseShowbackPeriod(params)
  if ('error' in period) return NextResponse.json({ error: period.error }, { status: 400 })
  const granularity = parseGranularity(params.get('granularity'))
  if (!granularity) return NextResponse.json({ error: 'granularity must be day or hour' }, { status: 400 })
  // A month by the hour is one line per vDC, resource and hour: asked by the day.
  if (granularity === 'hour' && params.get('date') === null) return NextResponse.json({ error: 'granularity=hour needs date=YYYY-MM-DD' }, { status: 400 })
  const format = params.get('format') ?? 'focus'
  if (format !== 'focus' && format !== 'csv') return NextResponse.json({ error: 'format must be focus or csv' }, { status: 400 })

  const { valuation, settings } = await loadShowback(period, granularity, await visibleConnectionIds(ctx?.principal))
  const body = format === 'focus'
    ? focusCsv(valuation.charges, { currency: settings.currency, providerName: settings.providerName })
    : simpleCsv(valuation.charges, settings.currency)
  return new Response(body, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="vdc-showback-${format}-${period.label}.csv"`,
      'Cache-Control': 'no-store',
    },
  })
}

export const GET = withPublicApiGuard("admin-showback-export", handleGet)
