// POST /api/v1/k8s/clusters/[id]/metrics/source/test
// Tries the source typed in the Source window before it is saved (k8s.manage):
// a count of the containers' series, or the error code. Stores nothing, so not
// audited (see READ_ONLY_MUTATION_ROUTES).
export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireHelmCluster } from '@/lib/k8s/helm/routeAccess'
import { getMetricsSource, validMetricsSourceInput, type MetricsSourceRow } from '@/lib/k8s/metrics/sourceRepo'
import { testSource } from '@/lib/k8s/metrics/client'
import { tokenReusable } from '@/lib/k8s/metrics/origin'

type Ctx = { params: Promise<{ id: string }> }

/** Tries the typed source; an external one without a typed token uses the stored token, for its own origin and TLS settings only. */
export async function POST(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const parsed = validMetricsSourceInput(await req.json().catch(() => null))
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 })
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_MANAGE)
  if (!access.ok) return access.response
  const stored = await getMetricsSource(access.tenantId, id)
  const v = parsed.value
  const reuse = !v.clearToken && tokenReusable(stored, v)
  const token = v.token || (reuse ? stored?.token : undefined)
  const row: MetricsSourceRow = { ...v, insecureSkipTlsVerify: v.insecureSkipTlsVerify === true, ...(token ? { token } : {}) }
  return NextResponse.json(await testSource(access.input, row))
}

