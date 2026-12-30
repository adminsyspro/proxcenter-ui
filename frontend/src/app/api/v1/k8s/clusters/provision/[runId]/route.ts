export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { requireK8sProvision } from '@/lib/k8s/requireK8sProvision'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { getProvisionRun } from '@/lib/k8s/provisionOrchestrator'
import { orchestratorFailure, failureBody } from '@/lib/k8s/provision/orchestratorStatus'
import { withPublicApiGuard, type GuardedRouteContext } from '@/lib/api-tokens/routeGuard'

type Ctx = { params: Promise<{ runId: string }> } & Pick<GuardedRouteContext, 'principal'>

// Pure proxy of the orchestrator run status: no side effects (registration
// happens exclusively via the dedicated POST .../register route).
async function handleGet(_req: Request, ctx: Ctx) {
  const denied = await requireK8sProvision()
  if (denied) return denied
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return tenant.response

  const { runId } = await ctx.params
  const r = await getProvisionRun(runId)
  if (!r.ok) {
    const failure = orchestratorFailure(r.error)
    return NextResponse.json(failureBody(failure), { status: failure.status })
  }
  // A completed run's outputs carry the cluster kubeconfig/talosconfig, which
  // the wizard offers to download at the end of a deployment. An API token
  // never gets them: it would hold the cluster's admin credentials. Either
  // way the response stays out of any browser or intermediary cache.
  const value = r.value!
  const body = ctx.principal?.kind === 'token' && value.outputs
    ? { ...value, outputs: { nodes: value.outputs.nodes } }
    : value
  return NextResponse.json(body, { status: 200, headers: { 'Cache-Control': 'no-store' } })
}

export const GET = withPublicApiGuard("k8s-provision-get", handleGet)
