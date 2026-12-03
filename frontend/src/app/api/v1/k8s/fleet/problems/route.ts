// GET /api/v1/k8s/fleet/problems: the current problems of the tenant's clusters (k8s.view).
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

import { NextResponse } from 'next/server'
import { fetchFleetProblems } from '@/lib/k8s/fleet'
import { named, tenantClusters, unavailable } from '@/lib/k8s/fleetAccess'

export async function GET() {
  const t = await tenantClusters()
  if (!t.ok) return t.response
  if (t.ids.length === 0) return NextResponse.json({ problems: [] })
  const r = await fetchFleetProblems(t.ids)
  if (!r.ok) return unavailable()
  return NextResponse.json({ problems: named(r.problems, t.names) })
}
