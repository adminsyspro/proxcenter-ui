// GET /api/v1/k8s/fleet/search?q=&kind=&limit= : objects of the tenant's
// clusters whose name holds q, from the sweep's index (k8s.view).
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

import { NextResponse } from 'next/server'
import { searchFleet } from '@/lib/k8s/fleet'
import { named, tenantClusters, unavailable } from '@/lib/k8s/fleetAccess'

export async function GET(req: Request) {
  const sp = new URL(req.url).searchParams
  const q = (sp.get('q') ?? '').trim()
  if (q.length < 2 || q.length > 253) return NextResponse.json({ error: 'invalid_query' }, { status: 400 })
  const limit = Number(sp.get('limit') ?? 50)
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) return NextResponse.json({ error: 'invalid_limit' }, { status: 400 })
  const t = await tenantClusters()
  if (!t.ok) return t.response
  if (t.ids.length === 0) return NextResponse.json({ objects: [], more: false, incomplete: [] })
  const r = await searchFleet(t.ids, q, sp.get('kind') || undefined, limit)
  if (!r.ok) return unavailable()
  return NextResponse.json({ objects: named(r.objects, t.names), more: r.more, incomplete: (r.incomplete ?? []).map(id => t.names.get(id) ?? id) })
}
