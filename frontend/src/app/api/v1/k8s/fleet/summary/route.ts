// GET /api/v1/k8s/fleet/summary: per cluster of the tenant, its problem counts and last sweep (k8s.view).
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

import { NextResponse } from 'next/server'
import { fetchFleetSummary } from '@/lib/k8s/fleet'
import { named, tenantClusters, unavailable } from '@/lib/k8s/fleetAccess'

export async function GET() {
  const t = await tenantClusters()
  if (!t.ok) return t.response
  if (t.ids.length === 0) return NextResponse.json({ clusters: [] })
  const r = await fetchFleetSummary(t.ids)
  if (!r.ok) return unavailable()
  return NextResponse.json({ clusters: named(r.clusters, t.names) })
}
