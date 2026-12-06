export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { stringify } from 'yaml'
import { PERMISSIONS } from '@/lib/rbac'
import { requireHelmCluster, readFailure, releaseTarget } from '@/lib/k8s/helm/routeAccess'
import { getHelmReleaseCurrent } from '@/lib/k8s/server/helm'
import { getReleaseSource } from '@/lib/k8s/helm/sourceRepo'
import { sourceOfChart } from '@/lib/k8s/helm/sourceMatch'
import { redactValues } from '@/lib/k8s/helm/redact'
import { HELM_YAML } from '@/lib/k8s/helm/overrides'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

type Ctx = { params: Promise<{ id: string; namespace: string; name: string }> }

/**
 * Where the release's chart came from (null when ProxCenter did not install
 * it, or when the recorded chart is not the one the newest revision runs: a
 * record left by a refused install, or by a release reinstalled outside
 * ProxCenter), and the user-supplied values of its newest revision, secrets
 * masked, written as Helm reads them so that a mask reads back as a string.
 */
async function handleGet(_req: Request, ctx: Ctx) {
  const { id, namespace, name } = await ctx.params
  const target = releaseTarget(namespace, name)
  if (!target.ok) return target.response
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_VIEW)
  if (!access.ok) return access.response
  const current = await getHelmReleaseCurrent(access.input, namespace, name)
  if (!current.ok || !current.value) return readFailure(current.errorCode)
  const masked = redactValues(current.value.config) as Record<string, unknown>
  const values = Object.keys(masked).length ? stringify(masked, { ...HELM_YAML, lineWidth: 0 }) : ''
  const source = sourceOfChart(await getReleaseSource(access.tenantId, id, namespace, name), current.value.chartName)
  return NextResponse.json({ source, values })
}

export const GET = withPublicApiGuard("k8s-helm-release-source", handleGet)
